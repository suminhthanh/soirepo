import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  executionRequestV1Schema,
  executionResultV1Schema,
  internalRawReportV1Schema,
  publicReportV1Schema,
  rightsDecisionV1Schema,
  targetV1Schema,
  videoBriefV1Schema
} from "./schemas.js";
import type {
  ExecutionRequestV1,
  ExecutionResultV1,
  InternalRawReportV1,
  PublicReportV1,
  RightsDecisionV1,
  TargetV1,
  VideoBriefV1
} from "./types.js";

const ajv = new Ajv2020({ allErrors: true, strict: false });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);

const compilePublicReport = ajv.compile<PublicReportV1>(publicReportV1Schema);
const compileInternalReport = ajv.compile<InternalRawReportV1>(internalRawReportV1Schema);
const compileRightsDecision = ajv.compile<RightsDecisionV1>(rightsDecisionV1Schema);
const compileExecutionRequest = ajv.compile<ExecutionRequestV1>(executionRequestV1Schema);
const compileExecutionResult = ajv.compile<ExecutionResultV1>(executionResultV1Schema);
const compileTargetV1 = ajv.compile<TargetV1>(targetV1Schema);
const compileVideoBrief = ajv.compile<VideoBriefV1>(videoBriefV1Schema);

export interface ValidationResult<T> {
  valid: boolean;
  data?: T;
  errors: string[];
}

function formatErrors(errors: typeof compilePublicReport.errors): string[] {
  if (!errors) return [];
  return errors.map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.trim());
}

export function validatePublicReport(input: unknown): ValidationResult<PublicReportV1> {
  const valid = compilePublicReport(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compilePublicReport.errors) };
  }
  const report = input as PublicReportV1;
  const semanticErrors: string[] = [];

  const isUncalibrated = report.profile_calibrated === false;

  if ((report.verdict === "INCOMPLETE" || report.verdict === "BLOCKED") && report.score !== null) {
    semanticErrors.push(`verdict ${report.verdict} must have score === null`);
  }
  if (isUncalibrated && report.score !== null) {
    semanticErrors.push("uncalibrated profile must have score === null");
  }
  if (
    !isUncalibrated &&
    report.verdict !== "INCOMPLETE" &&
    report.verdict !== "BLOCKED" &&
    report.score === null
  ) {
    semanticErrors.push(`verdict ${report.verdict} requires a numeric score`);
  }
  if (
    !report.coverage.complete &&
    report.verdict !== "INCOMPLETE" &&
    report.verdict !== "BLOCKED"
  ) {
    semanticErrors.push("incomplete coverage must have verdict INCOMPLETE or BLOCKED");
  }
  if (report.coverage.checked + report.coverage.skipped > report.coverage.total) {
    semanticErrors.push("coverage.checked + coverage.skipped cannot exceed coverage.total");
  }
  if (
    report.target.type === "skill" &&
    report.verdict !== "INCOMPLETE" &&
    report.verdict !== "BLOCKED"
  ) {
    const okEngines = new Set(report.engines.filter((e) => e.status === "ok").map((e) => e.id));
    if (!okEngines.has("skillspector") || !okEngines.has("cisco")) {
      semanticErrors.push("complete scored skill report requires both skillspector and cisco engines with status ok");
    }
  }
  if (
    report.review.status === "ok" &&
    (!Array.isArray(report.review.evidence_ids) || report.review.evidence_ids.length === 0)
  ) {
    semanticErrors.push("review.status === ok requires at least one cited evidence_id");
  }
  for (const f of report.findings) {
    if (f.lines && f.lines.end < f.lines.start) {
      semanticErrors.push(`finding ${f.finding_id} has lines.end < lines.start`);
    }
  }
  if (semanticErrors.length > 0) {
    return { valid: false, errors: semanticErrors };
  }
  return { valid: true, data: report, errors: [] };
}

