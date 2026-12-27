import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validatePublicReport, type PublicReportV1 } from "@soirepo/contracts";
import { LocalD1Ledger } from "@soirepo/intake";
import { CallbackTokenManager } from "@soirepo/notifications";
import { RegistryPublisher } from "@soirepo/registry";
import { AiBudgetLedger } from "@soirepo/review";
import { evaluateRights } from "@soirepo/rights";
import { sanitizeFindingFilePath } from "@soirepo/scanners";
import { runCli } from "../../apps/cli/src/index.js";
import { evaluateBadge, SuppressionEdgeGuard } from "../../apps/site/src/index.js";

function makeValidReport(overrides: Partial<PublicReportV1> = {}): PublicReportV1 {
  return {
    schema_version: "1.0",
    report_id: "r_sec_0001",
    target: {
      type: "skill",
      repository_id: "1001",
      repository: "acme/skills",
      commit: "a".repeat(40),
      path: "skills/demo",
      scope_id: "abcdef1234567890"
    },
    created_at: "2026-12-27T10:00:00Z",
    policy: "skills-v1",
    policy_version: "1.0",
    analysis_key: "1".repeat(64),
    snapshot_hash: "2".repeat(64),
    evidence_hash: "3".repeat(64),
    coverage: { total: 2, checked: 2, skipped: 0, complete: true },
    engines: [
      { id: "skillspector", version: "1.2.0", status: "ok" },
      { id: "cisco", version: "2.0.1", status: "ok" }
    ],
    review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: ["ev_meta_scope"] },
    findings: [],
    score: 95,
    verdict: "LOW_RISK",
    limitations: [],
    license: { spdx: "MIT", redistribution_allowed: false },
    ...overrides
  };
}

