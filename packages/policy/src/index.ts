import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type {
  CoverageSummaryV1,
  EngineId,
  FindingCategory,
  FindingSeverity,
  PublicEngineSummaryV1,
  PublicFindingV1,
  ReviewV1,
  ScoreOverrideV1,
  Verdict
} from "@soirepo/contracts";

export interface SkillsPolicyConfig {
  version: string;
  id: string;
  kind: "skill";
  description: string;
  category_weights: Record<FindingCategory, number>;
  severity_multipliers: Record<FindingSeverity, number>;
  verdict_bands: Array<{ verdict: Exclude<Verdict, "INCOMPLETE" | "BLOCKED">; min_score: number; max_score: number }>;
  overrides: {
    verified_high_min_verdict: Verdict;
    verified_high_score_cap: number;
    verified_critical_min_verdict: Verdict;
    verified_critical_score_cap: number;
    contradiction_or_low_conf_severe_min_verdict: Verdict;
    contradiction_or_low_conf_severe_score_cap: number;
  };
  required_engines: EngineId[];
  completeness: {
    require_all_engines_ok: boolean;
    require_zero_skipped_files: boolean;
    require_ai_review_valid: boolean;
    require_zero_missing_essential_artifacts: boolean;
  };
}

export function loadSkillsPolicy(policyPath?: string): SkillsPolicyConfig {
  const resolved = policyPath ?? path.resolve(process.cwd(), "policies/skills-v1.yaml");
  const raw = fs.readFileSync(resolved, "utf8");
  return YAML.parse(raw) as SkillsPolicyConfig;
}

export function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

export interface PolicyEvaluationInput {
  policy: SkillsPolicyConfig;
  findings: PublicFindingV1[];
  engines: PublicEngineSummaryV1[];
  coverage: CoverageSummaryV1;
  review: ReviewV1;
  blockedByModerator?: { reason: string };
  hasSignificantContradiction?: boolean;
}

export interface PolicyEvaluationResult {
  score: number | null;
  verdict: Verdict;
  raw_score: number | null;
  score_override: ScoreOverrideV1 | null;
  coverage: CoverageSummaryV1;
  limitations: string[];
  category_penalties: Record<FindingCategory, number>;
}

const VERDICT_RANK: Record<Exclude<Verdict, "INCOMPLETE" | "BLOCKED">, number> = {
  LOW_RISK: 0,
  CAUTION: 1,
  REVIEW: 2,
  HIGH_RISK: 3
};

function bandForScore(policy: SkillsPolicyConfig, score: number): Exclude<Verdict, "INCOMPLETE" | "BLOCKED"> {
  for (const band of policy.verdict_bands) {
    if (score >= band.min_score && score <= band.max_score) {
      return band.verdict;
    }
  }
  return "HIGH_RISK";
}

function moreSevereVerdict(
  a: Exclude<Verdict, "INCOMPLETE" | "BLOCKED">,
  b: Exclude<Verdict, "INCOMPLETE" | "BLOCKED">
): Exclude<Verdict, "INCOMPLETE" | "BLOCKED"> {
  return VERDICT_RANK[a] >= VERDICT_RANK[b] ? a : b;
}

