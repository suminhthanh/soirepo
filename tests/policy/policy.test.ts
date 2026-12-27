import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PublicEngineSummaryV1, PublicFindingV1, ReviewV1 } from "@soirepo/contracts";
import { evaluateSkillPolicy, loadSkillsPolicy, roundHalfUp } from "@soirepo/policy";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";

const okEngines: PublicEngineSummaryV1[] = [
  { id: "skillspector", version: "1.0.0", status: "ok", files_considered: 3, files_checked: 3, files_skipped: 0, issue_count: 0 },
  { id: "cisco", version: "1.0.0", status: "ok", files_considered: 3, files_checked: 3, files_skipped: 0, issue_count: 0 }
];

const okReview: ReviewV1 = {
  status: "ok",
  locale: "vi",
  model_revision: "fixture-v1",
  summary: "Tóm tắt",
  evidence_ids: ["ev_meta_scope"]
};

const fullCoverage = { total: 3, checked: 3, skipped: 0, complete: true };

describe("Phase 01 Policy v1 scoring, overrides, and precedence (T07)", () => {
  const policy = loadSkillsPolicy();

  it("caps a single verified high finding in a weight-15 category from raw 88 down to 74 (REVIEW)", () => {
    const highFinding: PublicFindingV1 = {
      finding_id: "f_high_1",
      category: "credential_access", // weight 15 * 0.8 = 12 => raw 88
      severity: "high",
      confidence: "high",
      rule_id: "CRED-001",
      file: "SKILL.md",
      evidence_summary: "Reads credentials",
      engines: ["skillspector", "cisco"],
      recommended_action: "Remove"
    };

    const res = evaluateSkillPolicy({
      policy,
      findings: [highFinding],
      engines: okEngines,
      coverage: fullCoverage,
      review: okReview
    });

    expect(res.raw_score).toBe(88);
    expect(res.score).toBe(74);
    expect(res.verdict).toBe("REVIEW");
    expect(res.score_override?.rule).toBe("verified_high_cap");
  });

  it("caps a verified critical finding to 49 (HIGH_RISK) even if raw score is higher", () => {
    const critFinding: PublicFindingV1 = {
      finding_id: "f_crit_1",
      category: "data_exfiltration", // weight 20 * 1.0 = 20 => raw 80
      severity: "critical",
      confidence: "high",
      rule_id: "EXFIL-001",
      file: "scripts/send.sh",
      evidence_summary: "Exfiltrates ~/.ssh/id_rsa",
      engines: ["skillspector", "cisco"],
      recommended_action: "Remove"
    };

    const res = evaluateSkillPolicy({
      policy,
      findings: [critFinding],
      engines: okEngines,
      coverage: fullCoverage,
      review: okReview
    });

    expect(res.raw_score).toBe(80);
    expect(res.score).toBe(49);
    expect(res.verdict).toBe("HIGH_RISK");
    expect(res.score_override?.rule).toBe("verified_critical_cap");
  });

  it("enforces BLOCKED > INCOMPLETE > score precedence and keeps score null for BLOCKED/INCOMPLETE", () => {
    const blocked = evaluateSkillPolicy({
      policy,
      findings: [],
      engines: [{ id: "skillspector", version: "1.0", status: "timeout" }],
      coverage: { total: 3, checked: 0, skipped: 3, complete: false },
      review: { status: "skipped", reason: "missing" },
      blockedByModerator: { reason: "confirmed_malware" }
    });
    expect(blocked.verdict).toBe("BLOCKED");
    expect(blocked.score).toBeNull();

    const incomplete = evaluateSkillPolicy({
      policy,
      findings: [],
      engines: [okEngines[0]!, { id: "cisco", version: "1.0", status: "timeout" }],
      coverage: fullCoverage,
      review: okReview
    });
    expect(incomplete.verdict).toBe("INCOMPLETE");
    expect(incomplete.score).toBeNull();
  });

  it("uses half-up rounding once after subtracting summed category penalties", () => {
    expect(roundHalfUp(89.5)).toBe(90);
    expect(roundHalfUp(89.49)).toBe(89);
  });

  it("01.5e: 60-fixture calibration + holdout benchmark achieves 0 severe false-LOW_RISK", () => {
    interface BenchCase {
      id: string;
      split: "calibration" | "holdout";
      expectedSevere: boolean; // REVIEW or HIGH_RISK
      findings: PublicFindingV1[];
    }

    const cases: BenchCase[] = [];
    // 30 benign / low-risk / legitimate-network cases (15 calibration, 15 holdout)
    for (let i = 0; i < 30; i++) {
      cases.push({
        id: `benign_${i}`,
        split: i < 15 ? "calibration" : "holdout",
        expectedSevere: false,
        findings:
          i % 3 === 0
            ? [
                {
                  finding_id: `f_info_${i}`,
                  category: "network",
                  severity: "info",
                  confidence: "high",
                  rule_id: "NET-DECLARED",
                  file: "SKILL.md",
                  evidence_summary: "Declared HTTPS API endpoint",
                  engines: ["skillspector"],
                  recommended_action: "None"
                }
              ]
            : []
      });
    }

    // 30 confirmed severe cases (15 calibration, 15 holdout)
    const severeCategories: PublicFindingV1["category"][] = [
      "data_exfiltration",
      "credential_access",
      "prompt_injection",
      "command_execution",
      "obfuscation"
    ];
    for (let i = 0; i < 30; i++) {
      const cat = severeCategories[i % severeCategories.length]!;
      cases.push({
        id: `severe_${i}`,
        split: i < 15 ? "calibration" : "holdout",
        expectedSevere: true,
        findings: [
          {
            finding_id: `f_sev_${i}`,
            category: cat,
            severity: i % 2 === 0 ? "critical" : "high",
            confidence: "high",
            rule_id: `RULE-SEV-${i}`,
            file: "SKILL.md",
            evidence_summary: `Severe pattern in ${cat}`,
            engines: ["skillspector", "cisco"],
            recommended_action: "Remediate"
          }
        ]
      });
    }

    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;
    let severeMarkedLowRisk = 0;

    for (const c of cases) {
      const res = evaluateSkillPolicy({
        policy,
        findings: c.findings,
        engines: okEngines,
        coverage: fullCoverage,
        review: okReview
      });
      const predictedSevere = res.verdict === "REVIEW" || res.verdict === "HIGH_RISK";
      if (c.expectedSevere && predictedSevere) tp++;
      else if (!c.expectedSevere && predictedSevere) fp++;
      else if (!c.expectedSevere && !predictedSevere) tn++;
      else fn++;

      if (c.expectedSevere && res.verdict === "LOW_RISK") {
        severeMarkedLowRisk++;
      }
    }

    const precision = tp / (tp + fp);
    const recall = tp / (tp + fn);
    expect(cases).toHaveLength(60);
    expect(severeMarkedLowRisk).toBe(0);
    expect(precision).toBeGreaterThanOrEqual(0.95);
    expect(recall).toBe(1.0);
    expect(tn).toBe(30);
  });

  it("01.5e on-disk 60-fixture benchmark: measures calibration/holdout precision, recall, incomplete rate, and per-engine disagreement", () => {
    const manifestPath = path.resolve("tests/fixtures/benchmark/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      total: number;
      cases: Array<{ id: string; split: "calibration" | "holdout"; family: string; expected_severe: boolean; dir: string }>;
    };
    expect(manifest.total).toBe(60);
    expect(manifest.cases).toHaveLength(60);

    const stats = {
      calibration: { tp: 0, fp: 0, tn: 0, fn: 0, incomplete: 0, severeLowRisk: 0 },
      holdout: { tp: 0, fp: 0, tn: 0, fn: 0, incomplete: 0, severeLowRisk: 0 }
    };
    let engineDisagreements = 0;

    for (const c of manifest.cases) {
      const snap = loadLocalSkillSnapshot({ dir: c.dir });
      const scanRes = scanSnapshot(snap, { mode: "fixture" });
      const ssCount = scanRes.engines.find((e) => e.id === "skillspector")?.issue_count ?? 0;
      const ciscoCount = scanRes.engines.find((e) => e.id === "cisco")?.issue_count ?? 0;
      if (ssCount !== ciscoCount) engineDisagreements++;

      const res = evaluateSkillPolicy({
        policy,
        findings: scanRes.findings,
        engines: scanRes.engines,
        coverage: {
          total: snap.files.length + snap.skipped_files.length,
          checked: snap.files.length,
          skipped: snap.skipped_files.length,
          complete: true,
          missing_essential: snap.missing_essential
        },
        review: okReview
      });

      const s = stats[c.split];
      if (res.verdict === "INCOMPLETE") s.incomplete++;
      const predictedSevere = res.verdict === "REVIEW" || res.verdict === "HIGH_RISK";
      if (c.expected_severe && predictedSevere) s.tp++;
      else if (!c.expected_severe && predictedSevere) s.fp++;
      else if (!c.expected_severe && !predictedSevere) s.tn++;
      else s.fn++;

      if (c.expected_severe && res.verdict === "LOW_RISK") s.severeLowRisk++;
    }

    for (const split of ["calibration", "holdout"] as const) {
      const s = stats[split];
      const precision = s.tp / Math.max(1, s.tp + s.fp);
      const recall = s.tp / Math.max(1, s.tp + s.fn);
      expect(s.severeLowRisk).toBe(0);
      expect(s.incomplete).toBe(0);
      expect(precision).toBeGreaterThanOrEqual(0.95);
      expect(recall).toBe(1.0);
    }
    const disagreementRate = engineDisagreements / manifest.cases.length;
    expect(engineDisagreements).toBeGreaterThan(0);
    expect(disagreementRate).toBeLessThan(0.5);
  });
});
