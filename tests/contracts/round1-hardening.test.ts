import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalSerialize,
  sha256Hex,
  validatePublicReport,
  type PublicReportV1
} from "@soirepo/contracts";
import { DailyExternalScheduler, SoiRepoDailyService } from "@soirepo/daily";
import { computeActorKey, D1AdmissionRateLimiter, LocalD1Ledger } from "@soirepo/intake";
import { FakeTelegramTransport, renderTelegramSummary } from "@soirepo/notifications";
import { reconcilePublishedReport, RegistryPublisher } from "@soirepo/registry";
import {
  AiBudgetLedger,
  buildEvidenceBundle,
  createFetchProviderTransport,
  D1AiBudgetLedger,
  reviewEvidence
} from "@soirepo/review";
import { evaluateRights } from "@soirepo/rights";
import { scanSnapshot } from "@soirepo/scanners";
import { AdapterHealthDashboard } from "@soirepo/sdk";
import { GitHubSourceClient, loadLocalSkillSnapshot, parseGitHubSkillInput } from "@soirepo/source";
import { inspectVideoWithFfmpeg, probeWithFfprobe, VideoPipeline } from "@soirepo/video";
import { WatchManager } from "@soirepo/watch";
import { runCli } from "../../apps/cli/src/index.js";
import { createGatewayFetchHandler, SoiRepoGateway } from "../../apps/gateway/src/index.js";
import { createMcpHttpFetchHandler, ReadOnlyMcpServer } from "../../apps/mcp/src/index.js";
import { VideoDeliveryRetryQueue } from "../../apps/media-worker/src/index.js";
import { buildStaticSite, createSiteEdgeHandler, SuppressionEdgeGuard } from "../../apps/site/src/index.js";
import { StandaloneExternalWorker } from "../../apps/worker/src/index.js";
import { LumReelsRendererAdapter } from "../../renderers/lumreels/src/index.js";

function makeValidReport(overrides: Partial<PublicReportV1> = {}): PublicReportV1 {
  return {
    schema_version: "1.0",
    report_id: "r_hardening_01",
    target: {
      type: "skill",
      repository_id: "4242",
      repository: "acme/safe-skill",
      commit: "a".repeat(40),
      path: "skills/demo",
      scope_id: "abcdef1234567890"
    },
    created_at: "2026-12-27T10:00:00Z",
    policy: "skills-v1",
    policy_version: "1.0",
    analysis_key: "1".repeat(64),
    coverage: { total: 2, checked: 2, skipped: 0, complete: true },
    engines: [
      { id: "skillspector", version: "1.0.0", status: "ok" },
      { id: "cisco", version: "1.0.0", status: "ok" }
    ],
    review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: ["ev_meta_scope"] },
    findings: [],
    score: 96,
    verdict: "LOW_RISK",
    limitations: [],
    license: { spdx: "MIT", redistribution_allowed: true },
    ...overrides
  };
}

