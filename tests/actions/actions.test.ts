import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

const WORKFLOWS_DIR = path.resolve(process.cwd(), ".github/workflows");

describe("Phase 03 GitHub Actions workflow security invariants (03.3a, T12)", () => {
  const files = fs.readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith(".yml"));

  it("includes all 7 required workflow files", () => {
    const required = [
      "pr-checks.yml",
      "registry-check.yml",
      "registry-batch.yml",
      "release.yml",
      "site.yml",
      "cleanup.yml",
      "benchmark.yml"
    ];
    for (const f of required) {
      expect(files).toContain(f);
    }
  });

  it("enforces permissions: {}, pinned 40-char action SHAs, persist-credentials: false, no pull_request_target, and no self-hosted on public workflows", () => {
    for (const file of files) {
      const raw = fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
      const doc = YAML.parse(raw) as Record<string, unknown>;

      // Top-level permissions must be empty object {}
      expect(doc.permissions).toEqual({});

      // Never use pull_request_target
      expect(raw).not.toContain("pull_request_target");

      // Never attach self-hosted runner to public repo workflows
      expect(raw).not.toContain("self-hosted");

      // Every external `uses:` must be pinned to a 40-char commit SHA
      const usesMatches = [...raw.matchAll(/uses:\s*([^\s]+)/g)];
      for (const m of usesMatches) {
        const ref = m[1]!;
        expect(ref, `${file} uses unpinned action ${ref}`).toMatch(/@[a-f0-9]{40}$/);
      }

      // Every actions/checkout step must set persist-credentials: false
      if (raw.includes("actions/checkout@")) {
        expect(raw, `${file} missing persist-credentials: false`).toContain("persist-credentials: false");
      }
    }
  });

  it("includes infra/actions policy allowlist and DCO Signed-off-by check in pr-checks.yml", () => {
    const policyPath = path.resolve(process.cwd(), "infra/actions/policy.json");
    expect(fs.existsSync(policyPath)).toBe(true);
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8")) as {
      allow_upstream_scan_in_actions: boolean;
      allowlisted_workflows: string[];
    };
    expect(policy.allow_upstream_scan_in_actions).toBe(false);
    expect(policy.allowlisted_workflows).toHaveLength(7);

    const prChecks = fs.readFileSync(path.join(WORKFLOWS_DIR, "pr-checks.yml"), "utf8");
    expect(prChecks).toContain("Signed-off-by:");
    expect(prChecks).toContain("push:");
    expect(prChecks).toContain("actionlint");
    expect(prChecks).toContain("pnpm build:site");

    const telegramReview = fs.readFileSync(path.join(WORKFLOWS_DIR, "telegram-review.yml"), "utf8");
    expect(telegramReview).not.toContain(":latest");
    expect(telegramReview).toMatch(/soirepo-scan@sha256:[a-f0-9]{64}/);
    expect(telegramReview).toMatch(/soirepo-review@sha256:[a-f0-9]{64}/);

    const reviewDockerfile = fs.readFileSync(path.resolve(process.cwd(), "containers/review/Dockerfile"), "utf8");
    expect(reviewDockerfile).toMatch(/@openai\/codex@\d+\.\d+\.\d+/);
    expect(reviewDockerfile).toMatch(/@anthropic-ai\/claude-code@\d+\.\d+\.\d+/);
  });
});
