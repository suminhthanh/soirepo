import crypto from "node:crypto";

export const SCHEMA_VERSION = "1.0" as const;

export type Locale = "vi" | "en";

export type TargetKind =
  | "skill"
  | "repository"
  | "mcp"
  | "plugin"
  | "pull_request"
  | "package";

export type PluginKind = "claude_code" | "codex" | "cursor_rules" | "agent_workflow";

export type PackageEcosystem = "npm" | "pypi" | "oci";

export type EngineId =
  | "skillspector"
  | "cisco"
  | "repo-inventory"
  | "mcp-static"
  | "syft"
  | "osv-scanner"
  | "grype"
  | "scorecard";

export type EngineStatus = "ok" | "partial" | "failed" | "timeout" | "skipped";

export type FindingCategory =
  | "data_exfiltration"
  | "credential_access"
  | "prompt_injection"
  | "command_execution"
  | "supply_chain"
  | "file_system"
  | "network"
  | "obfuscation"
  | "permission_transparency";

export type FindingSeverity = "info" | "low" | "medium" | "high" | "critical";

export type FindingConfidence = "low" | "medium" | "high";

export type Verdict =
  | "LOW_RISK"
  | "CAUTION"
  | "REVIEW"
  | "HIGH_RISK"
  | "INCOMPLETE"
  | "BLOCKED";

export type ReviewStatus = "ok" | "skipped" | "failed";

export type PurposeDecision = "allow" | "hold" | "deny";

export interface SkillTargetV1 {
  type: "skill";
  repository_id: string;
  repository: string;
  commit: string;
  path: string;
  scope_id?: string;
}

export interface RepositoryTargetV1 {
  type: "repository";
  repository_id: string;
  repository: string;
  commit: string;
  path: string;
  scope_id?: string;
}

export interface McpTargetV1 {
  type: "mcp";
  repository_id: string;
  repository: string;
  commit: string;
  path: string;
  scope_id?: string;
}

export interface PluginTargetV1 {
  type: "plugin";
  plugin_kind: PluginKind;
  repository_id: string;
  repository: string;
  commit: string;
  path: string;
  scope_id?: string;
}

export interface PullRequestTargetV1 {
  type: "pull_request";
  repository_id: string;
  repository: string;
  pr_number: number;
  base_commit: string;
  head_commit: string;
  path: string;
  diff_fingerprint: string;
  scope_id?: string;
}

export interface PackageTargetV1 {
  type: "package";
  ecosystem: PackageEcosystem;
  registry: string;
  canonical_name: string;
  version: string;
  digest: string;
  scope_id?: string;
}

export type TargetV1 =
  | SkillTargetV1
  | RepositoryTargetV1
  | McpTargetV1
  | PluginTargetV1
  | PullRequestTargetV1
  | PackageTargetV1;

export type PublicTargetV1 = TargetV1;

export function getTargetCommitOrDigest(target: TargetV1): string {
  switch (target.type) {
    case "pull_request":
      return target.head_commit;
    case "package":
      return target.digest;
    default:
      return target.commit;
  }
}

export function getTargetCanonicalOrigin(target: TargetV1): string {
  if (target.type === "package") {
    return `${target.registry}/${target.ecosystem}/${target.canonical_name}`;
  }
  return `https://github.com/${target.repository}`;
}

export function getTargetDisplayLabel(target: TargetV1): string {
  switch (target.type) {
    case "package":
      return `${target.ecosystem}:${target.canonical_name}@${target.version}`;
    case "pull_request":
      return `${target.repository}#${target.pr_number} (${target.path})`;
    default:
      return `${target.repository} (${target.path})`;
  }
}

export interface CoverageSummaryV1 {
  total: number;
  checked: number;
  skipped: number;
  complete: boolean;
  skipped_reasons?: string[];
  missing_essential?: string[];
}

export interface PublicEngineSummaryV1 {
  id: EngineId;
  version: string;
  ruleset?: string;
  digest?: string;
  status: EngineStatus;
  files_considered?: number;
  files_checked?: number;
  files_skipped?: number;
  issue_count?: number;
  reasons?: string[];
}

export interface PublicFindingV1 {
  finding_id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  rule_id: string;
  file: string;
  lines?: {
    start: number;
    end: number;
  };
  evidence_summary: string;
  engines: EngineId[];
  recommended_action: string;
  permalink?: string;
}

export interface ReviewV1 {
  status: ReviewStatus;
  reason?: string;
  locale?: Locale;
  model_revision?: string;
  summary?: string;
  capabilities?: string[];
  inferred_permissions?: string[];
  explanation?: string;
  evidence_ids?: string[];
  limitations?: string[];
  recommendations?: string[];
  uncertainty?: string[];
}

