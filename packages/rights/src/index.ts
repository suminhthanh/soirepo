import {
  getTargetCanonicalOrigin,
  getTargetCommitOrDigest,
  validateRightsDecision,
  type PublicTargetV1,
  type PurposeDecision,
  type RightsDecisionV1
} from "@soirepo/contracts";

export interface RightsEvaluationInput {
  origin: string;
  commit: string;
  visibility: "public" | "private" | "deleted";
  spdx: string | null;
  conflictingLicenses?: boolean;
  suppressed?: boolean;
  suppressionReason?: string;
  policyVersion?: string;
  reviewer?: string;
  reviewedAt?: string;
  expiresAt?: string | null;
}

const PERMISSIVE_SPDX = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "CC0-1.0",
  "CC-BY-4.0",
  "MPL-2.0",
  "Unlicense"
]);

export function evaluateRights(input: RightsEvaluationInput): RightsDecisionV1 {
  const reviewedAt = input.reviewedAt ?? new Date().toISOString();
  const policyVersion = input.policyVersion ?? "rights-v1";
  const reviewer = input.reviewer ?? "soirepo-policy-engine";

  if (input.suppressed) {
    return {
      schema_version: "1.0",
      origin: input.origin,
      commit: input.commit,
      evidence_ref: `suppression:${input.suppressionReason ?? "active"}`,
      basis: `Suppressed: ${input.suppressionReason ?? "takedown_or_block"}`,
      policy_version: policyVersion,
      reviewer,
      reviewed_at: reviewedAt,
      expires_at: input.expiresAt ?? null,
      decisions: {
        fetch_process: "deny",
        external_ai: "deny",
        quote: "deny",
        source_redistribution: "deny",
        screenshot: "deny",
        logo: "deny",
        narration: "deny",
        media_publication: "deny",
        report_publication: "deny",
        downstream_license: "deny"
      }
    };
  }

  if (input.visibility !== "public") {
    return {
      schema_version: "1.0",
      origin: input.origin,
      commit: input.commit,
      evidence_ref: `visibility:${input.visibility}`,
      basis: `Source visibility is ${input.visibility}; public processing denied`,
      policy_version: policyVersion,
      reviewer,
      reviewed_at: reviewedAt,
      expires_at: input.expiresAt ?? null,
      decisions: {
        fetch_process: "deny",
        external_ai: "deny",
        quote: "deny",
        source_redistribution: "deny",
        screenshot: "deny",
        logo: "deny",
        narration: "deny",
        media_publication: "deny",
        report_publication: "deny",
        downstream_license: "deny"
      }
    };
  }

  const spdx = input.spdx?.trim() || "NOASSERTION";
  const hasConflict = input.conflictingLicenses === true;
  const isPermissive = !hasConflict && PERMISSIVE_SPDX.has(spdx);

  if (hasConflict || spdx === "NOASSERTION" || spdx === "NONE") {
    return {
      schema_version: "1.0",
      origin: input.origin,
      commit: input.commit,
      evidence_ref: `license:${spdx}${hasConflict ? ":conflict" : ""}`,
      basis: hasConflict
        ? "Conflicting licenses detected; hold redistribution, external AI, and media"
        : "Missing or NOASSERTION license; allow metadata/static analysis only, hold redistribution and external AI",
      policy_version: policyVersion,
      reviewer,
      reviewed_at: reviewedAt,
      expires_at: input.expiresAt ?? null,
      decisions: {
        fetch_process: "allow",
        external_ai: "hold",
        quote: "hold",
        source_redistribution: "deny",
        screenshot: "deny",
        logo: "deny",
        narration: "hold",
        media_publication: "hold",
        report_publication: "allow",
        downstream_license: "hold"
      }
    };
  }

  const aiDecision: PurposeDecision = isPermissive ? "allow" : "hold";
  const quoteDecision: PurposeDecision = isPermissive ? "allow" : "hold";

  return {
    schema_version: "1.0",
    origin: input.origin,
    commit: input.commit,
    evidence_ref: `license:${spdx}`,
    basis: isPermissive
      ? `Public repository with recognized permissive SPDX license ${spdx}; source mirroring still denied by default`
      : `Public repository with non-permissive or custom license ${spdx}; hold external AI and media pending review`,
    policy_version: policyVersion,
    reviewer,
    reviewed_at: reviewedAt,
    expires_at: input.expiresAt ?? null,
    decisions: {
      fetch_process: "allow",
      external_ai: aiDecision,
      quote: quoteDecision,
      source_redistribution: "deny",
      screenshot: "deny",
      logo: "deny",
      narration: isPermissive ? "allow" : "hold",
      media_publication: "hold",
      report_publication: "allow",
      downstream_license: isPermissive ? "allow" : "hold"
    }
  };
}

