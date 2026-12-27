import type { PublicReportV1 } from "./types.js";

type RecordValue = Record<string, unknown>;
const TARGET_KINDS = new Set(["skill", "repository", "mcp", "plugin", "pull_request", "package"]);
const ENGINE_IDS = new Set(["skillspector", "cisco", "repo-inventory", "mcp-static", "syft", "osv-scanner", "grype", "scorecard"]);
const ENGINE_STATUSES = new Set(["ok", "partial", "failed", "timeout", "skipped"]);
const VERDICTS = new Set(["LOW_RISK", "CAUTION", "REVIEW", "HIGH_RISK", "INCOMPLETE", "BLOCKED"]);
const REVIEW_STATUSES = new Set(["ok", "skipped", "failed"]);
const SEVERITIES = new Set(["info", "low", "medium", "high", "critical"]);
const CONFIDENCES = new Set(["low", "medium", "high"]);
const FINDING_CATEGORIES = new Set(["data_exfiltration", "credential_access", "prompt_injection", "command_execution", "supply_chain", "file_system", "network", "obfuscation", "permission_transparency"]);
const TOP_LEVEL_KEYS = new Set(["schema_version", "report_id", "fixture", "target", "created_at", "policy", "policy_version", "profile_calibrated", "analysis_key", "snapshot_hash", "evidence_hash", "coverage", "engines", "review", "findings", "score", "verdict", "score_override", "limitations", "license"]);

const isObject = (value: unknown): value is RecordValue => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown, max = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isHex = (value: unknown, min: number, max = min): value is string => typeof value === "string" && new RegExp(`^[a-f0-9]{${min},${max}}$`).test(value);
const isSafePath = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !value.startsWith("/") && !value.includes("\\") && !/[\u0000-\u001f\u007f?#]/.test(value) && !/(^|\/)\.\.(\/|$)/.test(value);
const isBoundedInt = (value: unknown, max = 100_000): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= max;
const add = (errors: string[], condition: boolean, message: string): void => { if (!condition) errors.push(message); };

function validateTarget(value: unknown, errors: string[]): void {
  if (!isObject(value)) { errors.push("invalid target"); return; }
  const type = value.type;
  add(errors, typeof type === "string" && TARGET_KINDS.has(type), "invalid target.type");
  if (type === "package") {
    add(errors, value.ecosystem === "npm" || value.ecosystem === "pypi" || value.ecosystem === "oci", "invalid target.ecosystem");
    add(errors, isString(value.registry, 128), "invalid target.registry");
    add(errors, isString(value.canonical_name, 256), "invalid target.canonical_name");
    add(errors, isString(value.version, 128), "invalid target.version");
    add(errors, typeof value.digest === "string" && /^(sha256|sha512):[a-f0-9]{32,128}$/.test(value.digest), "invalid target.digest");
  } else if (typeof type === "string" && TARGET_KINDS.has(type)) {
    add(errors, isString(value.repository_id, 64), "invalid target.repository_id");
    add(errors, typeof value.repository === "string" && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value.repository), "invalid target.repository");
    add(errors, typeof value.commit === "string" && /^[a-f0-9]{40}$/.test(value.commit), "invalid target.commit");
    add(errors, isSafePath(value.path), "invalid target.path");
    add(errors, isHex(value.scope_id, 16, 64), "invalid target.scope_id");
    if (type === "plugin") add(errors, ["claude_code", "codex", "cursor_rules", "agent_workflow"].includes(String(value.plugin_kind)), "invalid target.plugin_kind");
    if (type === "pull_request") {
      add(errors, Number.isSafeInteger(value.pr_number) && Number(value.pr_number) >= 1, "invalid target.pr_number");
      add(errors, typeof value.base_commit === "string" && /^[a-f0-9]{40}$/.test(value.base_commit), "invalid target.base_commit");
      add(errors, typeof value.head_commit === "string" && /^[a-f0-9]{40}$/.test(value.head_commit), "invalid target.head_commit");
      add(errors, isHex(value.diff_fingerprint, 16, 64), "invalid target.diff_fingerprint");
    }
  }
}