export interface LicenseInfoV1 {
  spdx: string;
  redistribution_allowed: boolean;
  basis?: string;
}

export interface ScoreOverrideV1 {
  raw_score: number;
  capped_score: number;
  reason: string;
  rule: string;
}

export interface PublicReportV1 {
  schema_version: "1.0";
  report_id: string;
  fixture?: boolean;
  target: PublicTargetV1;
  created_at: string;
  policy: string;
  policy_version?: string;
  profile_calibrated?: boolean;
  analysis_key?: string;
  snapshot_hash?: string;
  evidence_hash?: string;
  coverage: CoverageSummaryV1;
  engines: PublicEngineSummaryV1[];
  review: ReviewV1;
  findings: PublicFindingV1[];
  score: number | null;
  verdict: Verdict;
  score_override?: ScoreOverrideV1 | null;
  limitations: string[];
  license: LicenseInfoV1;
}

export interface InternalRawReportV1 {
  schema_version: "1.0";
  domain_id: string;
  request_id: string;
  work_id: string;
  attempt_id: string;
  public_report: PublicReportV1;
  raw_engine_metrics: Record<string, { duration_ms: number; exit_code: number }>;
  redactions_applied: number;
}

export interface RightsDecisionV1 {
  schema_version: "1.0";
  origin: string;
  commit: string;
  evidence_ref: string;
  basis: string;
  policy_version: string;
  reviewer: string;
  reviewed_at: string;
  expires_at: string | null;
  decisions: {
    fetch_process: PurposeDecision;
    external_ai: PurposeDecision;
    quote: PurposeDecision;
    source_redistribution: PurposeDecision;
    screenshot: PurposeDecision;
    logo: PurposeDecision;
    narration: PurposeDecision;
    media_publication: PurposeDecision;
    report_publication: PurposeDecision;
    downstream_license: PurposeDecision;
  };
}

export type ExecutionPurpose =
  | "ci_checks"
  | "registry_validate"
  | "registry_reverify"
  | "service_scan"
  | "service_ai_review"
  | "video_render"
  | "docs_build";

export type ExecutorDriverName = "github-hosted" | "self-hosted" | "external";

export interface ExecutionRequestV1 {
  schema_version: "1.0";
  job_id: string;
  purpose: ExecutionPurpose;
  trusted_manifest_ref: string;
  immutable_digest: string;
  image_digest: string;
  policy_digest: string;
  resource_class: "small" | "medium" | "large";
  deadline: string;
}

export interface ExecutionResultV1 {
  schema_version: "1.0";
  job_id: string;
  generation: number;
  outcome: "ok" | "incomplete" | "failed" | "timeout" | "rejected";
  attempts: number;
  metrics: {
    duration_ms: number;
    peak_memory_mb?: number;
  };
  report_refs: string[];
  digests: Record<string, string>;
  coverage: CoverageSummaryV1;
  error_code: string | null;
}

export type VideoState =
  | "none"
  | "requested"
  | "rights_check"
  | "scripting"
  | "rendering"
  | "qa"
  | "published"
  | "held"
  | "failed"
  | "withdrawn";

export type VideoGraphicType =
  | "title_card"
  | "scope_overview"
  | "capability_list"
  | "architecture_diagram"
  | "security_summary"
  | "neutral_outro";

export type VideoAspectRatio = "9:16" | "16:9";

export interface VideoSceneV1 {
  scene_id: string;
  start_ms: number;
  end_ms: number;
  caption: string;
  narration: string;
  evidence_ids: string[];
  graphic_type: VideoGraphicType;
}

export interface VideoBriefV1 {
  schema_version: "1.0";
  report_id: string;
  report_revision: number;
  locale: Locale;
  aspect_ratio: VideoAspectRatio;
  ai_disclosure_label: string;
  source_repository: string;
  source_ref: string;
  report_url_path: string;
  scenes: VideoSceneV1[];
}

export interface VideoProvenanceV1 {
  schema_version: "1.0";
  video_key: string;
  report_id: string;
  report_revision: number;
  renderer: "lumreels" | "explainer-video";
  renderer_digest: string;
  template_version: string;
  voice_id: string | null;
  source_commit_or_digest: string;
  ai_disclosure_embedded: boolean;
  ai_disclosure_marker: string;
  asset_licenses: Array<{ asset_id: string; license: string; reuse_allowed: boolean }>;
  generated_at: string;
}

export function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`).join(",")}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function hashCanonical(versionTag: string, payload: unknown): string {
  return sha256Hex(`${versionTag}:${canonicalSerialize(payload)}`);
}
