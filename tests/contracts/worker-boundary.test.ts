import { describe, expect, it } from "vitest";
import { validatePublicReportForWorker } from "../../packages/contracts/src/worker.js";

function report() {
  return {
    schema_version: "1.0",
    report_id: "r_live_boundary_1",
    target: {
      type: "skill",
      repository_id: "123",
      repository: "acme/demo",
      commit: "a".repeat(40),
      path: ".",
      scope_id: "b".repeat(32)
    },
    created_at: "2026-12-27T10:00:00Z",
    policy: "skills-v1",
    policy_version: "1.0",
    analysis_key: "c".repeat(64),
    snapshot_hash: "d".repeat(64),
    evidence_hash: "e".repeat(64),
    coverage: { total: 1, checked: 1, skipped: 0, complete: true },
    engines: [
      { id: "skillspector", version: "2.14.0", ruleset: "static-no-llm", status: "ok" },
      { id: "cisco", version: "2.3.4", ruleset: "default-behavioral", status: "ok" }
    ],
    review: { status: "ok", locale: "vi", model_revision: "gpt-6-luna", evidence_ids: ["ev_meta_scope"] },
    findings: [],
    score: 95,
    verdict: "LOW_RISK",
    limitations: [],
    license: { spdx: "MIT", redistribution_allowed: false }
  };
}

describe("code-generation-free worker report boundary", () => {
  it("accepts a complete live-shaped report", () => {
    expect(validatePublicReportForWorker(report()).valid).toBe(true);
  });

  it("rejects fixture, unknown fields, weak target binding fields, and fake incomplete scores", () => {
    expect(validatePublicReportForWorker({ ...report(), fixture: true }).valid).toBe(false);
    expect(validatePublicReportForWorker({ ...report(), injected: "canary" }).valid).toBe(false);
    expect(validatePublicReportForWorker({ ...report(), target: { ...report().target, path: "../escape" } }).valid).toBe(false);
    expect(validatePublicReportForWorker({ ...report(), verdict: "INCOMPLETE", score: 1 }).valid).toBe(false);
  });
});