/** Code-generation-free checks for the untrusted result boundary in workerd. */
export function validatePublicReportForWorker(input: unknown): { valid: boolean; errors: string[]; report?: PublicReportV1 } {
  const errors: string[] = [];
  if (!isObject(input)) return { valid: false, errors: ["report must be an object"] };
  for (const key of Object.keys(input)) if (!TOP_LEVEL_KEYS.has(key)) errors.push(`unknown property ${key}`);
  for (const key of ["schema_version", "report_id", "target", "created_at", "policy", "coverage", "engines", "review", "findings", "score", "verdict", "limitations", "license"]) if (!(key in input)) errors.push(`missing ${key}`);
  add(errors, input.schema_version === "1.0", "schema_version must be 1.0");
  add(errors, input.fixture !== true, "fixture reports are rejected");
  add(errors, typeof input.report_id === "string" && /^r_[A-Za-z0-9_-]{4,64}$/.test(input.report_id) && !input.report_id.startsWith("r_fixture_"), "invalid report_id");
  add(errors, typeof input.created_at === "string" && input.created_at.length <= 64 && !Number.isNaN(Date.parse(input.created_at)), "invalid created_at");
  add(errors, isString(input.policy, 64), "invalid policy");
  if (input.policy_version !== undefined) add(errors, isString(input.policy_version, 32), "invalid policy_version");
  if (input.profile_calibrated !== undefined) add(errors, typeof input.profile_calibrated === "boolean", "invalid profile_calibrated");
  add(errors, isHex(input.analysis_key, 16, 64), "invalid analysis_key");
  add(errors, isHex(input.snapshot_hash, 16, 64), "invalid snapshot_hash");
  if (input.evidence_hash !== undefined) add(errors, isHex(input.evidence_hash, 16, 64), "invalid evidence_hash");
  validateTarget(input.target, errors);

  const coverage = input.coverage;
  if (!isObject(coverage)) errors.push("invalid coverage");
  else {
    add(errors, isBoundedInt(coverage.total), "invalid coverage.total");
    add(errors, isBoundedInt(coverage.checked), "invalid coverage.checked");
    add(errors, isBoundedInt(coverage.skipped), "invalid coverage.skipped");
    add(errors, typeof coverage.complete === "boolean", "invalid coverage.complete");
    if (isBoundedInt(coverage.total) && isBoundedInt(coverage.checked) && isBoundedInt(coverage.skipped) && coverage.checked + coverage.skipped > coverage.total) errors.push("coverage exceeds total");
    for (const key of ["skipped_reasons", "missing_essential"]) if (coverage[key] !== undefined) add(errors, Array.isArray(coverage[key]) && coverage[key].length <= 50 && coverage[key].every((v) => isString(v, 256)), `invalid coverage.${key}`);
  }

  if (!Array.isArray(input.engines) || input.engines.length < 1 || input.engines.length > 10) errors.push("engines must contain 1-10 entries");
  else for (const engine of input.engines) {
    if (!isObject(engine)) { errors.push("invalid engine"); continue; }
    add(errors, typeof engine.id === "string" && ENGINE_IDS.has(engine.id), "invalid engine.id");
    add(errors, isString(engine.version, 64), "invalid engine.version");
    add(errors, typeof engine.status === "string" && ENGINE_STATUSES.has(engine.status), "invalid engine.status");
    for (const key of ["files_considered", "files_checked", "files_skipped", "issue_count"]) if (engine[key] !== undefined) add(errors, isBoundedInt(engine[key]), `invalid engine.${key}`);
    for (const key of ["ruleset", "digest"]) if (engine[key] !== undefined) add(errors, isString(engine[key], 128), `invalid engine.${key}`);
    if (engine.reasons !== undefined) add(errors, Array.isArray(engine.reasons) && engine.reasons.length <= 20 && engine.reasons.every((v) => isString(v, 256)), "invalid engine.reasons");
  }

  const review = input.review;
  if (!isObject(review)) errors.push("invalid review");
  else {
    add(errors, typeof review.status === "string" && REVIEW_STATUSES.has(review.status), "invalid review.status");
    for (const key of ["reason", "model_revision", "summary"]) if (review[key] !== undefined) add(errors, isString(review[key], key === "summary" ? 2000 : 256), `invalid review.${key}`);
    for (const key of ["capabilities", "inferred_permissions", "limitations", "recommendations", "uncertainty"]) if (review[key] !== undefined) add(errors, Array.isArray(review[key]) && review[key].length <= 30 && review[key].every((v) => isString(v, 512)), `invalid review.${key}`);
    if (review.evidence_ids !== undefined) add(errors, Array.isArray(review.evidence_ids) && review.evidence_ids.length <= 100 && review.evidence_ids.every((v) => isString(v, 128)), "invalid review.evidence_ids");
    if (review.status === "ok") add(errors, Array.isArray(review.evidence_ids) && review.evidence_ids.length > 0, "review.status ok requires evidence_ids");
    if (review.model_revision !== undefined) add(errors, !String(review.model_revision).startsWith("fixture"), "fixture review is rejected");
  }

  if (!Array.isArray(input.findings) || input.findings.length > 500) errors.push("invalid findings");
  else for (const finding of input.findings) {
    if (!isObject(finding)) { errors.push("invalid finding"); continue; }
    for (const key of ["finding_id", "rule_id", "file", "evidence_summary", "recommended_action"]) add(errors, isString(finding[key], key === "evidence_summary" || key === "recommended_action" ? 2000 : 512), `invalid finding.${key}`);
    add(errors, typeof finding.category === "string" && FINDING_CATEGORIES.has(finding.category), "invalid finding.category");
    add(errors, typeof finding.severity === "string" && SEVERITIES.has(finding.severity), "invalid finding.severity");
    add(errors, typeof finding.confidence === "string" && CONFIDENCES.has(finding.confidence), "invalid finding.confidence");
    add(errors, Array.isArray(finding.engines) && finding.engines.length > 0 && finding.engines.every((id) => typeof id === "string" && ENGINE_IDS.has(id)), "invalid finding.engines");
    add(errors, isSafePath(finding.file), "invalid finding.file");
    if (finding.lines !== undefined) add(errors, isObject(finding.lines) && Number.isSafeInteger(finding.lines.start) && Number(finding.lines.start) >= 1 && Number.isSafeInteger(finding.lines.end) && Number(finding.lines.end) >= Number(finding.lines.start), "invalid finding.lines");
  }

  add(errors, input.score === null || (typeof input.score === "number" && Number.isFinite(input.score) && input.score >= 0 && input.score <= 100), "invalid score");
  add(errors, typeof input.verdict === "string" && VERDICTS.has(input.verdict), "invalid verdict");
  if ((input.verdict === "INCOMPLETE" || input.verdict === "BLOCKED" || input.profile_calibrated === false) && input.score !== null) errors.push("incomplete, blocked, or uncalibrated report must have null score");
  if (isObject(coverage) && coverage.complete === false && input.verdict !== "INCOMPLETE" && input.verdict !== "BLOCKED") errors.push("incomplete coverage requires INCOMPLETE or BLOCKED");
  if (isObject(review) && review.status === "ok" && typeof input.verdict === "string" && !["INCOMPLETE", "BLOCKED"].includes(input.verdict)) {
    const okIds = new Set((input.engines as Array<RecordValue>).filter((engine) => engine && engine.status === "ok").map((engine) => engine.id));
    if (input.target && isObject(input.target) && input.target.type === "skill" && (!okIds.has("skillspector") || !okIds.has("cisco"))) errors.push("complete scored skill report requires both scanners");
  }
  add(errors, isObject(input.license) && isString(input.license.spdx, 128) && typeof input.license.redistribution_allowed === "boolean", "invalid license");
  add(errors, Array.isArray(input.limitations) && input.limitations.every((v) => isString(v, 512)), "invalid limitations");
  if (errors.length) return { valid: false, errors };
  return { valid: true, errors: [], report: input as unknown as PublicReportV1 };
}
