import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  canPublishDraftManually,
  DailyExternalScheduler,
  SoiRepoDailyService,
  type DailyCandidate
} from "@soirepo/daily";
import { loadSkillsPolicy } from "@soirepo/policy";
import { assemblePublicReport } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import { evaluateRights } from "@soirepo/rights";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";

async function makePublicSkillCandidate(overrides: Partial<DailyCandidate> & { repoId: string; repo: string }): Promise<DailyCandidate> {
  const snapshot = loadLocalSkillSnapshot({
    dir: "tests/fixtures/skills/docs-only",
    repository_id: overrides.repoId,
    repository: overrides.repo,
    commit: "a".repeat(40),
    license_spdx: "MIT"
  });
  const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
  const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });
  const review = await reviewEvidence(bundle, { provider: "fixture", locale: "vi" });
  const report = assemblePublicReport({
    snapshot,
    policy: loadSkillsPolicy(),
    engines: scanRes.engines,
    findings: scanRes.findings,
    review,
    evidence_hash: bundle.evidence_hash,
    fixture: false
  });
  const rights = evaluateRights({
    origin: `https://github.com/${overrides.repo}`,
    commit: "a".repeat(40),
    visibility: "public",
    spdx: "MIT"
  });
  return {
    domain_id: "public",
    report,
    rights,
    stale: false,
    suppressed: false,
    under_appeal: false,
    ...overrides
  };
}

describe("Phase 05.4 & T22: SoiRepo Daily disabled by default, filtered digest, and draft-only social adapters", () => {
  it("defaults DAILY_ENABLED=false on fresh install (T22)", () => {
    const daily = new SoiRepoDailyService();
    expect(daily.isEnabled()).toBe(false);
    const res = daily.generateDaily({ utcDay: "2026-12-27", candidates: [] });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("DAILY_ENABLED_IS_FALSE");
  });

  it("excludes private/suppressed/stale/appealed/held reports, uses 0 user quota, and never auto-posts", async () => {
    const valid = await makePublicSkillCandidate({ repoId: "1", repo: "acme/good-skill", is_new_notable: true });
    const privateTenant = await makePublicSkillCandidate({ repoId: "2", repo: "acme/private-skill", domain_id: "tenant_x" });
    const suppressed = await makePublicSkillCandidate({ repoId: "3", repo: "acme/takedown-skill", suppressed: true });
    const appealed = await makePublicSkillCandidate({ repoId: "4", repo: "acme/appealed-skill", under_appeal: true });
    const stale = await makePublicSkillCandidate({ repoId: "5", repo: "acme/stale-skill", stale: true });
    const heldRights = await makePublicSkillCandidate({ repoId: "6", repo: "acme/held-skill" });
    heldRights.rights.decisions.report_publication = "hold";

    const daily = new SoiRepoDailyService({ dailyEnabled: true });
    const res = daily.generateDaily({
      utcDay: "2026-12-27",
      candidates: [valid, privateTenant, suppressed, appealed, stale, heldRights]
    });

    expect(res.ok).toBe(true);
    const digest = res.digest!;
    expect(digest.user_review_quota_used).toBe(0);
    expect(digest.categories.skills.actual_count).toBe(1);
    expect(digest.categories.skills.items[0]!.report_id).toBe(valid.report.report_id);
    expect(digest.categories.new_notable.actual_count).toBe(1);
    expect(digest.html).toContain("acme/good-skill");
    expect(digest.html).not.toContain("private-skill");
    expect(digest.html).not.toContain("takedown-skill");
    expect(digest.rss_xml).toContain("<rss version=\"2.0\">");

    // 5 channels × 2 locales = 10 drafts, all auto_posted=false & requiring editor confirmation
    expect(digest.drafts).toHaveLength(10);
    expect(digest.drafts.every((d) => d.auto_posted === false && d.ai_disclosure_included === true)).toBe(true);
    expect(canPublishDraftManually(digest.drafts[0]!).allowed).toBe(false);
    expect(canPublishDraftManually(digest.drafts[0]!).missing).toEqual([
      "rights_confirmed",
      "ai_label_confirmed",
      "source_confirmed",
      "destination_confirmed"
    ]);

    // 05.4a: Standalone external UTC scheduler deduplicates per day and writes HTML/RSS/JSON/drafts
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-daily-sched-"));
    try {
      const sched = new DailyExternalScheduler(daily, tmpOut);
      const firstRun = sched.runForUtcDay({ utcDay: "2026-12-27", candidates: [valid] });
      expect(firstRun.ok).toBe(true);
      expect(firstRun.files?.every((f) => fs.existsSync(f))).toBe(true);

      const dupRun = sched.runForUtcDay({ utcDay: "2026-12-27", candidates: [valid] });
      expect(dupRun.ok).toBe(true);
      expect(dupRun.skipped).toBe(true);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