export function canPublishReport(decision: RightsDecisionV1): boolean {
  return decision.decisions.report_publication === "allow";
}

export function canPublishReportForTarget(
  decision: RightsDecisionV1,
  target: PublicTargetV1 | { repository: string; commit: string },
  now: Date = new Date()
): { allowed: boolean; reason?: string } {
  const schemaCheck = validateRightsDecision(decision);
  if (!schemaCheck.valid) {
    return { allowed: false, reason: "INVALID_RIGHTS_DECISION_SCHEMA" };
  }
  if (decision.decisions.report_publication !== "allow") {
    return { allowed: false, reason: "RIGHTS_PUBLICATION_DENIED_OR_HELD" };
  }
  const expectedOrigin =
    "type" in target ? getTargetCanonicalOrigin(target) : `https://github.com/${target.repository}`;
  const expectedCommitOrDigest =
    "type" in target ? getTargetCommitOrDigest(target) : target.commit;
  if (decision.origin.toLowerCase() !== expectedOrigin.toLowerCase()) {
    return { allowed: false, reason: "RIGHTS_ORIGIN_MISMATCH" };
  }
  if (decision.commit !== expectedCommitOrDigest) {
    return { allowed: false, reason: "RIGHTS_COMMIT_MISMATCH" };
  }
  if (decision.expires_at) {
    const expMs = Date.parse(decision.expires_at);
    if (Number.isNaN(expMs) || expMs <= now.getTime()) {
      return { allowed: false, reason: "RIGHTS_DECISION_EXPIRED" };
    }
  }
  return { allowed: true };
}

export function canPublishMediaForTarget(
  decision: RightsDecisionV1,
  target: PublicTargetV1 | { repository: string; commit: string },
  now: Date = new Date()
): { allowed: boolean; reason?: string } {
  const schemaCheck = validateRightsDecision(decision);
  if (!schemaCheck.valid) {
    return { allowed: false, reason: "INVALID_RIGHTS_DECISION_SCHEMA" };
  }
  if (decision.decisions.media_publication !== "allow") {
    return { allowed: false, reason: "MEDIA_PUBLICATION_RIGHTS_NOT_ALLOWED" };
  }
  const expectedOrigin =
    "type" in target ? getTargetCanonicalOrigin(target) : `https://github.com/${target.repository}`;
  const expectedCommitOrDigest =
    "type" in target ? getTargetCommitOrDigest(target) : target.commit;
  if (decision.origin.toLowerCase() !== expectedOrigin.toLowerCase()) {
    return { allowed: false, reason: "RIGHTS_ORIGIN_MISMATCH" };
  }
  if (decision.commit !== expectedCommitOrDigest) {
    return { allowed: false, reason: "RIGHTS_COMMIT_MISMATCH" };
  }
  if (decision.expires_at) {
    const expMs = Date.parse(decision.expires_at);
    if (Number.isNaN(expMs) || expMs <= now.getTime()) {
      return { allowed: false, reason: "RIGHTS_DECISION_EXPIRED" };
    }
  }
  return { allowed: true };
}

export function canCallExternalAI(decision: RightsDecisionV1): boolean {
  return decision.decisions.external_ai === "allow";
}