export function validateInternalReport(input: unknown): ValidationResult<InternalRawReportV1> {
  const valid = compileInternalReport(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compileInternalReport.errors) };
  }
  const pubCheck = validatePublicReport((input as InternalRawReportV1).public_report);
  if (!pubCheck.valid) {
    return { valid: false, errors: pubCheck.errors.map((e) => `public_report: ${e}`) };
  }
  return { valid: true, data: input as InternalRawReportV1, errors: [] };
}

export function validateRightsDecision(input: unknown): ValidationResult<RightsDecisionV1> {
  const valid = compileRightsDecision(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compileRightsDecision.errors) };
  }
  return { valid: true, data: input as RightsDecisionV1, errors: [] };
}

export function validateExecutionRequest(input: unknown): ValidationResult<ExecutionRequestV1> {
  const valid = compileExecutionRequest(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compileExecutionRequest.errors) };
  }
  return { valid: true, data: input as ExecutionRequestV1, errors: [] };
}

export function validateExecutionResult(input: unknown): ValidationResult<ExecutionResultV1> {
  const valid = compileExecutionResult(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compileExecutionResult.errors) };
  }
  return { valid: true, data: input as ExecutionResultV1, errors: [] };
}

export function validateTargetV1(input: unknown): ValidationResult<TargetV1> {
  const valid = compileTargetV1(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compileTargetV1.errors) };
  }
  return { valid: true, data: input as TargetV1, errors: [] };
}

export function validateVideoBrief(input: unknown): ValidationResult<VideoBriefV1> {
  const valid = compileVideoBrief(input);
  if (!valid) {
    return { valid: false, errors: formatErrors(compileVideoBrief.errors) };
  }
  const brief = input as VideoBriefV1;
  const semanticErrors: string[] = [];
  if (brief.scenes[0]?.start_ms !== 0) {
    semanticErrors.push("first scene must start at 0ms");
  }
  const lastEnd = brief.scenes[brief.scenes.length - 1]?.end_ms ?? 0;
  if (lastEnd < 57000 || lastEnd > 63000) {
    semanticErrors.push(`video brief total duration ${lastEnd}ms must be within 57000-63000ms`);
  }
  const EXPECTED_GRAPHIC_ORDER = [
    "title_card",
    "scope_overview",
    "capability_list",
    "architecture_diagram",
    "security_summary",
    "neutral_outro"
  ] as const;
  const seenSceneIds = new Set<string>();
  for (let i = 0; i < brief.scenes.length; i++) {
    const s = brief.scenes[i]!;
    if (seenSceneIds.has(s.scene_id)) {
      semanticErrors.push(`duplicate scene_id: ${s.scene_id}`);
    }
    seenSceneIds.add(s.scene_id);
    if (s.graphic_type !== EXPECTED_GRAPHIC_ORDER[i]) {
      semanticErrors.push(
        `scene ${s.scene_id} at index ${i} expected graphic_type ${EXPECTED_GRAPHIC_ORDER[i]}, got ${s.graphic_type}`
      );
    }
    if (s.end_ms <= s.start_ms) {
      semanticErrors.push(`scene ${s.scene_id} end_ms must exceed start_ms`);
    }
    if (i > 0 && s.start_ms !== brief.scenes[i - 1]!.end_ms) {
      semanticErrors.push(`scene ${s.scene_id} must be contiguous with previous scene`);
    }
  }
  if (semanticErrors.length > 0) {
    return { valid: false, errors: semanticErrors };
  }
  return { valid: true, data: brief, errors: [] };
}

export function isFixtureReport(report: PublicReportV1): boolean {
  if (report.fixture === true) return true;
  if (report.report_id.startsWith("r_fixture_")) return true;
  if (report.engines.some((e) => e.version === "fixture")) return true;
  if (report.review.model_revision?.startsWith("fixture")) return true;
  return false;
}

export function assertPublishableReport(report: PublicReportV1): {
  publishable: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  const check = validatePublicReport(report);
  if (!check.valid) {
    reasons.push(...check.errors);
  }
  if (isFixtureReport(report)) {
    reasons.push("FIXTURE_REPORT_FORBIDDEN_IN_PUBLISHER");
  }
  return { publishable: reasons.length === 0, reasons };
}
