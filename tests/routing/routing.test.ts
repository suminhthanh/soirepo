import { describe, expect, it } from "vitest";
import {
  areDriverResultsEquivalent,
  createFixtureExecutorDriver,
  evaluateRoutingPolicy
} from "@soirepo/execution";

describe("Phase 03 Execution routing deny-by-default matrix & driver equivalence (T15)", () => {
  const defaultConfig = {
    registryExecutor: "github-hosted" as const,
    serviceExecutor: "external" as const,
    allowUpstreamScanInActions: false
  };

  it("denies on-demand service scans, AI reviews, and video renders on GitHub Actions", () => {
    for (const purpose of ["service_scan", "service_ai_review", "video_render"] as const) {
      expect(evaluateRoutingPolicy(purpose, "github-hosted", defaultConfig).allowed).toBe(false);
      expect(evaluateRoutingPolicy(purpose, "self-hosted", defaultConfig).allowed).toBe(false);
      expect(evaluateRoutingPolicy(purpose, "external", defaultConfig).allowed).toBe(true);
    }
  });

  it("denies registry_reverify in Actions when ALLOW_UPSTREAM_SCAN_IN_ACTIONS is false", () => {
    expect(evaluateRoutingPolicy("registry_reverify", "github-hosted", defaultConfig).allowed).toBe(false);
    expect(evaluateRoutingPolicy("registry_reverify", "self-hosted", defaultConfig).allowed).toBe(false);
    expect(evaluateRoutingPolicy("registry_reverify", "external", defaultConfig).allowed).toBe(true);

    const enabled = { ...defaultConfig, allowUpstreamScanInActions: true };
    expect(evaluateRoutingPolicy("registry_reverify", "github-hosted", enabled).allowed).toBe(true);
  });

  it("produces equivalent normalized results across github-hosted, self-hosted, and external drivers", async () => {
    const req = {
      schema_version: "1.0" as const,
      job_id: "job_equiv_1",
      purpose: "registry_validate" as const,
      trusted_manifest_ref: "manifests/batch-001.json",
      immutable_digest: `sha256:${"a".repeat(64)}`,
      image_digest: `sha256:${"b".repeat(64)}`,
      policy_digest: `sha256:${"c".repeat(64)}`,
      resource_class: "small" as const,
      deadline: "2026-12-27T12:00:00Z"
    };

    const dHosted = createFixtureExecutorDriver("github-hosted", "suminhthanh/soirepo");
    const dSelf = createFixtureExecutorDriver("self-hosted", "suminhthanh/soirepo-infra");
    const dExt = createFixtureExecutorDriver("external", "external-pool");

    const [r1, r2, r3] = await Promise.all([dHosted.execute(req), dSelf.execute(req), dExt.execute(req)]);
    expect(areDriverResultsEquivalent(r1, r2)).toBe(true);
    expect(areDriverResultsEquivalent(r2, r3)).toBe(true);
  });
});
