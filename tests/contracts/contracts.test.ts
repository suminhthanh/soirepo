import { describe, expect, it } from "vitest";
import {
  assertPublishableReport,
  canonicalSerialize,
  hashCanonical,
  isFixtureReport,
  validateExecutionRequest,
  validateExecutionResult,
  validateInternalReport,
  validatePublicReport,
  validateRightsDecision,
  type PublicReportV1
} from "@soirepo/contracts";
import { canCallExternalAI, canPublishReport, evaluateRights } from "@soirepo/rights";

const baseIncompleteReport: PublicReportV1 = {
  schema_version: "1.0",
  report_id: "r_fixture_0001",
  fixture: true,
  target: {
    type: "skill",
    repository_id: "123",
    repository: "example/demo",
    commit: "a".repeat(40),
    path: "skills/demo"
  },
  created_at: "2026-12-26T00:00:00Z",
  policy: "skills-v1",
  coverage: { total: 8, checked: 7, skipped: 1, complete: false },
  engines: [
    { id: "skillspector", version: "fixture", status: "ok" },
    { id: "cisco", version: "fixture", status: "timeout" }
  ],
  review: { status: "skipped", reason: "missing_evidence" },
  findings: [],
  score: null,
  verdict: "INCOMPLETE",
  limitations: ["Một engine hết thời gian và một file chưa được đánh giá."],
  license: { spdx: "NOASSERTION", redistribution_allowed: false }
};

describe("contracts: PublicReportV1 & InternalRawReportV1", () => {
  it("accepts a valid INCOMPLETE fixture report with null score", () => {
    const res = validatePublicReport(baseIncompleteReport);
    expect(res.valid).toBe(true);
    expect(isFixtureReport(baseIncompleteReport)).toBe(true);
  });

  it("rejects unknown extra properties (allowlist enforcement)", () => {
    const tampered = { ...baseIncompleteReport, secret_token: "leaked" };
    const res = validatePublicReport(tampered);
    expect(res.valid).toBe(false);
    expect(res.errors.join(" ")).toContain("additional properties");
  });

  it("rejects INCOMPLETE report if score is non-null", () => {
    const invalid = { ...baseIncompleteReport, score: 95 };
    const res = validatePublicReport(invalid);
    expect(res.valid).toBe(false);
    expect(res.errors.join(" ")).toContain("score === null");
  });

  it("rejects fixture reports in publisher gate", () => {
    const pub = assertPublishableReport(baseIncompleteReport);
    expect(pub.publishable).toBe(false);
    expect(pub.reasons).toContain("FIXTURE_REPORT_FORBIDDEN_IN_PUBLISHER");
  });

  it("validates InternalRawReportV1 separately from PublicReportV1", () => {
    const internal = {
      schema_version: "1.0" as const,
      domain_id: "public",
      request_id: "req_1234",
      work_id: "wrk_1234",
      attempt_id: "att_1234",
      public_report: baseIncompleteReport,
      raw_engine_metrics: {
        skillspector: { duration_ms: 120, exit_code: 0 }
      },
      redactions_applied: 2
    };
    expect(validateInternalReport(internal).valid).toBe(true);
  });

  it("produces deterministic canonical hashes regardless of key order", () => {
    const a = { b: 2, a: 1, nested: { y: true, x: "hi" } };
    const b = { nested: { x: "hi", y: true }, a: 1, b: 2 };
    expect(canonicalSerialize(a)).toBe(canonicalSerialize(b));
    expect(hashCanonical("v1", a)).toBe(hashCanonical("v1", b));
  });
});

describe("contracts: RightsDecisionV1 & Execution schemas", () => {
  it("holds external AI and denies redistribution when license is NOASSERTION", () => {
    const decision = evaluateRights({
      origin: "https://github.com/example/no-license",
      commit: "b".repeat(40),
      visibility: "public",
      spdx: "NOASSERTION"
    });
    expect(validateRightsDecision(decision).valid).toBe(true);
    expect(decision.decisions.fetch_process).toBe("allow");
    expect(decision.decisions.external_ai).toBe("hold");
    expect(decision.decisions.source_redistribution).toBe("deny");
    expect(canCallExternalAI(decision)).toBe(false);
    expect(canPublishReport(decision)).toBe(true);
  });

  it("denies all purposes when suppressed or private", () => {
    const suppressed = evaluateRights({
      origin: "https://github.com/example/demo",
      commit: "c".repeat(40),
      visibility: "public",
      spdx: "MIT",
      suppressed: true,
      suppressionReason: "dmca_takedown"
    });
    expect(canPublishReport(suppressed)).toBe(false);
    expect(suppressed.decisions.fetch_process).toBe("deny");

    const priv = evaluateRights({
      origin: "https://github.com/example/private",
      commit: "d".repeat(40),
      visibility: "private",
      spdx: "MIT"
    });
    expect(canPublishReport(priv)).toBe(false);
    expect(priv.decisions.fetch_process).toBe("deny");
  });

  it("validates ExecutionRequestV1 and ExecutionResultV1", () => {
    const req = {
      schema_version: "1.0" as const,
      job_id: "job_0001",
      purpose: "registry_validate" as const,
      trusted_manifest_ref: "manifests/batch-001.json",
      immutable_digest: `sha256:${"a".repeat(64)}`,
      image_digest: `sha256:${"b".repeat(64)}`,
      policy_digest: `sha256:${"c".repeat(64)}`,
      resource_class: "small" as const,
      deadline: "2026-12-27T01:00:00Z"
    };
    expect(validateExecutionRequest(req).valid).toBe(true);

    const result = {
      schema_version: "1.0" as const,
      job_id: "job_0001",
      generation: 1,
      outcome: "ok" as const,
      attempts: 1,
      metrics: { duration_ms: 420 },
      report_refs: ["registry/skills/123/abc/reports/sha/r_0001.json"],
      digests: { "r_0001": `sha256:${"d".repeat(64)}` },
      coverage: { total: 3, checked: 3, skipped: 0, complete: true },
      error_code: null
    };
    expect(validateExecutionResult(result).valid).toBe(true);
  });
});
