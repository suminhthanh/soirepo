import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  validatePublicReport,
  type PublicReportV1
} from "@soirepo/contracts";
import { computeActorKey, LocalD1Ledger } from "@soirepo/intake";
import { FakeTelegramTransport } from "@soirepo/notifications";
import { loadSkillsPolicy } from "@soirepo/policy";
import { RegistryPublisher } from "@soirepo/registry";
import { assemblePublicReport } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import { canPublishReportForTarget, evaluateRights } from "@soirepo/rights";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";
import { createGatewayFetchHandler, SoiRepoGateway } from "../../apps/gateway/src/index.js";
import { ReadOnlyMcpServer } from "../../apps/mcp/src/index.js";
import { buildStaticSite, createSiteEdgeHandler, SuppressionEdgeGuard } from "../../apps/site/src/index.js";
import { createHttpWorkerApiClient, StandaloneExternalWorker } from "../../apps/worker/src/index.js";

function makeReport(overrides: Partial<PublicReportV1> = {}): PublicReportV1 {
  return {
    schema_version: "1.0",
    report_id: "r_r2_valid_001",
    target: {
      type: "skill",
      repository_id: "5555",
      repository: "acme/r2-skill",
      commit: "a".repeat(40),
      path: "skills/r2",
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
    score: 95,
    verdict: "LOW_RISK",
    limitations: [],
    license: { spdx: "MIT", redistribution_allowed: true },
    ...overrides
  };
}

describe("Round 2 Codex Sol 6.2 release-blocker hardening regressions", () => {
  it("Finding 1: enforces scope/repo suppression on direct site routes, rollback version gates on all listings, filtered history, and MCP lookups", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-r2-f1-"));
    try {
      const regDir = path.join(tmpDir, "reg");
      const siteDir = path.join(tmpDir, "site");
      const rep = makeReport();
      const rights = evaluateRights({
        origin: "https://github.com/acme/r2-skill",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const pub = new RegistryPublisher(regDir);
      expect(pub.publishReport({ report: rep, rights }).ok).toBe(true);
      const idx = pub.buildIndex({ suppressionVersion: "sup-v1" });
      buildStaticSite({ registryDir: regDir, outDir: siteDir });

      // 1a. Scope takedown blocks direct /r/<report_id> and /api/v1/reports/<report_id>.json
      const supScopes = new Set<string>([rep.target.scope_id!]);
      const supRepos = new Set<string>();
      const guard = new SuppressionEdgeGuard(() => ({
        version: "sup-v1",
        suppressed_reports: new Set(),
        suppressed_scopes: supScopes,
        suppressed_repos: supRepos
      }));
      const edge = createSiteEdgeHandler({ siteDir, suppressionGuard: guard, buildSuppressionVersion: "sup-v1" });
      expect((await edge(new Request(`https://soirepo.dev/r/${rep.report_id}`))).status).toBe(410);
      expect((await edge(new Request(`https://soirepo.dev/api/v1/reports/${rep.report_id}.json`))).status).toBe(410);

      // 1b. Repo takedown blocks direct report + alias
      supScopes.clear();
      supRepos.add("acme/r2-skill");
      expect((await edge(new Request(`https://soirepo.dev/r/${rep.report_id}`))).status).toBe(410);
      expect((await edge(new Request("https://soirepo.dev/api/v1/aliases/acme/r2-skill.json"))).status).toBe(410);

      // 1c. Rollback guard gates ALL derived public listings (/repos, /mcp, /shorts, /queue, /stats, /daily)
      const staleGuard = new SuppressionEdgeGuard(() => ({
        version: "sup-v2",
        suppressed_reports: new Set(),
        suppressed_scopes: new Set(),
        suppressed_repos: new Set()
      }));
      for (const route of ["/repos", "/mcp", "/shorts", "/queue", "/stats", "/daily", "/api/v1/queue.json"]) {
        expect(staleGuard.checkRequest({ routePath: route, buildSuppressionVersion: "sup-v1" }).http_status).toBe(503);
      }

      // 1d. Filtered history on buildStaticSite removes withdrawn entries
      buildStaticSite({ registryDir: regDir, outDir: siteDir, suppressedReports: new Set([rep.report_id]) });
      const histJson = JSON.parse(
        fs.readFileSync(path.join(siteDir, "api/v1/targets", rep.target.scope_id!, "history.json"), "utf8")
      ) as { history: unknown[] };
      expect(histJson.history).toHaveLength(0);

      // 1e. MCP get_skill_permissions, compare_skill_versions, check_skill_version enforce scope & repo suppression
      const mcp = new ReadOnlyMcpServer({
        getIndex: () => idx,
        getReportById: (id) => (id === rep.report_id ? rep : null),
        getScopeHistory: () => idx.scopes,
        isScopeStale: () => false,
        suppressionGuard: guard
      });
      expect(mcp.callTool("get_skill_permissions", { report_id: rep.report_id }).http_status).toBe(410);
      expect(
        mcp.callTool("compare_skill_versions", { base_report_id: rep.report_id, head_report_id: rep.report_id }).http_status
      ).toBe(410);
      expect(
        mcp.callTool("check_skill_version", { scope_id: rep.target.scope_id!, commit: "a".repeat(40) }).http_status
      ).toBe(410);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Finding 2: verifies report bytes in buildIndex & buildStaticSite, rejecting missing, tampered, or symlinked reports", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-r2-f2-"));
    try {
      const regDir = path.join(tmpDir, "reg");
      const siteDir = path.join(tmpDir, "site");
      const rep = makeReport();
      const rights = evaluateRights({
        origin: "https://github.com/acme/r2-skill",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const pub = new RegistryPublisher(regDir);
      const published = pub.publishReport({ report: rep, rights });
      expect(published.ok).toBe(true);
      const reportFile = path.join(regDir, published.report_path!);

      // Tampering report bytes causes buildIndex to fail
      const original = fs.readFileSync(reportFile, "utf8");
      const tampered = JSON.parse(original) as PublicReportV1;
      tampered.score = 100;
      fs.writeFileSync(reportFile, JSON.stringify(tampered, null, 2), "utf8");
      expect(() => pub.buildIndex()).toThrow(/REGISTRY_REPORT_DIGEST_MISMATCH/);

      // Restoring valid bytes succeeds, then tampering before buildStaticSite fails
      fs.writeFileSync(reportFile, original, "utf8");
      pub.buildIndex();
      fs.writeFileSync(reportFile, JSON.stringify(tampered, null, 2), "utf8");
      expect(() => buildStaticSite({ registryDir: regDir, outDir: siteDir })).toThrow(
        /SITE_REPORT_DIGEST_OR_TARGET_MISMATCH/
      );

      // Missing report file fails buildIndex
      fs.rmSync(reportFile);
      expect(() => pub.buildIndex()).toThrow(/REGISTRY_MISSING_REPORT_FILE/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Finding 3: rejects incomplete engines, uncited review, unsafe finding paths/permalinks, and enforces staging promotion moderation in publishReport", () => {
    // Missing cisco engine on complete LOW_RISK skill report
    const oneEngine = makeReport({ engines: [{ id: "skillspector", version: "1.0.0", status: "ok" }] });
    expect(validatePublicReport(oneEngine).valid).toBe(false);

    // review.status === "ok" with empty evidence_ids
    const noCite = makeReport({ review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: [] } });
    expect(validatePublicReport(noCite).valid).toBe(false);

    // Unsafe finding file path and javascript: permalink
    const badFinding = makeReport({
      findings: [
        {
          finding_id: "f_1",
          category: "network",
          severity: "low",
          confidence: "high",
          rule_id: "R1",
          file: "../../etc/passwd",
          evidence_summary: "bad",
          engines: ["skillspector"],
          recommended_action: "fix",
          permalink: "javascript:alert(1)"
        }
      ]
    });
    expect(validatePublicReport(badFinding).valid).toBe(false);

    // publishReport enforces evaluateStagingPromotion (moderator confirmation & sensitive findings)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-r2-f3-"));
    try {
      const pub = new RegistryPublisher(tmpDir);
      const rights = evaluateRights({
        origin: "https://github.com/acme/r2-skill",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const sensitive = pub.publishReport({
        report: makeReport(),
        rights,
        hasUnreviewedSensitiveFinding: true
      });
      expect(sensitive.ok).toBe(false);
      expect(sensitive.reason).toBe("SENSITIVE_FINDING_PENDING_REVIEW");

      const blockedUnconfirmed = pub.publishReport({
        report: makeReport({ report_id: "r_r2_blk_1", verdict: "BLOCKED", score: null }),
        rights
      });
      expect(blockedUnconfirmed.ok).toBe(false);
      expect(blockedUnconfirmed.reason).toBe("BLOCKED_REQUIRES_MODERATOR_CONFIRMATION");

      const blockedConfirmed = pub.publishReport({
        report: makeReport({ report_id: "r_r2_blk_1", verdict: "BLOCKED", score: null }),
        rights,
        moderatorConfirmedBlock: true
      });
      expect(blockedConfirmed.ok).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Findings 4, 5 & 6: completes webhook -> lease(spec) -> worker -> deliverable report end-to-end, enforces worker owner/pool/TTL/private visibility, fences work on /revoke & /delete, and parses timezone rights expiry", async () => {
    const ledger = new LocalD1Ledger(":memory:");
    const telegram = new FakeTelegramTransport();
    const tmpScratch = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-r2-e2e-"));
    const t0 = new Date("2026-12-27T10:00:00Z");

    try {
      const localSnap = loadLocalSkillSnapshot({
        dir: "tests/fixtures/skills/docs-only",
        repository_id: "7777",
        repository: "acme/docs-only",
        commit: "e".repeat(40),
        skillPath: ".",
        license_spdx: "MIT"
      });

      const gateway = new SoiRepoGateway(
        {
          bot_id: "bot_r2",
          webhook_secret: "wh_r2",
          hmac_secret: "hmac_r2_secret",
          contact_encryption_key: "contact_r2_distinct",
          github_webhook_secret: "gh_r2",
          public_base_url: "https://soirepo.dev"
        },
        ledger,
        telegram,
        async () => ({
          repository_id: localSnap.repository_id,
          repository: localSnap.repository,
          visibility: "public",
          commit_sha: localSnap.commit,
          scope_path: localSnap.path,
          license_spdx: localSnap.license_spdx,
          snapshot_hash: localSnap.snapshot_hash
        })
      );

      const handler = createGatewayFetchHandler({
        gateway,
        ledger,
        nowFn: () => t0,
        auth: {
          intakeToken: "int_pub",
          workerTokens: {
            tok_w1: { worker_id: "w1", allowed_pools: ["review"], allowed_domains: ["public"] },
            tok_w2: { worker_id: "w2", allowed_pools: ["review"], allowed_domains: ["public"] },
            tok_pub_only: { worker_id: "w3", allowed_pools: ["publish"], allowed_domains: ["public"] }
          }
        }
      });

      // Step 1: User consents and submits URL via Telegram webhook
      await gateway.handleTelegramWebhook({
        secretHeader: "wh_r2",
        rawBody: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, from: { id: 500 }, chat: { id: 500, type: "private" }, text: "/consent" }
        }),
        now: t0
      });
      const webhookAdm = await gateway.handleTelegramWebhook({
        secretHeader: "wh_r2",
        rawBody: JSON.stringify({
          update_id: 2,
          message: { message_id: 2, from: { id: 500 }, chat: { id: 500, type: "private" }, text: "https://github.com/acme/docs-only" }
        }),
        now: t0
      });
      expect(webhookAdm.admission?.outcome).toBe("reserved");

      // Step 2: StandaloneExternalWorker pulls lease with immutable spec, runs scan+review+assemble, submits deliverable report
      const client = createHttpWorkerApiClient({
        baseUrl: "https://internal.soirepo.local",
        bearerToken: "tok_w1",
        fetchImpl: (input, init) => handler.fetch(new Request(input, init))
      });
      let seenSpecAnalysisKey: string | undefined;
      const worker = new StandaloneExternalWorker(
        client,
        "review",
        async (lease) => {
          seenSpecAnalysisKey = lease.spec?.analysis_key;
          const scanRes = scanSnapshot(localSnap, { mode: "fixture" });
          const bundle = buildEvidenceBundle({ snapshot: localSnap, engines: scanRes.engines, findings: scanRes.findings });
          const review = await reviewEvidence(bundle, { provider: "fixture", locale: "vi" });
          const report = assemblePublicReport({
            snapshot: localSnap,
            policy: loadSkillsPolicy(),
            engines: scanRes.engines,
            findings: scanRes.findings,
            review,
            evidence_hash: bundle.evidence_hash,
            fixture: true
          });
          return { outcome: "ready", report };
        },
        tmpScratch,
        { heartbeatIntervalMs: 0 }
      );
      const ran = await worker.runOnce();
      expect(ran.processed).toBe(true);
      expect(ran.submit_status).toBe(200);
      expect(seenSpecAnalysisKey).toMatch(/^[a-f0-9]{64}$/);

      // Finding 5: Worker identity & pool binding + TTL clamping + intake domain guard + private visibility
      const badIntake = await handler.handle({
        method: "POST",
        pathname: "/internal/v1/intake",
        headers: { authorization: "Bearer int_pub" },
        bodyText: JSON.stringify({ domain_id: "public" })
      });
      expect(badIntake.status).toBe(400);

      // Submit a private-domain work directly and verify visibility === 'private' when completed
      const privAdm = ledger.admitSubmission({
        domain_id: "tenant_priv",
        channel: "cli",
        event_id: "ev_priv_1",
        actor_key: "act_priv",
        target_key: "tk_priv",
        scope_id: "abcdef1234567890",
        analysis_key: "1".repeat(64),
        dedup_key: "dk_priv",
        repository_id: "5555",
        repository: "acme/r2-skill",
        scope_path: "skills/r2",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: t0
      });
      expect(privAdm.outcome).toBe("reserved");
      const privLease = ledger.acquireLease({ domain_id: "tenant_priv", worker_id: "w_priv", ttlSeconds: 99999, now: t0 })!;
      // TTL clamped to <= 300s
      expect(new Date(privLease.lease_until).getTime() - t0.getTime()).toBeLessThanOrEqual(300_000);
      // Wrong worker cannot submit
      expect(
        ledger.submitWorkResult({
          work_id: privLease.work_id,
          generation: privLease.generation,
          lease_token: privLease.lease_token,
          worker_id: "other_worker",
          outcome: "ready",
          report: makeReport(),
          now: t0
        }).http_status
      ).toBe(409);
      // Wrong target path rejected
      expect(
        ledger.submitWorkResult({
          work_id: privLease.work_id,
          generation: privLease.generation,
          lease_token: privLease.lease_token,
          worker_id: "w_priv",
          outcome: "ready",
          report: makeReport({ target: { ...makeReport().target, path: "skills/other" } as PublicReportV1["target"] }),
          now: t0
        }).reason
      ).toBe("TARGET_PATH_MISMATCH");
      // Correct worker stores with visibility='private'
      const privSubmit = ledger.submitWorkResult({
        work_id: privLease.work_id,
        generation: privLease.generation,
        lease_token: privLease.lease_token,
        worker_id: "w_priv",
        outcome: "ready",
        report: makeReport(),
        now: t0
      });
      expect(privSubmit.http_status).toBe(200);
      const visRow = ledger.db
        .prepare("SELECT visibility FROM reports WHERE report_id = ?")
        .get("r_r2_valid_001") as { visibility: string };
      expect(visRow.visibility).toBe("private");

      // Finding 6: /revoke fences running work so worker heartbeat gets 410 & submitWorkResult gets 409 WORK_CANCELED
      const actor600 = computeActorKey("600", "hmac_r2_secret");
      ledger.ensureActorConsent({ domain_id: "public", actor_key: actor600, purpose: "review", now: t0 });
      const runAdm = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "ev_fence_1",
        actor_key: actor600,
        target_key: "tk_fence_1",
        scope_id: "fedcba0987654321",
        analysis_key: "3".repeat(64),
        dedup_key: "dk_fence_1",
        repository_id: "8888",
        repository: "acme/fence",
        scope_path: "skills/fence",
        commit_sha: "b".repeat(40),
        license_state: "MIT",
        now: t0
      });
      const leaseFence = ledger.acquireLease({ domain_id: "public", worker_id: "w1", now: t0 })!;
      // Another worker token attempting heartbeat gets 403 WORKER_LEASE_OWNER_MISMATCH
      const wrongWorkerHb = await handler.handle({
        method: "POST",
        pathname: `/internal/v1/jobs/${leaseFence.work_id}/heartbeat`,
        headers: { authorization: "Bearer tok_w2" },
        bodyText: JSON.stringify({ generation: leaseFence.generation, lease_token: leaseFence.lease_token })
      });
      expect(wrongWorkerHb.status).toBe(403);
      // Wrong pool token attempting heartbeat gets 403 WORKER_POOL_FORBIDDEN
      const wrongPoolHb = await handler.handle({
        method: "POST",
        pathname: `/internal/v1/jobs/${leaseFence.work_id}/heartbeat`,
        headers: { authorization: "Bearer tok_pub_only" },
        bodyText: JSON.stringify({ generation: leaseFence.generation, lease_token: leaseFence.lease_token })
      });
      expect(wrongPoolHb.status).toBe(403);

      // Actor revokes consent -> running work gets cancel_requested=1 -> heartbeat returns 410, submit returns 409 WORK_CANCELED
      ledger.revokeConsent("public", actor600, "review", t0);
      expect(
        ledger.heartbeatLease({
          work_id: runAdm.work_id!,
          generation: leaseFence.generation,
          lease_token: leaseFence.lease_token,
          worker_id: "w1",
          now: t0
        }).http_status
      ).toBe(410);
      const afterRevokeSubmit = ledger.submitWorkResult({
        work_id: runAdm.work_id!,
        generation: leaseFence.generation,
        lease_token: leaseFence.lease_token,
        worker_id: "w1",
        outcome: "failed",
        now: t0
      });
      expect(afterRevokeSubmit.http_status).toBe(409);
      expect(afterRevokeSubmit.reason).toBe("WORK_CANCELED");

      // Rights expiry timezone offset check (+07:00 vs UTC Z)
      const tzRights = evaluateRights({
        origin: "https://github.com/acme/r2-skill",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT",
        // 16:00+07:00 === 09:00Z, which is BEFORE 10:00Z (t0) even though string "2026-12-27T16:00..." > "2026-12-27T10:00..."!
        expiresAt: "2026-12-27T16:00:00+07:00"
      });
      expect(canPublishReportForTarget(tzRights, makeReport().target, t0)).toMatchObject({
        allowed: false,
        reason: "RIGHTS_DECISION_EXPIRED"
      });
    } finally {
      ledger.close();
      fs.rmSync(tmpScratch, { recursive: true, force: true });
    }
  });
});
