import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PublicReportV1 } from "@soirepo/contracts";
import {
  evaluateStagingPromotion,
  RegistryPublisher,
  reconcilePublishedReport,
  validateContributionManifest
} from "@soirepo/registry";
import { evaluateRights } from "@soirepo/rights";

function makePublishableReport(overrides: Partial<PublicReportV1> = {}): PublicReportV1 {
  return {
    schema_version: "1.0",
    report_id: "r_prod_0001",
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
    coverage: { total: 3, checked: 3, skipped: 0, complete: true },
    engines: [
      { id: "skillspector", version: "1.2.0", status: "ok" },
      { id: "cisco", version: "2.0.1", status: "ok" }
    ],
    review: {
      status: "ok",
      locale: "vi",
      model_revision: "gpt-5.2-2026-12",
      summary: "Tóm tắt",
      evidence_ids: ["ev_meta_scope"]
    },
    findings: [],
    score: 96,
    verdict: "LOW_RISK",
    limitations: [],
    license: { spdx: "MIT", redistribution_allowed: false },
    ...overrides
  };
}

describe("Phase 03 Registry publisher, conflict detection, anti-stale & suppression (T14, T16)", () => {
  it("validates contribution manifests and reconciles the published digest", () => {
    const manifest = {
      schema_version: "1.0" as const,
      contribution_id: "contrib_001",
      repository_id: "1001",
      repository: "acme/skills",
      canonical_url: "https://github.com/acme/skills",
      commit: "a".repeat(40),
      path: "skills/demo",
      kind: "skill" as const,
      policy: "skills-v1"
    };
    expect(validateContributionManifest(manifest).valid).toBe(true);
    expect(validateContributionManifest({ ...manifest, canonical_url: "https://evil.example/acme/skills" }).valid).toBe(false);
  });

  it("rejects fixture reports, suppressed targets, denied rights, parent SHA mismatch, and digest conflicts", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-reg-"));
    try {
      const pub = new RegistryPublisher(tmp);
      const allowRights = evaluateRights({
        origin: "https://github.com/acme/skills",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const deniedRights = evaluateRights({
        origin: "https://github.com/acme/skills",
        commit: "a".repeat(40),
        visibility: "private",
        spdx: "MIT"
      });

      // Fixture report rejected
      const fixRes = pub.publishReport({
        report: makePublishableReport({ fixture: true, report_id: "r_fixture_99" }),
        rights: allowRights
      });
      expect(fixRes.ok).toBe(false);
      expect(fixRes.reason).toContain("FIXTURE_REPORT_FORBIDDEN_IN_PUBLISHER");

      // Private / denied rights rejected (T16)
      const privRes = pub.publishReport({
        report: makePublishableReport(),
        rights: deniedRights
      });
      expect(privRes.ok).toBe(false);
      expect(privRes.reason).toBe("RIGHTS_PUBLICATION_DENIED_OR_HELD");

      // Suppressed target rejected (T16)
      const supRes = pub.publishReport({
        report: makePublishableReport(),
        rights: allowRights,
        suppressed: true
      });
      expect(supRes.ok).toBe(false);
      expect(supRes.reason).toBe("TARGET_SUPPRESSED");

      // Parent SHA mismatch rejected (T14)
      const parentRes = pub.publishReport({
        report: makePublishableReport(),
        rights: allowRights,
        expectedParentSha: "a".repeat(40),
        currentHeadSha: "b".repeat(40)
      });
      expect(parentRes.ok).toBe(false);
      expect(parentRes.reason).toBe("PARENT_SHA_MISMATCH_REBASE_REQUIRED");

      // Valid publish succeeds
      const okRes = pub.publishReport({
        report: makePublishableReport(),
        rights: allowRights
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.latest_updated).toBe(true);
      const reconciled = reconcilePublishedReport(tmp, okRes.report_path!, okRes.payload_digest!);
      expect(reconciled.state).toBe("published");

      // Same report_id with mutated content triggers OBJECT_DIGEST_CONFLICT (03.1f)
      const conflictRes = pub.publishReport({
        report: makePublishableReport({ score: 80, verdict: "CAUTION" }),
        rights: allowRights
      });
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.reason).toBe("OBJECT_DIGEST_CONFLICT");

      // Delayed older report does NOT overwrite newer latest.json (T14)
      const olderRes = pub.publishReport({
        report: makePublishableReport({
          report_id: "r_prod_0000_old",
          created_at: "2026-12-26T10:00:00Z"
        }),
        rights: allowRights
      });
      expect(olderRes.ok).toBe(true);
      expect(olderRes.latest_updated).toBe(false);

      // Index excludes suppressed scopes on rebuild (T16) & emits queue.json + releases/<release-id>.json (03.1c)
      const idx1 = pub.buildIndex({
        suppressionVersion: "sup-v1",
        publicQueue: [
          { work_id: "wrk_q1", scope_id: "abcdef1234567890", kind: "skill", state: "queued", updated_at: "2026-12-27T10:00:00Z" }
        ]
      });
      expect(idx1.total_scopes).toBe(1);
      expect(idx1.recommended_scopes).toContain("abcdef1234567890");
      expect(fs.existsSync(path.join(tmp, "registry/queue.json"))).toBe(true);
      expect(fs.existsSync(path.join(tmp, `registry/releases/${idx1.release_manifest.release_id}.json`))).toBe(true);

      const sensHold = evaluateStagingPromotion({
        report: makePublishableReport(),
        rights: allowRights,
        hasUnreviewedSensitiveFinding: true
      });
      expect(sensHold.promoted).toBe(false);
      expect(sensHold.public_view).toBe("pending_only");

      const blockUnconfirmed = evaluateStagingPromotion({
        report: makePublishableReport({ verdict: "BLOCKED", score: null }),
        rights: allowRights,
        moderatorConfirmedBlock: false
      });
      expect(blockUnconfirmed.promoted).toBe(false);

      const blockConfirmed = evaluateStagingPromotion({
        report: makePublishableReport({ verdict: "BLOCKED", score: null }),
        rights: allowRights,
        moderatorConfirmedBlock: true
      });
      expect(blockConfirmed.promoted).toBe(true);
      expect(blockConfirmed.allow_recommended).toBe(false);

      const idx2 = pub.buildIndex({
        suppressedScopes: new Set(["abcdef1234567890"]),
        suppressionVersion: "sup-v2"
      });
      expect(idx2.total_scopes).toBe(0);
      expect(idx2.recommended_scopes).toHaveLength(0);
      const q2 = JSON.parse(fs.readFileSync(path.join(tmp, "registry/queue.json"), "utf8"));
      expect(q2.items).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
