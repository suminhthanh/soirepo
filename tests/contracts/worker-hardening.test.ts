import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { resetBadgeHeadCacheForTests } from "../../apps/gateway/src/worker.js";
import type { PublicReportV1 } from "@soirepo/contracts";

function createSqliteD1Shim() {
  const db = new DatabaseSync(":memory:");
  const migrationsDir = path.resolve(process.cwd(), "infra/d1/migrations");
  for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  let failSuppressions = false;
  const makeStmt = (query: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T = Record<string, unknown>>() {
      if (failSuppressions && query.includes("FROM suppressions")) {
        throw new Error("D1_SUPPRESSION_READ_FAILED");
      }
      const row = db.prepare(query).get(...(params as never[])) as T | undefined;
      return row ?? null;
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(query).all(...(params as never[])) as T[];
      return { results };
    },
    async run() {
      const info = db.prepare(query).run(...(params as never[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    }
  });
  return {
    raw: db,
    setFailSuppressions(flag: boolean) {
      failSuppressions = flag;
    },
    d1: {
      prepare(query: string) {
        return makeStmt(query);
      },
      async batch(statements: Array<{ run(): Promise<unknown> }>) {
        const out: unknown[] = [];
        for (const stmt of statements) {
          out.push(await stmt.run());
        }
        return out;
      }
    }
  };
}

function makeProdEnv(d1: unknown) {
  return {
    DB: d1 as never,
    APP_ENV: "production",
    PUBLIC_REPOSITORY: "suminhthanh/soirepo",
    PUBLIC_BASE_URL: "https://soirepo.zerobin.cc",
    AI_REVIEWER: "openai_responses",
    AI_GATEWAY_BASE_URL: "https://api.zerobin.cc/v1",
    AI_MODEL: "gpt-6-luna",
    SCANNER_IMAGE_DIGEST: "sha256:" + "1".repeat(64),
    DAILY_AI_BUDGET_USD: "0",
    DAILY_REVIEW_LIMIT: "50",
    DAILY_VIDEO_LIMIT: "1",
    TELEGRAM_USERNAME: "SoiRepoBot",
    TELEGRAM_BOT_TOKEN: "12345678:prod_telegram_token_aaaa",
    TELEGRAM_WEBHOOK_SECRET: "prod_tg_webhook_secret_1111",
    GITHUB_WEBHOOK_SECRET: "prod_gh_webhook_secret_2222",
    AI_API_KEY: "prod_ai_api_key_3333333333",
    PSEUDONYM_HMAC_KEY: "prod_pseudonym_hmac_444444",
    CONTACT_ENCRYPTION_KEY: "prod_contact_enc_key_55555",
    INTERNAL_INTAKE_TOKEN: "prod_intake_token_66666666",
    WORKER_AUTH_TOKEN: "prod_worker_auth_777777777",
    VIDEO_ENABLED: "false",
    DAILY_ENABLED: "false",
    PRIVATE_SCAN_ENABLED: "false",
    PUBLICATION_ENABLED: "false",
    INTAKE_ENABLED: "true"
  };
}

const SAMPLE_COMMIT = "a".repeat(40);
const SAMPLE_REPORT: PublicReportV1 = {
  schema_version: "1.0",
  report_id: "r_prod_live_0001",
  target: {
    type: "skill",
    repository_id: "9001",
    repository: "acme/demo-skill",
    commit: SAMPLE_COMMIT,
    path: "skills/demo",
    scope_id: "abcdef1234567890"
  },
  created_at: "2026-12-28T10:00:00Z",
  policy: "skills-v1",
  policy_version: "1.0",
  analysis_key: "2".repeat(64),
  snapshot_hash: "3".repeat(64),
  evidence_hash: "4".repeat(64),
  coverage: { total: 3, checked: 3, skipped: 0, complete: true },
  engines: [
    { id: "skillspector", version: "2.14.0", status: "ok", files_considered: 3, files_checked: 3, files_skipped: 0, issue_count: 0 },
    { id: "cisco", version: "2.3.4", status: "ok", files_considered: 3, files_checked: 3, files_skipped: 0, issue_count: 0 }
  ],
  review: { status: "ok", locale: "vi", summary: "Skill đọc dữ liệu tĩnh an toàn.", evidence_ids: ["ev_meta_scope"] },
  findings: [],
  score: 96,
  verdict: "LOW_RISK",
  limitations: [],
  license: { spdx: "MIT", redistribution_allowed: false }
};

function signGitHub(secret: string, body: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("P2 Batch 2 Cloudflare Worker production hardening", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetBadgeHeadCacheForTests();
  });

  it("serves /healthz with APP_ENV=production and live /api/v1/badges/*.svg with HEAD verification, STALE, and UNKNOWN", async () => {
    const shim = createSqliteD1Shim();
    shim.raw
      .prepare(
        "INSERT INTO reports (report_id, domain_id, scope_id, analysis_key, evidence_hash, policy_version, verdict, is_complete, is_canonical, visibility, report_json, created_at) VALUES (?, 'public', ?, ?, ?, '1.0', 'LOW_RISK', 1, 1, 'public', ?, ?)"
      )
      .run(
        SAMPLE_REPORT.report_id,
        SAMPLE_REPORT.target.scope_id!,
        SAMPLE_REPORT.analysis_key!,
        SAMPLE_REPORT.evidence_hash!,
        JSON.stringify(SAMPLE_REPORT),
        SAMPLE_REPORT.created_at
      );

    const env = makeProdEnv(shim.d1);

    // 1. /healthz
    const health = await worker.fetch(new Request("https://soirepo.zerobin.cc/healthz"), env);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; config: { app_env: string; video_enabled: boolean } };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.config.app_env).toBe("production");
    expect(healthJson.config.video_enabled).toBe(false);

    // 2. Fresh HEAD -> LOW_RISK green SVG, bounded cache TTL <= 900s, never stale-if-error
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify([{ sha: SAMPLE_COMMIT }]), { status: 200, headers: { "Content-Type": "application/json", ETag: '"e1"' } })
    ) as unknown as typeof fetch;

    const freshBadge = await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/badges/abcdef1234567890.svg"), env);
    expect(freshBadge.status).toBe(200);
    expect(freshBadge.headers.get("content-type")).toContain("image/svg+xml");
    expect(freshBadge.headers.get("x-soirepo-badge-status")).toBe("LOW_RISK");
    expect(freshBadge.headers.get("etag")).toBeTruthy();
    expect(freshBadge.headers.get("cache-control")).toMatch(/max-age=\d+/);
    expect(freshBadge.headers.get("cache-control")).not.toContain("stale-if-error");
    expect(freshBadge.headers.get("cache-control")).not.toContain("immutable");
    const freshEtag = freshBadge.headers.get("etag")!;
    const notModifiedBadge = await worker.fetch(
      new Request("https://soirepo.zerobin.cc/api/v1/badges/abcdef1234567890.svg", { headers: { "If-None-Match": freshEtag } }),
      env
    );
    expect(notModifiedBadge.status).toBe(304);
    expect(notModifiedBadge.headers.get("etag")).toBe(freshEtag);
    const freshSvg = await freshBadge.text();
    expect(freshSvg).toContain("LOW_RISK");
    expect(freshSvg).toContain("#15803d");

    // 3. Changed HEAD -> STALE amber SVG
    resetBadgeHeadCacheForTests();
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify([{ sha: "b".repeat(40) }]), { status: 200, headers: { "Content-Type": "application/json" } })
    ) as unknown as typeof fetch;

    const staleBadge = await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/badges/abcdef1234567890.svg"), env);
    expect(staleBadge.status).toBe(200);
    expect(staleBadge.headers.get("x-soirepo-badge-status")).toBe("STALE");
    const staleSvg = await staleBadge.text();
    expect(staleSvg).toContain("STALE");
    expect(staleSvg).toContain("#d97706");

    // 4. GitHub API error -> UNKNOWN gray SVG (never green), no-store
    resetBadgeHeadCacheForTests();
    globalThis.fetch = vi.fn(async () => new Response("rate limited", { status: 403 })) as unknown as typeof fetch;

    const unknownBadge = await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/badges/abcdef1234567890.svg"), env);
    expect(unknownBadge.status).toBe(200);
    expect(unknownBadge.headers.get("x-soirepo-badge-status")).toBe("UNKNOWN");
    expect(unknownBadge.headers.get("cache-control")).toBe("no-store");
    const unknownSvg = await unknownBadge.text();
    expect(unknownSvg).toContain("UNKNOWN");
    expect(unknownSvg).toContain("#6b7280");
  });

  it("enforces 410 suppression and 503 fail-closed on /r/:id, /api/v1/reports/:id.json, /api/v1/badges/:scope.svg, and updates D1 via /hooks/github", async () => {
    const shim = createSqliteD1Shim();
    shim.raw
      .prepare(
        "INSERT INTO reports (report_id, domain_id, scope_id, analysis_key, evidence_hash, policy_version, verdict, is_complete, is_canonical, visibility, report_json, created_at) VALUES (?, 'public', ?, ?, ?, '1.0', 'LOW_RISK', 1, 1, 'public', ?, ?)"
      )
      .run(
        SAMPLE_REPORT.report_id,
        SAMPLE_REPORT.target.scope_id!,
        SAMPLE_REPORT.analysis_key!,
        SAMPLE_REPORT.evidence_hash!,
        JSON.stringify(SAMPLE_REPORT),
        SAMPLE_REPORT.created_at
      );

    const env = makeProdEnv(shim.d1);

    // Report JSON works before suppression
    const okJson = await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/reports/r_prod_live_0001.json"), env);
    expect(okJson.status).toBe(200);
    expect(okJson.headers.get("etag")).toBeTruthy();

    // Fail-closed 503 when suppression table cannot be read
    shim.setFailSuppressions(true);
    expect((await worker.fetch(new Request("https://soirepo.zerobin.cc/r/r_prod_live_0001"), env)).status).toBe(503);
    expect((await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/badges/abcdef1234567890.svg"), env)).status).toBe(503);
    shim.setFailSuppressions(false);

    // GitHub webhook: invalid signature rejected (401)
    const privPayload = JSON.stringify({ action: "privatized", repository: { full_name: "acme/demo-skill", private: true } });
    const badSig = await worker.fetch(
      new Request("https://soirepo.zerobin.cc/hooks/github", {
        method: "POST",
        headers: { "x-hub-signature-256": "sha256=deadbeef", "x-github-delivery": "deliv-001", "x-github-event": "repository" },
        body: privPayload
      }),
      env
    );
    expect(badSig.status).toBe(401);

    // GitHub webhook: valid repository privatized event writes inbox + audit_events + suppressions
    const goodSig = signGitHub(env.GITHUB_WEBHOOK_SECRET, privPayload);
    const okHook = await worker.fetch(
      new Request("https://soirepo.zerobin.cc/hooks/github", {
        method: "POST",
        headers: { "x-hub-signature-256": goodSig, "x-github-delivery": "deliv-001", "x-github-event": "repository" },
        body: privPayload
      }),
      env
    );
    expect(okHook.status).toBe(200);

    // Replay same delivery -> 200 deduped
    const replayHook = await worker.fetch(
      new Request("https://soirepo.zerobin.cc/hooks/github", {
        method: "POST",
        headers: { "x-hub-signature-256": goodSig, "x-github-delivery": "deliv-001", "x-github-event": "repository" },
        body: privPayload
      }),
      env
    );
    expect(replayHook.status).toBe(200);
    expect(((await replayHook.json()) as { deduped?: boolean }).deduped).toBe(true);

    // Different payload with same delivery ID -> 409 conflict
    const diffPayload = JSON.stringify({ action: "deleted", repository: { full_name: "acme/demo-skill", private: true } });
    const conflictHook = await worker.fetch(
      new Request("https://soirepo.zerobin.cc/hooks/github", {
        method: "POST",
        headers: {
          "x-hub-signature-256": signGitHub(env.GITHUB_WEBHOOK_SECRET, diffPayload),
          "x-github-delivery": "deliv-001",
          "x-github-event": "repository"
        },
        body: diffPayload
      }),
      env
    );
    expect(conflictHook.status).toBe(409);

    // Now /r/:id, /api/v1/reports/:id.json, and /api/v1/badges/:scope.svg ALL return 410 Gone!
    expect((await worker.fetch(new Request("https://soirepo.zerobin.cc/r/r_prod_live_0001"), env)).status).toBe(410);
    expect((await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/reports/r_prod_live_0001.json"), env)).status).toBe(410);
    expect((await worker.fetch(new Request("https://soirepo.zerobin.cc/api/v1/badges/abcdef1234567890.svg"), env)).status).toBe(410);

    // Verify audit_events row was recorded exactly once
    const auditCount = shim.raw.prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE action = 'github.webhook.repository'").get() as { cnt: number };
    expect(auditCount.cnt).toBe(1);

    // Queue consumer retries (never acks) when Telegram delivery fails
    shim.raw
      .prepare(
        "INSERT INTO works (work_id, domain_id, dedup_key, analysis_key, target_key, kind, state, priority, initiator_actor_key, due_at, attempt, max_attempts, generation, result_report_id, created_at, updated_at) VALUES ('work_q1', 'public', 'dk1', ?, 'tk1', 'skill_scan', 'ready', 1, 'v1_actor', '2026-12-28T00:00:00Z', 1, 3, 2, ?, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')"
      )
      .run(SAMPLE_REPORT.analysis_key!, SAMPLE_REPORT.report_id);
    shim.raw
      .prepare(
        "INSERT INTO subscriptions (subscription_id, domain_id, work_id, actor_key, is_initiator, delivery_ref, focus, request_id, state, created_at) VALUES ('sub_q1', 'public', 'work_q1', 'v1_actor', 1, NULL, 'summary', 'req_q1', 'active', '2026-12-28T00:00:00Z')"
      )
      .run();
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue({ messages: [{ body: { event_key: "evt_q1", event_type: "work.ready", work_id: "work_q1" }, ack, retry }] }, env);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });

  it("allows reviewing any public GitHub repository without SKILL.md via repository fallback", async () => {
    const { resolveGitHubSkillTarget } = await import("../../apps/gateway/src/github-runtime.js");
    const repoSha = "c".repeat(40);
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/plain-repo")) {
        return new Response(
          JSON.stringify({ id: 55501, full_name: "acme/plain-repo", private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/commits/main")) {
        return new Response(JSON.stringify({ sha: repoSha }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes(`/git/trees/${repoSha}`)) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: "README.md", type: "blob", mode: "100644", sha: "1".repeat(40), size: 120 },
              { path: "package.json", type: "blob", mode: "100644", sha: "2".repeat(40), size: 240 }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const target = await resolveGitHubSkillTarget("https://github.com/acme/plain-repo", { fetchImpl: mockFetch as unknown as typeof fetch });
    expect(target.target_kind).toBe("repository");
    expect(target.repository).toBe("acme/plain-repo");
    expect(target.commit_sha).toBe(repoSha);
    expect(target.scope_path).toBe(".");
    expect(target.file_count).toBe(2);
  });
});