export function evaluateSkillPolicy(input: PolicyEvaluationInput): PolicyEvaluationResult {
  const { policy, findings, engines, review } = input;
  const limitations: string[] = [];

  // Check completeness requirements (01.5d)
  const engineMap = new Map(engines.map((e) => [e.id, e]));
  let allRequiredEnginesOk = true;
  for (const reqId of policy.required_engines) {
    const eng = engineMap.get(reqId);
    if (!eng) {
      allRequiredEnginesOk = false;
      limitations.push(`Thiếu kết quả từ engine bắt buộc: ${reqId}.`);
    } else if (eng.status !== "ok") {
      allRequiredEnginesOk = false;
      limitations.push(`Engine ${reqId} chưa hoàn tất (trạng thái: ${eng.status}).`);
    }
  }

  const hasSkippedFiles = input.coverage.skipped > 0;
  if (hasSkippedFiles) {
    limitations.push(`Có ${input.coverage.skipped} tệp bị bỏ qua trong phạm vi phân tích.`);
  }

  const clipLimitation = (text: string, max = 480): string =>
    text.length <= max ? text : `${text.slice(0, max - 3)}...`;

  const missingEssential = input.coverage.missing_essential ?? [];
  if (missingEssential.length > 0) {
    limitations.push(clipLimitation(`Thiếu tệp/script thiết yếu được tham chiếu: ${missingEssential.join(", ")}.`));
  }

  const aiValid = review.status === "ok";
  if (!aiValid) {
    limitations.push(
      clipLimitation(`Bước đánh giá AI chưa hợp lệ (${review.status}${review.reason ? `: ${review.reason}` : ""}).`)
    );
  }

  const isComplete =
    (!policy.completeness.require_all_engines_ok || allRequiredEnginesOk) &&
    (!policy.completeness.require_zero_skipped_files || !hasSkippedFiles) &&
    (!policy.completeness.require_ai_review_valid || aiValid) &&
    (!policy.completeness.require_zero_missing_essential_artifacts || missingEssential.length === 0) &&
    input.coverage.total > 0;

  const normalizedCoverage: CoverageSummaryV1 = {
    ...input.coverage,
    complete: isComplete
  };

  // Compute category penalties (01.5a)
  const categorySums: Record<FindingCategory, number> = {
    data_exfiltration: 0,
    credential_access: 0,
    prompt_injection: 0,
    command_execution: 0,
    supply_chain: 0,
    file_system: 0,
    network: 0,
    obfuscation: 0,
    permission_transparency: 0
  };

  for (const finding of findings) {
    const mult = policy.severity_multipliers[finding.severity] ?? 0;
    categorySums[finding.category] += mult;
  }

  const category_penalties = {} as Record<FindingCategory, number>;
  let totalPenalty = 0;
  for (const [cat, weight] of Object.entries(policy.category_weights) as Array<[FindingCategory, number]>) {
    const penalty = weight * Math.min(1, categorySums[cat]);
    category_penalties[cat] = penalty;
    totalPenalty += penalty;
  }

  // Precedence 1: BLOCKED (moderator-confirmed severe rule)
  if (input.blockedByModerator) {
    limitations.unshift(`Bị chặn bởi kiểm duyệt viên: ${input.blockedByModerator.reason}`);
    return {
      score: null,
      verdict: "BLOCKED",
      raw_score: null,
      score_override: null,
      coverage: normalizedCoverage,
      limitations,
      category_penalties
    };
  }

  // Precedence 2: INCOMPLETE (missing required step)
  if (!isComplete) {
    return {
      score: null,
      verdict: "INCOMPLETE",
      raw_score: null,
      score_override: null,
      coverage: normalizedCoverage,
      limitations,
      category_penalties
    };
  }

  // Precedence 3: Score + overrides (01.5a–01.5b)
  const rawScore = Math.max(0, Math.min(100, roundHalfUp(100 - totalPenalty)));
  let finalScore = rawScore;
  let finalVerdict = bandForScore(policy, rawScore);
  let activeOverride: ScoreOverrideV1 | null = null;

  const hasVerifiedCritical = findings.some(
    (f) => f.severity === "critical" && f.confidence !== "low"
  );
  const hasVerifiedHigh = findings.some(
    (f) => f.severity === "high" && f.confidence !== "low"
  );
  const hasLowConfSevere = findings.some(
    (f) => (f.severity === "high" || f.severity === "critical") && f.confidence === "low"
  );

  const candidates: Array<{ cap: number; minVerdict: Exclude<Verdict, "INCOMPLETE" | "BLOCKED">; rule: string; reason: string }> = [];

  if (hasVerifiedCritical) {
    candidates.push({
      cap: policy.overrides.verified_critical_score_cap,
      minVerdict: policy.overrides.verified_critical_min_verdict as Exclude<Verdict, "INCOMPLETE" | "BLOCKED">,
      rule: "verified_critical_cap",
      reason: "Có phát hiện mức critical đáng tin cậy chưa được phân xử; nâng mức tối thiểu lên HIGH_RISK và giới hạn điểm tối đa 49."
    });
  }
  if (hasVerifiedHigh) {
    candidates.push({
      cap: policy.overrides.verified_high_score_cap,
      minVerdict: policy.overrides.verified_high_min_verdict as Exclude<Verdict, "INCOMPLETE" | "BLOCKED">,
      rule: "verified_high_cap",
      reason: "Có phát hiện mức high có bằng chứng; nâng mức tối thiểu lên REVIEW và giới hạn điểm tối đa 74."
    });
  }
  if (input.hasSignificantContradiction || hasLowConfSevere) {
    candidates.push({
      cap: policy.overrides.contradiction_or_low_conf_severe_score_cap,
      minVerdict: policy.overrides.contradiction_or_low_conf_severe_min_verdict as Exclude<Verdict, "INCOMPLETE" | "BLOCKED">,
      rule: "contradiction_or_low_conf_severe_cap",
      reason: "Có mâu thuẫn đáng kể hoặc nghi vấn nghiêm trọng độ tin cậy thấp; nâng mức tối thiểu lên REVIEW và giới hạn điểm tối đa 74."
    });
  }

  if (candidates.length > 0) {
    // Apply the lowest cap among matching override conditions
    candidates.sort((a, b) => a.cap - b.cap);
    const strictest = candidates[0]!;
    if (finalScore > strictest.cap || VERDICT_RANK[finalVerdict] < VERDICT_RANK[strictest.minVerdict]) {
      finalScore = Math.min(finalScore, strictest.cap);
      finalVerdict = moreSevereVerdict(finalVerdict, strictest.minVerdict);
      activeOverride = {
        raw_score: rawScore,
        capped_score: finalScore,
        rule: strictest.rule,
        reason: strictest.reason
      };
    }
  }

  return {
    score: finalScore,
    verdict: finalVerdict,
    raw_score: rawScore,
    score_override: activeOverride,
    coverage: normalizedCoverage,
    limitations,
    category_penalties
  };
}