describe("Round 1 Codex Sol 6.2 security & reliability hardening regressions", () => {
  it("fails closed on non-fixture scanSnapshot and rejects non-allowlisted GitHub redirects", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    expect(() => scanSnapshot(snapshot, { mode: "live" as unknown as "fixture" })).toThrow(
      /LIVE_SCANNER_ADAPTERS_UNAVAILABLE/
    );

    const client = new GitHubSourceClient({
      fetchImpl: async () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } })
    });
    await expect(
      client.fetchSkillSnapshot(parseGitHubSkillInput("https://github.com/acme/demo"))
    ).rejects.toMatchObject({ code: "GITHUB_REDIRECT_REJECTED" });
  });

  it("validates AI budget integers/prices, allowlists provider endpoints, and aborts fetch on timeout", async () => {
    const mem = new AiBudgetLedger(5);
    expect(() =>
      mem.registerPrice("openai_responses", "m1", { input_microusd_per_1k: -10, output_microusd_per_1k: 10 })
    ).toThrow(/INVALID_BUDGET_VALUE/);
    expect(
      mem.reserve({
        reservation_id: "bad_tok",
        utc_day: "2026-12-27",
        provider: "openai_responses",
        model: "m1",
        max_input_tokens: -100,
        max_output_tokens: 10
      }).ok
    ).toBe(false);

    const d1 = new LocalD1Ledger(":memory:");
    try {
      const dbBudget = new D1AiBudgetLedger(d1.db);
      expect(() =>
        dbBudget.registerPrice("openai_responses", "m1", {
          input_microusd_per_1k: Number.NaN,
          output_microusd_per_1k: 10
        })
      ).toThrow(/INVALID_BUDGET_VALUE/);
    } finally {
      d1.close();
    }

    expect(() =>
      createFetchProviderTransport({ endpoint: "https://evil.example/v1", apiKey: "k" })
    ).toThrow(/PROVIDER_ENDPOINT_NOT_ALLOWLISTED/);

    let aborted = false;
    const transport = createFetchProviderTransport({
      endpoint: "https://api.openai.com/v1/responses",
      apiKey: "k",
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("ABORTED_BY_SIGNAL"));
          });
        })
    });
    const snap = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const scanRes = scanSnapshot(snap, { mode: "fixture" });
    const bundle = buildEvidenceBundle({ snapshot: snap, engines: scanRes.engines, findings: scanRes.findings });
    const res = await reviewEvidence(bundle, {
      provider: "openai_responses",
      model: "gpt-test",
      apiKey: "k",
      timeoutMs: 25,
      transport
    });
    expect(res.status).toBe("failed");
    expect(aborted).toBe(true);
  });

  it("enforces two-step /delete, tombstone on /watch, /video quota, /status authorization, distinct contact key, and no contact stored on denied", async () => {
    const ledger = new LocalD1Ledger(":memory:");
    const telegram = new FakeTelegramTransport();
    const t0 = new Date("2026-12-27T10:00:00Z");

    // Distinct contact_encryption_key mandatory
    expect(
      () =>
        new SoiRepoGateway(
          {
            bot_id: "b",
            webhook_secret: "s",
            hmac_secret: "same_secret_1234",
            contact_encryption_key: "same_secret_1234",
            github_webhook_secret: "g",
            public_base_url: "https://soirepo.dev"
          },
          ledger,
          telegram
        )
    ).toThrow(/CONTACT_ENCRYPTION_KEY_REQUIRED_AND_DISTINCT/);

    const gateway = new SoiRepoGateway(
      {
        bot_id: "b1",
        webhook_secret: "sec",
        hmac_secret: "hmac_distinct_key",
        contact_encryption_key: "contact_distinct_key",
        github_webhook_secret: "gh_sec",
        public_base_url: "https://soirepo.dev",
        watch_enabled: true,
        video_enabled: true
      },
      ledger,
      telegram,
      async (parsed) => ({
        repository_id: parsed.repository === "acme/demo" ? "4242" : "4243",
        repository: parsed.repository,
        visibility: "public",
        commit_sha: "a".repeat(40),
        scope_path: parsed.pathHint ?? ".",
        license_spdx: "MIT",
        snapshot_hash: "b".repeat(64)
      })
    );

    try {
      // Un-armed `/delete confirm` must NOT delete
      await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "/consent" }
        }),
        now: t0
      });
      const prematureConfirm = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 2,
          message: { message_id: 2, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "/delete confirm" }
        }),
        now: t0
      });
      expect(prematureConfirm.action).toBe("delete_confirmation_required");
      const actor100 = computeActorKey("100", "hmac_distinct_key");
      expect(ledger.hasActiveConsent("public", actor100, "review")).toBe(true);

      // Invalid arg `/delete foo` rejected cleanly
      const badDel = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 3,
          message: { message_id: 3, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "/delete foo" }
        }),
        now: t0
      });
      expect(badDel.action).toBe("delete_usage");

      // Submit a work for actor 100, ensure actor 200 cannot inspect it via /status
      const subRes = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 4,
          message: { message_id: 4, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "https://github.com/acme/demo" }
        }),
        now: t0
      });
      expect(subRes.admission?.outcome).toBe("reserved");
      const workId = subRes.admission!.work_id!;

      const unauthorizedStatus = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 5,
          message: { message_id: 5, from: { id: 200 }, chat: { id: 200, type: "private" }, text: `/status ${workId}` }
        }),
        now: t0
      });
      expect(unauthorizedStatus.action).toBe("status_not_found");

      // Denied admission (active review limit) must NOT store another encrypted contact row
      const contactsBefore = (ledger.db.prepare("SELECT COUNT(*) AS c FROM contacts").get() as { c: number }).c;
      const deniedActive = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 6,
          message: { message_id: 6, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "https://github.com/acme/other" }
        }),
        now: t0
      });
      expect(deniedActive.admission?.outcome).toBe("denied");
      const contactsAfter = (ledger.db.prepare("SELECT COUNT(*) AS c FROM contacts").get() as { c: number }).c;
      expect(contactsAfter).toBe(contactsBefore);

      // /video enforces 1/day + 1 active video quota via admitSubmission
      const rep = makeValidReport();
      expect(ledger.storeCanonicalReport({ domain_id: "public", report: rep }).ok).toBe(true);
      const vid1 = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 7,
          message: { message_id: 7, from: { id: 100 }, chat: { id: 100, type: "private" }, text: `/video ${rep.report_id} vi` }
        }),
        now: t0
      });
      expect(vid1.action).toContain("video_requested:");
      const vid2 = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 8,
          message: { message_id: 8, from: { id: 100 }, chat: { id: 100, type: "private" }, text: `/video ${rep.report_id} en` }
        }),
        now: t0
      });
      expect(vid2.action).toContain("video_denied:DAILY_VIDEO_QUOTA_EXCEEDED");

      // Two-step /delete -> /delete confirm -> tombstone blocks /watch
      await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 9,
          message: { message_id: 9, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "/delete" }
        }),
        now: t0
      });
      const delOk = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 10,
          message: { message_id: 10, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "/delete confirm" }
        }),
        now: t0
      });
      expect(delOk.action).toBe("actor_deleted");

      const watchAfterDelete = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 11,
          message: { message_id: 11, from: { id: 100 }, chat: { id: 100, type: "private" }, text: "/watch sc_1 acme/demo" }
        }),
        now: t0
      });
      expect(watchAfterDelete.action).toBe("watch_blocked_tombstone");
      const watchCount = (
        ledger.db.prepare("SELECT COUNT(*) AS c FROM watches WHERE actor_key = ? AND state = 'active'").get(actor100) as { c: number }
      ).c;
      expect(watchCount).toBe(0);

      // Guest dedup persists across gateway restart via D1 inbox
      const g1 = await gateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 12,
          guest_message: { guest_query_id: "gq_persist_1", from_id: 300, text: "hi" }
        }),
        now: t0
      });
      expect(g1.action).toBe("guest_consent_required");
      const restartedGateway = new SoiRepoGateway(
        {
          bot_id: "b1",
          webhook_secret: "sec",
          hmac_secret: "hmac_distinct_key",
          contact_encryption_key: "contact_distinct_key",
          github_webhook_secret: "gh_sec",
          public_base_url: "https://soirepo.dev"
        },
        ledger,
        telegram
      );
      const g2 = await restartedGateway.handleTelegramWebhook({
        secretHeader: "sec",
        rawBody: JSON.stringify({
          update_id: 13,
          guest_message: { guest_query_id: "gq_persist_1", from_id: 300, text: "hi" }
        }),
        now: t0
      });
      expect(g2.action).toBe("guest_replay_ignored");
    } finally {
      ledger.close();
    }
  });

  it("enforces ledger target binding on analysis_key/dedup_key, cross-domain report conflict, video quota refund, D1 limiter atomicity, and HTTP domain/body guards", async () => {
    const ledger = new LocalD1Ledger(":memory:");
    const t0 = new Date("2026-12-27T10:00:00Z");
    try {
      const rep = makeValidReport();
      expect(ledger.storeCanonicalReport({ domain_id: "public", report: rep }).ok).toBe(true);
      // Cross-domain collision rejected
      expect(ledger.storeCanonicalReport({ domain_id: "tenant_a", report: rep })).toMatchObject({
        ok: false,
        reason: "CROSS_DOMAIN_REPORT_ID_CONFLICT"
      });

      // Caller supplying colliding analysis_key for a different target gets 409
      const forgedCache = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "forged_1",
        actor_key: "act_1",
        target_key: "tk_other",
        scope_id: "1111111111111111",
        analysis_key: rep.analysis_key!,
        dedup_key: "dk_other",
        repository_id: "9999",
        repository: "evil/other",
        scope_path: "skills/evil",
        commit_sha: "f".repeat(40),
        license_state: "MIT",
        now: t0
      });
      expect(forgedCache.http_status).toBe(409);
      expect(forgedCache.reason).toBe("ANALYSIS_KEY_TARGET_MISMATCH");

      // Video quota refunds on cancel & reconciler DLQ
      const vidWork = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "vid_cancel_1",
        actor_key: "act_vid",
        target_key: "tk_v1",
        scope_id: "abcdef1234567890",
        analysis_key: "2".repeat(64),
        dedup_key: "dk_v1",
        repository_id: "4242",
        repository: "acme/safe-skill",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        quota_bucket: "video",
        work_kind: "video_render",
        now: t0
      });
      expect(vidWork.outcome).toBe("reserved");
      const canceled = ledger.cancelActorSubscription({
        domain_id: "public",
        work_id: vidWork.work_id!,
        actor_key: "act_vid",
        now: t0
      });
      expect(canceled.work_canceled).toBe(true);
      expect(canceled.refunded).toBe(true);
      expect(ledger.getQuotaStatus("public", "act_vid", t0).video_remaining).toBe(1);

      // Atomic D1AdmissionRateLimiter.consume & collision-safe scope keys
      const limiter = new D1AdmissionRateLimiter(ledger.db, { maxActorBurst: 1 });
      expect(limiter.consume({ domain_id: "a", actorKey: "b:c", now: 1000 }).allowed).toBe(true);
      expect(limiter.consume({ domain_id: "a:b", actorKey: "c", now: 1000 }).allowed).toBe(true);
      expect(limiter.consume({ domain_id: "a", actorKey: "b:c", now: 1005 }).reason).toBe("ACTOR_BURST_LIMIT");

      // Gateway HTTP handler: invalid JSON 400, oversized body 413, worker domain binding 403
      const gw = new SoiRepoGateway(
        {
          bot_id: "b",
          webhook_secret: "s",
          hmac_secret: "h_secret_1",
          contact_encryption_key: "c_secret_1",
          github_webhook_secret: "g",
          public_base_url: "https://soirepo.dev"
        },
        ledger,
        new FakeTelegramTransport()
      );
      const http = createGatewayFetchHandler({
        gateway: gw,
        ledger,
        maxBodyBytes: 64,
        auth: {
          intakeToken: "int_tok",
          workerTokens: {
            tok_pub: { worker_id: "w1", allowed_pools: ["review"], allowed_domains: ["public"] }
          }
        }
      });
      const forbiddenDomain = await http.handle({
        method: "POST",
        pathname: "/internal/v1/leases",
        headers: { authorization: "Bearer tok_pub" },
        bodyText: JSON.stringify({ pool: "review", domain_id: "tenant_x" })
      });
      expect(forbiddenDomain.status).toBe(403);

      const badJsonHb = await http.handle({
        method: "POST",
        pathname: "/internal/v1/jobs/wrk_1234/heartbeat",
        headers: { authorization: "Bearer tok_pub" },
        bodyText: "{not-json"
      });
      expect(badJsonHb.status).toBe(400);

      const tooBig = await http.fetch(
        new Request("https://internal.local/internal/v1/leases", {
          method: "POST",
          headers: { authorization: "Bearer tok_pub" },
          body: "x".repeat(200)
        })
      );
      expect(tooBig.status).toBe(413);
    } finally {
      ledger.close();
    }
  });

  it("hardens worker lease/heartbeat cancellation, media delivery CAS, video hydration/sandbox/binaries, Daily scheduler, site edge guard, MCP body cap, SDK escaping, Watch consent, and CLI shard check", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-r1-hardening-"));
    const ledger = new LocalD1Ledger(":memory:");
    try {
      // 1. Worker rejects invalid work_id and aborts submission on mid-run heartbeat 410
      const badWorker = new StandaloneExternalWorker(
        {
          acquireLease: async () => ({
            work_id: "../../escape",
            lease_token: "lt",
            generation: 1,
            attempt: 1,
            lease_until: "2026-12-27T11:00:00Z"
          }),
          heartbeat: async () => ({ http_status: 200 }),
          submitResult: async () => ({ http_status: 200 })
        },
        "review",
        async () => ({ outcome: "failed" }),
        tmpDir
      );
      await expect(badWorker.runOnce()).rejects.toThrow(/INVALID_LEASE_WORK_ID/);

      let submitCalled = false;
      let hbCount = 0;
      const cancelWorker = new StandaloneExternalWorker(
        {
          acquireLease: async () => ({
            work_id: "wrk_valid_01",
            lease_token: "lt_1",
            generation: 2,
            attempt: 1,
            lease_until: "2026-12-27T11:00:00Z"
          }),
          heartbeat: async () => ({ http_status: ++hbCount === 1 ? 200 : 410 }),
          submitResult: async () => {
            submitCalled = true;
            return { http_status: 200 };
          }
        },
        "review",
        async () => ({ outcome: "ready" }),
        tmpDir,
        { heartbeatIntervalMs: 0 }
      );
      const cwRes = await cancelWorker.runOnce();
      expect(cwRes.submit_status).toBe(410);
      expect(submitCalled).toBe(false);

      // 2. VideoDeliveryRetryQueue CAS prevents double send on overlapping calls
      const deliveryQueue = new VideoDeliveryRetryQueue(ledger.db);
      deliveryQueue.enqueue({
        domain_id: "public",
        video_key: "vk_1",
        actor_key: "act_1",
        chat_ref: "chat_1",
        video_url: "https://cdn.soirepo.dev/v.mp4",
        now: new Date("2026-12-27T10:00:00Z")
      });
      let sendCalls = 0;
      const [p1, p2] = await Promise.all([
        deliveryQueue.processDue(
          async () => {
            sendCalls++;
            await new Promise((r) => setTimeout(r, 15));
            return { ok: true };
          },
          { now: new Date("2026-12-27T10:01:00Z") }
        ),
        deliveryQueue.processDue(
          async () => {
            sendCalls++;
            return { ok: true };
          },
          { now: new Date("2026-12-27T10:01:00Z") }
        )
      ]);
      expect(sendCalls).toBe(1);
      expect(p1.sent + p2.sent).toBe(1);

      // 3. Video binary allowlist + sandboxVerified=false + D1 hydration across restarts
      await expect(probeWithFfprobe("/tmp/x.mp4", "/bin/sh")).rejects.toThrow(/DISALLOWED_MEDIA_BINARY/);
      await expect(inspectVideoWithFfmpeg(path.join(tmpDir, "missing.mp4"))).rejects.toThrow(/INVALID_OR_MISSING_VIDEO_FILE/);

      const report = makeValidReport();
      const vp1 = new VideoPipeline({ videoEnabled: true, db: ledger.db });
      const rights = evaluateRights({
        origin: "https://github.com/acme/safe-skill",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      rights.decisions.media_publication = "allow";
      const renderer = new LumReelsRendererAdapter();
      const noSandbox = await vp1.runVideoJob({
        actor_key: "a1",
        report,
        reportRevision: 1,
        locale: "vi",
        aspectRatio: "9:16",
        renderer,
        assets: { assets: [{ asset_id: "bg", license: "CC0-1.0", reuse_allowed: true }] },
        templateVersion: "tpl-v1",
        voiceId: null,
        sandboxVerified: false,
        getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
      });
      expect(noSandbox.ok).toBe(false);
      expect(noSandbox.job.reason).toBe("RENDER_SANDBOX_ISOLATION_UNVERIFIED");

      const okVid = await vp1.runVideoJob({
        actor_key: "a1",
        report,
        reportRevision: 1,
        locale: "vi",
        aspectRatio: "9:16",
        renderer,
        assets: { assets: [{ asset_id: "bg", license: "CC0-1.0", reuse_allowed: true }] },
        templateVersion: "tpl-v1",
        voiceId: null,
        sandboxVerified: true,
        getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
      });
      expect(okVid.ok).toBe(true);
      const vp2 = new VideoPipeline({ videoEnabled: true, db: ledger.db });
      expect(vp2.getJob(okVid.job.video_key)?.state).toBe("published");

      // 4. DailyExternalScheduler validates utcDay & persists idempotency across restarts
      const dailySvc = new SoiRepoDailyService({ dailyEnabled: true });
      const sched1 = new DailyExternalScheduler(dailySvc, tmpDir);
      expect(sched1.runForUtcDay({ utcDay: "../../etc", candidates: [] }).reason).toBe("INVALID_UTC_DAY_FORMAT");
      expect(sched1.runForUtcDay({ utcDay: "2026-02-31", candidates: [] }).reason).toBe("INVALID_UTC_DAY_FORMAT");
      expect(sched1.runForUtcDay({ utcDay: "2026-12-27", candidates: [] }).ok).toBe(true);
      const sched2 = new DailyExternalScheduler(dailySvc, tmpDir);
      expect(sched2.runForUtcDay({ utcDay: "2026-12-27", candidates: [] }).skipped).toBe(true);

      // 5. Site edge guard + stale cleanup + CLI validate-shard verification + reconcilePublishedReport fixture rejection
      const regDir = path.join(tmpDir, "reg");
      const siteDir = path.join(tmpDir, "site");
      const pub = new RegistryPublisher(regDir);
      const published = pub.publishReport({ report, rights });
      expect(published.ok).toBe(true);
      pub.buildIndex({ suppressionVersion: "sup-v1" });
      buildStaticSite({ registryDir: regDir, outDir: siteDir });

      // Validate real shard files via CLI
      const shardOk = await runCli(["validate-shard", "--id", "s1", "--dir", siteDir]);
      expect(shardOk.exitCode).toBe(0);
      // Tamper a shard page -> validate-shard MUST fail
      fs.appendFileSync(path.join(siteDir, "api/v1/shards/page-0001.json"), " ");
      const shardTampered = await runCli(["validate-shard", "--id", "s1", "--dir", siteDir]);
      expect(shardTampered.exitCode).toBe(1);

      // Edge handler returns 410 for suppressed report and 200 for allowed
      const suppressed = new Set<string>();
      const guard = new SuppressionEdgeGuard(() => ({
        version: "sup-v1",
        suppressed_reports: suppressed,
        suppressed_scopes: new Set(),
        suppressed_repos: new Set()
      }));
      const edge = createSiteEdgeHandler({ siteDir, suppressionGuard: guard, buildSuppressionVersion: "sup-v1" });
      expect((await edge(new Request(`https://soirepo.dev/r/${report.report_id}`))).status).toBe(200);
      suppressed.add(report.report_id);
      expect((await edge(new Request(`https://soirepo.dev/r/${report.report_id}`))).status).toBe(410);

      // Rebuilding site after suppressing removes stale report file from disk
      pub.buildIndex({ suppressedReports: new Set([report.report_id]), suppressionVersion: "sup-v2" });
      buildStaticSite({ registryDir: regDir, outDir: siteDir });
      expect(fs.existsSync(path.join(siteDir, "api/v1/reports", `${report.report_id}.json`))).toBe(false);

      // reconcilePublishedReport rejects fixture reports
      const fixtureFile = path.join(tmpDir, "fixture-report.json");
      const fixtureReport = makeValidReport({ report_id: "r_fix_01", fixture: true });
      fs.writeFileSync(fixtureFile, JSON.stringify(fixtureReport), "utf8");
      const rec = reconcilePublishedReport(
        tmpDir,
        "fixture-report.json",
        `sha256:${sha256Hex(canonicalSerialize(fixtureReport))}`
      );
      expect(rec.state).toBe("invalid_report");

      // 6. MCP HTTP 413 body cap + SDK HTML escaping + target.path schema tightening + Telegram URL encoding
      const mcp = new ReadOnlyMcpServer({
        getIndex: () => ({
          schema_version: "1.0",
          generated_at: "2026-12-27T00:00:00Z",
          suppression_version: "sup-v1",
          total_scopes: 0,
          recommended_scopes: [],
          scopes: []
        }),
        getReportById: () => null,
        getScopeHistory: () => [],
        isScopeStale: () => false,
        suppressionGuard: guard
      });
      const mcpHttp = createMcpHttpFetchHandler(mcp, { maxBodyBytes: 64 });
      const mcpBig = await mcpHttp(new Request("https://mcp.local/", { method: "POST", body: "a".repeat(200) }));
      expect(mcpBig.status).toBe(413);

      const health = new AdapterHealthDashboard();
      health.record({ adapter_id: "<script>alert(1)</script>", kind: "reviewer", ok: true });
      expect(health.renderHtml()).not.toContain("<script>");
      expect(health.renderHtml()).toContain("&lt;script&gt;");

      const badPathRep = makeValidReport({
        target: { ...report.target, path: "skills/../evil?x=1#y" } as PublicReportV1["target"]
      });
      expect(validatePublicReport(badPathRep).valid).toBe(false);

      const encSummary = renderTelegramSummary({
        report: makeValidReport({
          target: { ...report.target, path: "skills/my skill" } as PublicReportV1["target"]
        }),
        publicBaseUrl: "https://soirepo.dev"
      });
      expect(encSummary.buttons.find((b) => b.label === "GitHub")?.url).toContain("my%20skill");

      // 7. WatchManager does NOT implicitly grant consent from watches row without consents table entry
      ledger.db
        .prepare(
          `INSERT INTO watches (watch_id, domain_id, actor_key, scope_id, repository_id, repository, prefs_json, has_app_webhook, last_known_sha, state, created_at, updated_at)
           VALUES ('w_no_consent', 'public', 'act_no_consent', 'sc_nc', '1', 'acme/nc', '{"new_commit":true,"release":true,"permission_increase":true,"license_change":true,"risk_downgrade":true}', 0, ?, 'active', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`
        )
        .run("a".repeat(40));
      const wm = new WatchManager({ db: ledger.db });
      const pollRes = wm.pollTarget({
        domain_id: "public",
        scope_id: "sc_nc",
        source: "poll",
        fetcher: () => ({ status: 200, head_sha: "b".repeat(40) })
      });
      expect(pollRes.polled).toBe(false);
      expect(pollRes.skipped_reason).toBe("NO_ACTIVE_WATCHERS");
    } finally {
      ledger.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