describe("Codex Sol 6.2 security & contract regression tests", () => {
  it("rejects LOW_RISK verdict when coverage.complete is false, and badge fails closed to INCOMPLETE", () => {
    const bad = makeValidReport({
      coverage: { total: 2, checked: 1, skipped: 1, complete: false },
      verdict: "LOW_RISK",
      score: 95
    });
    expect(validatePublicReport(bad).valid).toBe(false);

    const badge = evaluateBadge({
      pointer: {
        scope_id: "abcdef1234567890",
        repository_id: "1001",
        repository: "acme/skills",
        path: "skills/demo",
        report_id: "r_sec_0001",
        commit: "a".repeat(40),
        verdict: "LOW_RISK",
        score: 95,
        policy: "skills-v1",
        complete: false,
        created_at: "2026-12-27T10:00:00Z",
        revision: 1,
        payload_digest: `sha256:${"a".repeat(64)}`
      },
      currentPolicy: "skills-v1",
      headCheck: { status: "ok", headCommit: "a".repeat(40), checkedAt: new Date("2026-12-27T10:00:00Z") },
      now: new Date("2026-12-27T10:01:00Z")
    });
    expect(badge.status).toBe("INCOMPLETE");
    expect(badge.color).not.toBe("#16a34a");
  });

  it("rejects worker result with expired lease (409) or mismatched analysis_key/commit (422), and rejects D1 digest mutation", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const t0 = new Date("2026-12-27T10:00:00Z");
      ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_bind_1",
        actor_key: "act_1",
        target_key: "tk_1",
        scope_id: "abcdef1234567890",
        analysis_key: "1".repeat(64),
        dedup_key: "dk_1",
        repository_id: "1001",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: t0
      });
      const lease = ledger.acquireLease({ domain_id: "public", worker_id: "w1", ttlSeconds: 60, now: t0 })!;

      // Expired lease -> 409
      const expired = ledger.submitWorkResult({
        work_id: lease.work_id,
        generation: lease.generation,
        lease_token: lease.lease_token,
        outcome: "ready",
        report: makeValidReport(),
        now: new Date("2026-12-27T10:05:00Z")
      });
      expect(expired.http_status).toBe(409);

      // Mismatched commit -> 422
      const wrongCommit = ledger.submitWorkResult({
        work_id: lease.work_id,
        generation: lease.generation,
        lease_token: lease.lease_token,
        outcome: "ready",
        report: makeValidReport({
          target: {
            type: "skill",
            repository_id: "1001",
            repository: "acme/skills",
            commit: "b".repeat(40),
            path: "skills/demo",
            scope_id: "abcdef1234567890"
          }
        }),
        now: new Date("2026-12-27T10:00:30Z")
      });
      expect(wrongCommit.http_status).toBe(422);
      expect(wrongCommit.reason).toBe("TARGET_COMMIT_MISMATCH");

      // Valid submission succeeds
      const ok = ledger.submitWorkResult({
        work_id: lease.work_id,
        generation: lease.generation,
        lease_token: lease.lease_token,
        outcome: "ready",
        report: makeValidReport(),
        now: new Date("2026-12-27T10:00:30Z")
      });
      expect(ok.http_status).toBe(200);

      // D1 immutability: mutating existing report_id with different content returns REPORT_DIGEST_CONFLICT
      const mutate = ledger.storeCanonicalReport({
        domain_id: "public",
        report: makeValidReport({ score: 50, verdict: "REVIEW" })
      });
      expect(mutate.ok).toBe(false);
      if (!mutate.ok) {
        expect(mutate.reason).toBe("REPORT_DIGEST_CONFLICT");
      }

      // Replay with changed focus returns 409
      const replayFocusDiff = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_bind_1",
        actor_key: "act_1",
        target_key: "tk_1",
        scope_id: "abcdef1234567890",
        analysis_key: "1".repeat(64),
        dedup_key: "dk_1",
        repository_id: "1001",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        focus: "network",
        now: t0
      });
      expect(replayFocusDiff.http_status).toBe(409);
    } finally {
      ledger.close();
    }
  });

  it("rejects rights bound to wrong origin, wrong commit, or expired timestamp in RegistryPublisher", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-rights-bind-"));
    try {
      const pub = new RegistryPublisher(tmp);
      const report = makeValidReport();

      const wrongOrigin = evaluateRights({
        origin: "https://github.com/other/repo",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      expect(pub.publishReport({ report, rights: wrongOrigin }).reason).toBe("RIGHTS_ORIGIN_MISMATCH");

      const wrongCommit = evaluateRights({
        origin: "https://github.com/acme/skills",
        commit: "f".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      expect(pub.publishReport({ report, rights: wrongCommit }).reason).toBe("RIGHTS_COMMIT_MISMATCH");

      const expired = evaluateRights({
        origin: "https://github.com/acme/skills",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT",
        expiresAt: "2020-01-01T00:00:00Z"
      });
      expect(pub.publishReport({ report, rights: expired }).reason).toBe("RIGHTS_DECISION_EXPIRED");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on malformed callback tokens, traversal finding paths, duplicate budget reservations, live CLI without --fixture, and route-parsed suppression", async () => {
    // Malformed callback tokens never throw
    const cb = new CallbackTokenManager("secret");
    expect(cb.verifyAndConsume("bad.short", "actor", "cancel").ok).toBe(false);
    expect(cb.verifyAndConsume("not_base64_json.aaaaaaaaaaaaaaaaaaaaaaaa", "actor", "cancel").ok).toBe(false);

    // Traversal/outside-snapshot finding paths return null instead of rewriting to SKILL.md
    expect(sanitizeFindingFilePath("../etc/passwd")).toBeNull();
    expect(sanitizeFindingFilePath("%2e%2e/secret.txt")).toBeNull();
    expect(sanitizeFindingFilePath("unknown.txt", new Set(["SKILL.md"]))).toBeNull();
    expect(sanitizeFindingFilePath("SKILL.md", new Set(["SKILL.md"]))).toBe("SKILL.md");

    // Duplicate budget reservation ID rejected
    const budget = new AiBudgetLedger(5);
    expect(
      budget.reserve({
        reservation_id: "dup_1",
        utc_day: "2026-12-27",
        provider: "fixture",
        model: "fixture",
        max_input_tokens: 1000,
        max_output_tokens: 500
      }).ok
    ).toBe(true);
    expect(
      budget.reserve({
        reservation_id: "dup_1",
        utc_day: "2026-12-27",
        provider: "fixture",
        model: "fixture",
        max_input_tokens: 1000,
        max_output_tokens: 500
      }).ok
    ).toBe(false);

    // CLI without --fixture fails closed instead of silently emitting fixture report
    const liveRes = await runCli(["review", "tests/fixtures/skills/docs-only", "--json"]);
    expect(liveRes.exitCode).toBe(2);
    expect(JSON.parse(liveRes.stdout).error_code).toBe("LIVE_ENGINES_UNAVAILABLE");

    // SuppressionEdgeGuard parses reportId & scopeId from route path even when caller omits explicit IDs
    const guard = new SuppressionEdgeGuard(() => ({
      version: "sup-v2",
      suppressed_reports: new Set(["r_blocked_1"]),
      suppressed_scopes: new Set(["sc_blocked_1"]),
      suppressed_repos: new Set()
    }));
    expect(guard.checkRequest({ routePath: "/r/r_blocked_1", buildSuppressionVersion: "sup-v2" }).http_status).toBe(
      410
    );
    expect(
      guard.checkRequest({ routePath: "/api/v1/badges/sc_blocked_1.svg", buildSuppressionVersion: "sup-v2" }).http_status
    ).toBe(410);
  });
});
