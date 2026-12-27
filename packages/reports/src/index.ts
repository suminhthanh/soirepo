import {
  getTargetCommitOrDigest,
  getTargetDisplayLabel,
  sha256Hex,
  validatePublicReport,
  type Locale,
  type PublicEngineSummaryV1,
  type PublicFindingV1,
  type PublicReportV1,
  type ReviewV1
} from "@soirepo/contracts";
import { evaluateSkillPolicy, type SkillsPolicyConfig } from "@soirepo/policy";
import { computeAnalysisKey, type SkillSnapshot } from "@soirepo/source";

export function escapeMarkdownAndHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function assemblePublicReport(params: {
  snapshot: SkillSnapshot;
  policy: SkillsPolicyConfig;
  engines: PublicEngineSummaryV1[];
  findings: PublicFindingV1[];
  review: ReviewV1;
  evidence_hash: string;
  fixture?: boolean;
  created_at?: string;
  blockedByModerator?: { reason: string };
  hasSignificantContradiction?: boolean;
  redistribution_allowed?: boolean;
}): PublicReportV1 {
  const engineVersions: Record<string, string> = {};
  for (const e of params.engines) {
    engineVersions[e.id] = params.fixture || !e.digest
      ? `${e.version}:${e.ruleset ?? "default"}`
      : `${e.version}:${e.ruleset ?? "default"}:${e.digest}`;
  }

  const analysis_key = computeAnalysisKey({
    domain_id: params.snapshot.domain_id,
    target_key: params.snapshot.target_key,
    snapshot_hash: params.snapshot.snapshot_hash,
    license_spdx: params.snapshot.license_spdx,
    profile: "skill",
    policy_id: params.policy.id,
    policy_version: params.policy.version,
    engine_versions: engineVersions,
    reviewer_model_revision: params.review.model_revision ?? "none",
    prompt_version: "prompt-v1",
    schema_version: "1.0"
  });

  const policyEval = evaluateSkillPolicy({
    policy: params.policy,
    findings: params.findings,
    engines: params.engines,
    coverage: {
      total: params.snapshot.files.length + params.snapshot.skipped_files.length,
      checked: params.snapshot.files.length,
      skipped: params.snapshot.skipped_files.length,
      complete: false,
      ...(params.snapshot.skipped_files.length > 0
        ? { skipped_reasons: params.snapshot.skipped_files.map((s) => `${s.path}: ${s.reason}`) }
        : {}),
      ...(params.snapshot.missing_essential.length > 0
        ? { missing_essential: params.snapshot.missing_essential }
        : {})
    },
    review: params.review,
    blockedByModerator: params.blockedByModerator,
    hasSignificantContradiction: params.hasSignificantContradiction
  });

  const reportPrefix = params.fixture ? "r_fixture_" : "r_";
  const report_id = `${reportPrefix}${sha256Hex(`${analysis_key}:${params.evidence_hash}`).slice(0, 16)}`;

  const report: PublicReportV1 = {
    schema_version: "1.0",
    report_id,
    ...(params.fixture ? { fixture: true } : {}),
    target: {
      type: "skill",
      repository_id: params.snapshot.repository_id,
      repository: params.snapshot.repository,
      commit: params.snapshot.commit,
      path: params.snapshot.path,
      scope_id: params.snapshot.scope_id
    },
    created_at: params.created_at ?? new Date().toISOString(),
    policy: params.policy.id,
    policy_version: params.policy.version,
    analysis_key,
    snapshot_hash: params.snapshot.snapshot_hash,
    evidence_hash: params.evidence_hash,
    coverage: policyEval.coverage,
    engines: params.engines,
    review: params.review,
    findings: params.findings,
    score: policyEval.score,
    verdict: policyEval.verdict,
    ...(policyEval.score_override ? { score_override: policyEval.score_override } : {}),
    limitations: policyEval.limitations,
    license: {
      spdx: params.snapshot.license_spdx,
      redistribution_allowed: params.redistribution_allowed ?? false
    }
  };

  const check = validatePublicReport(report);
  if (!check.valid) {
    throw new Error(`INVALID_ASSEMBLED_REPORT: ${check.errors.join("; ")}`);
  }

  return report;
}

export function renderReportMarkdown(report: PublicReportV1, locale: Locale = "vi"): string {
  const isVi = locale === "vi";
  const lines: string[] = [];
  const targetLabel = escapeMarkdownAndHtml(getTargetDisplayLabel(report.target));
  const targetRef = getTargetCommitOrDigest(report.target);

  const titleBrand =
    report.target.type === "skill"
      ? isVi
        ? "Báo cáo SoiSkill"
        : "SoiSkill Report"
      : isVi
        ? `Báo cáo SoiRepo (${report.target.type})`
        : `SoiRepo Report (${report.target.type})`;
  lines.push(`# ${titleBrand} · ${targetLabel}`);
  lines.push("");

  if (report.fixture) {
    lines.push(
      isVi
        ? "> **Lưu ý (Fixture)**: Đây là báo cáo chạy trên dữ liệu mẫu cục bộ (`fixture`), không được đưa vào registry công khai."
        : "> **Note (Fixture)**: This report was generated from local fixture data and is rejected by the public publisher."
    );
    lines.push("");
  }

  lines.push(isVi ? "## Tổng quan" : "## Overview");
  lines.push(`- **Report ID**: \`${report.report_id}\``);
  lines.push(`- **Ref / Digest**: \`${targetRef}\``);
  lines.push(`- **Policy**: \`${report.policy}\``);
  lines.push(`- **Verdict**: **${report.verdict}**`);
  lines.push(`- **Score**: ${report.score === null ? "N/A (null)" : `${report.score}/100`}`);
  if (report.score_override) {
    lines.push(
      `- **Score Override**: ${report.score_override.raw_score} → ${report.score_override.capped_score} (${escapeMarkdownAndHtml(report.score_override.reason)})`
    );
  }
  lines.push(
    `- **${isVi ? "Độ phủ" : "Coverage"}**: ${report.coverage.checked}/${report.coverage.total} (${isVi ? "bỏ qua" : "skipped"}: ${report.coverage.skipped}, complete: ${report.coverage.complete})`
  );
  lines.push(
    `- **License**: \`${escapeMarkdownAndHtml(report.license.spdx)}\` (redistribution_allowed: ${report.license.redistribution_allowed})`
  );
  lines.push("");

  lines.push(isVi ? "## Trạng thái scanner" : "## Scanner Status");
  for (const eng of report.engines) {
    lines.push(`- \`${eng.id}\` (${escapeMarkdownAndHtml(eng.version)}): **${eng.status}**${eng.issue_count !== undefined ? ` — ${eng.issue_count} findings` : ""}`);
  }
  lines.push("");

  lines.push(isVi ? "## Đánh giá AI từ bằng chứng" : "## Evidence-Based AI Review");
  if (report.review.status === "ok" && report.review.summary) {
    lines.push(escapeMarkdownAndHtml(report.review.summary));
    if (report.review.inferred_permissions && report.review.inferred_permissions.length > 0) {
      lines.push(
        `- **${isVi ? "Quyền suy ra" : "Inferred Permissions"}**: ${report.review.inferred_permissions.map(escapeMarkdownAndHtml).join(", ")}`
      );
    }
  } else {
    lines.push(
      isVi
        ? `Chưa hoàn tất đánh giá AI (${report.review.status}${report.review.reason ? `: ${escapeMarkdownAndHtml(report.review.reason)}` : ""}).`
        : `AI review not completed (${report.review.status}${report.review.reason ? `: ${escapeMarkdownAndHtml(report.review.reason)}` : ""}).`
    );
  }
  lines.push("");

  lines.push(isVi ? "## Phát hiện (Findings)" : "## Findings");
  if (report.findings.length === 0) {
    lines.push(isVi ? "Không ghi nhận phát hiện tĩnh." : "No static findings recorded.");
  } else {
    for (const f of report.findings) {
      const loc = f.lines ? `${f.file}:${f.lines.start}-${f.lines.end}` : f.file;
      lines.push(
        `- **[${f.severity.toUpperCase()}]** \`${f.rule_id}\` (${f.category}, ${escapeMarkdownAndHtml(loc)}, engines: ${f.engines.join(", ")}): ${escapeMarkdownAndHtml(f.evidence_summary)}`
      );
    }
  }
  lines.push("");

  if (report.limitations.length > 0) {
    lines.push(isVi ? "## Giới hạn và lưu ý" : "## Limitations");
    for (const lim of report.limitations) {
      lines.push(`- ${escapeMarkdownAndHtml(lim)}`);
    }
    lines.push("");
  }

  lines.push(
    isVi
      ? "_Chỉ số điểm dùng để sàng lọc tĩnh tại đúng commit đã kiểm tra, không phải chứng nhận an toàn tuyệt đối._"
      : "_Scores are static screening indicators at the pinned commit, not a safety certification or guarantee._"
  );

  return lines.join("\n");
}
