import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GitHubSourceClient, parseGitHubSkillInput } from "@soirepo/source";
import { reviewEvidence, type ProviderTransport } from "@soirepo/review";
import { runExternalEngine, type EngineProcessRunner } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";
import { buildEvidenceBundle } from "@soirepo/review";
import { AdmissionRateLimiter } from "@soirepo/intake";
import { createProductionWorker, selectCliProviderForModel } from "../../apps/worker/src/production.js";

describe("remaining phase boundaries", () => {
  it("pins a GitHub snapshot to one full commit and rejects truncated trees", async () => {
    const commit = "a".repeat(40);
    const calls: string[] = [];
    const client = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/repos/acme/skills")) {
          return new Response(JSON.stringify({ id: 42, full_name: "acme/skills", private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } }), { status: 200 });
        }
        if (url.endsWith("/git/ref/heads/main")) return new Response(JSON.stringify({ object: { sha: commit } }), { status: 200 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        if (url.endsWith("/git/ref/tags/main")) return new Response(JSON.stringify({ message: "missing" }), { status: 404 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        if (url.includes(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree: [
            { path: "skills/demo/SKILL.md", mode: "100644", type: "blob", sha: "b".repeat(40), size: 8 }
          ] }), { status: 200 });
        }
        if (url.endsWith(`/git/blobs/${"b".repeat(40)}`)) return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from("# demo\n").toString("base64") }), { status: 200 });
        return new Response(JSON.stringify({ message: "missing" }), { status: 404 });
      }
    });
    const { snapshot, target } = await client.fetchSkillSnapshot(parseGitHubSkillInput("https://github.com/acme/skills/tree/main/skills/demo"));
    expect(target.commit_sha).toBe(commit);
    expect(snapshot.files[0]?.path).toBe("SKILL.md");
    expect(snapshot.repository_id).toBe("42");
    expect(calls.every((url) => url.startsWith("https://api.github.com/"))).toBe(true);

    const truncated = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/skills")) return new Response(JSON.stringify({ id: 42, full_name: "acme/skills", private: false, visibility: "public", default_branch: "main" }), { status: 200 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        return new Response(JSON.stringify({ truncated: true, tree: [] }), { status: 200 });
      }
    });
    await expect(truncated.fetchSkillSnapshot(parseGitHubSkillInput("acme/skills", { allowShorthand: true }))).rejects.toThrow(/truncated/i);
  });

  it("sends only the redacted evidence bundle and validates provider citations", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const bundle = buildEvidenceBundle({ snapshot, engines: [], findings: [] });
    let requestBody: Record<string, unknown> | undefined;
    const transport: ProviderTransport = {
      async send(request) {
        requestBody = request.body;
        return { status: 200, body: { output_text: JSON.stringify({ status: "ok", summary: "ok", evidence_ids: ["ev_meta_scope"], limitations: [] }) } };
      }
    };
    const review = await reviewEvidence(bundle, {
      provider: "openai_responses",
      apiKey: "test-only",
      model: "test-model",
      transport
    });
    expect(review.status).toBe("ok");
    expect(JSON.stringify(requestBody)).not.toContain("static formatting guidelines");
    expect(JSON.stringify(requestBody)).toContain("ev_meta_scope");
  });

  it("retries transient provider responses and enforces the front-door limiter", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const bundle = buildEvidenceBundle({ snapshot, engines: [], findings: [] });
    let attempts = 0;
    const transport: ProviderTransport = {
      async send() {
        attempts++;
        if (attempts === 1) return { status: 503, body: { error: "temporary" } };
        return { status: 200, body: { output_text: JSON.stringify({ status: "ok", evidence_ids: ["ev_meta_scope"], limitations: [] }) } };
      }
    };
    const review = await reviewEvidence(bundle, { provider: "openai_responses", apiKey: "test-only", transport, retryBaseDelayMs: 1 });
    expect(review.status).toBe("ok");
    expect(attempts).toBe(2);

    const limiter = new AdmissionRateLimiter({ maxActorBurst: 1, invalidCooldownMs: 1000 });
    expect(limiter.check({ actorKey: "actor", now: 100 }).allowed).toBe(true);
    limiter.recordAccepted({ actorKey: "actor", now: 100 });
    expect(limiter.check({ actorKey: "actor", now: 101 }).reason).toBe("ACTOR_BURST_LIMIT");
    limiter.markInvalid("other", 100);
    expect(limiter.check({ actorKey: "other", now: 101 }).reason).toBe("INVALID_URL_COOLDOWN");
  });

  it("normalizes the AI Gateway result envelope into ReviewV1", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const bundle = buildEvidenceBundle({ snapshot, engines: [], findings: [] });
    const review = await reviewEvidence(bundle, {
      provider: "openai_responses",
      apiKey: "test-only",
      transport: {
        async send() {
          return {
            status: 200,
            body: {
              output_text: JSON.stringify({
                schema_version: "ReviewV1",
                locale: "vi",
                result: "không_finding",
                summary: { files_checked: 1, findings: 0, highest_severity: "none", evidence: ["ev_meta_scope", "ev_cov_summary"] },
                findings: []
              })
            }
          };
        }
      }
    });
    expect(review.status).toBe("ok");
    expect(review.evidence_ids).toEqual(["ev_meta_scope", "ev_cov_summary"]);
  });

  it("normalizes the AI Gateway ReviewV1 inconclusive envelope", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const bundle = buildEvidenceBundle({ snapshot, engines: [], findings: [] });
    const review = await reviewEvidence(bundle, {
      provider: "openai_responses",
      apiKey: "test-only",
      transport: {
        async send() {
          return {
            status: 200,
            body: {
              output_text: JSON.stringify({
                schema_version: "ReviewV1",
                verdict: "inconclusive",
                summary: "Chưa đủ bằng chứng.",
                findings: [{ id: "f1", evidence_ids: ["ev_meta_scope"] }],
                limitations: ["Thiếu chi tiết."]
              })
            }
          };
        }
      }
    });
    expect(review.status).toBe("ok");
    expect(review.evidence_ids).toEqual(["ev_meta_scope"]);
  });

  it("normalizes external engine JSON and fails closed on empty output", async () => {
    const output: EngineProcessRunner = {
      async run() {
        return {
          stdout: JSON.stringify({ findings: [{ category: "network", severity: "medium", confidence: "high", file: "SKILL.md", rule_id: "NET-1", message: "network" }] }),
          stderr: "",
          exit_code: 0,
          timed_out: false,
          duration_ms: 5
        };
      }
    };
    const result = await runExternalEngine("skillspector", { imageDigest: `sha256:${"c".repeat(64)}`, sourceDir: "/tmp/fixture", command: ["skillspector", "--no-llm"], runner: output });
    expect(result.summary.status).toBe("ok");
    expect(result.findings[0]?.rule_id).toBe("NET-1");

    const empty: EngineProcessRunner = { async run() { return { stdout: "", stderr: "", exit_code: 0, timed_out: false, duration_ms: 1 }; } };
    const emptyResult = await runExternalEngine("skillspector", { imageDigest: `sha256:${"c".repeat(64)}`, sourceDir: "/tmp/fixture", command: ["skillspector"], runner: empty });
    expect(emptyResult.summary.status).toBe("failed");
    expect(emptyResult.summary.reasons).toContain("EMPTY_STDOUT_NOT_TREATED_AS_CLEAN");
  });

  it("strips markdown JSON fences in provider review responses", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const bundle = buildEvidenceBundle({ snapshot, engines: [], findings: [] });
    const review = await reviewEvidence(bundle, {
      provider: "openai_responses",
      model: "gpt-6-luna",
      apiKey: "test-key",
      gatewayUrl: "https://api.zerobin.cc/v1/responses",
      allowedGatewayOrigins: ["https://api.zerobin.cc"],
      transport: {
        async send() {
          return {
            status: 200,
            body: {
              output_text: "```json\n" + JSON.stringify({
                status: "ok",
                locale: "vi",
                summary: "Tóm tắt hợp lệ.",
                evidence_ids: ["ev_meta_scope"],
                limitations: [],
                recommendations: []
              }) + "\n```"
            }
          };
        }
      }
    });
    expect(review.status).toBe("ok");
    expect(review.summary).toBe("Tóm tắt hợp lệ.");
  });

  it("passes configured scratchRoot to StandaloneExternalWorker instead of os.tmpdir()", async () => {
    const customScratch = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-prod-scratch-"));
    try {
      const worker = createProductionWorker(
        {
          async acquireLease() {
            return {
              work_id: "work_scratch_check",
              lease_token: "lt_scratch",
              generation: 1,
              attempt: 1,
              lease_until: new Date(Date.now() + 60_000).toISOString(),
              spec: undefined
            };
          },
          async heartbeat() {
            return { http_status: 200 };
          },
          async submitResult() {
            return { http_status: 200 };
          }
        },
        {
          gatewayUrl: "https://soirepo-gateway.vnict.workers.dev",
          bearerToken: "test-token",
          workerId: "external-worker-test",
          scannerImageDigest: `sha256:${"a".repeat(64)}`,
          scratchRoot: customScratch
        }
      );
      await worker.runOnce();
      const created = worker.getCreatedScratchDirs();
      expect(created.length).toBe(1);
      expect(created[0]?.startsWith(`${fs.realpathSync(customScratch)}${path.sep}`)).toBe(true);
    } finally {
      fs.rmSync(customScratch, { recursive: true, force: true });
    }
  });

  it("ignores oversized static media assets like PNGs when fetching a GitHub skill snapshot", async () => {
    const commit = "e".repeat(40);
    const blobCalls: string[] = [];
    const client = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/media-skill")) {
          return new Response(JSON.stringify({ id: 99, full_name: "acme/media-skill", private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } }), { status: 200 });
        }
        if (url.endsWith("/git/ref/heads/main")) return new Response(JSON.stringify({ object: { sha: commit } }), { status: 200 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        if (url.includes(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree: [
            { path: "assets", mode: "040000", type: "tree", sha: "0".repeat(40) },
            { path: "SKILL.md", mode: "100644", type: "blob", sha: "1".repeat(40), size: 12 },
            { path: "assets/a6/apartment-style-example.png", mode: "100644", type: "blob", sha: "2".repeat(40), size: 8 * 1024 * 1024 },
            { path: "node_modules/pkg/index.js", mode: "100644", type: "blob", sha: "3".repeat(40), size: 100 }
          ] }), { status: 200 });
        }
        if (url.includes("/git/blobs/")) {
          blobCalls.push(url);
          return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from("# media skill\n").toString("base64") }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "missing" }), { status: 404 });
      }
    });
    const parsed = parseGitHubSkillInput("https://github.com/acme/media-skill");
    const { snapshot } = await client.fetchSkillSnapshot(parsed);
    expect(snapshot.files.map((f) => f.path)).toEqual(["SKILL.md"]);
    expect(snapshot.skipped_files).toEqual([]);
    expect(blobCalls.length).toBe(1);
    expect(blobCalls[0]).toContain("1".repeat(40));
  });

  it("prioritizes SKILL.md and scripts deterministically when file count exceeds maxFiles", async () => {
    const commit = "f".repeat(40);
    const tree = [
      { path: "SKILL.md", mode: "100644", type: "blob", sha: "a".repeat(40), size: 10 },
      { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "b".repeat(40), size: 10 },
      ...Array.from({ length: 15 }, (_, idx) => ({
        path: `docs/page-${String(idx).padStart(2, "0")}.md`,
        mode: "100644",
        type: "blob",
        sha: `${String(idx).padStart(2, "0")}${"c".repeat(38)}`,
        size: 10
      }))
    ];
    const client = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/large-skill")) {
          return new Response(JSON.stringify({ id: 100, full_name: "acme/large-skill", private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } }), { status: 200 });
        }
        if (url.endsWith("/git/ref/heads/main")) return new Response(JSON.stringify({ object: { sha: commit } }), { status: 200 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        if (url.includes(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree }), { status: 200 });
        }
        if (url.includes("/git/blobs/")) {
          return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from("# ok\n").toString("base64") }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "missing" }), { status: 404 });
      }
    });
    const parsed = parseGitHubSkillInput("https://github.com/acme/large-skill");
    const { snapshot } = await client.fetchSkillSnapshot(parsed, { limits: { maxFiles: 5 } });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.files.length).toBe(5);
    expect(snapshot.files[0]?.path).toBe("SKILL.md");
    expect(snapshot.files[1]?.path).toBe("scripts/run.sh");
  });

  it("resolves large repos in 3 API calls with zero /git/blobs/ requests in metadata mode", async () => {
    const commit = "9".repeat(40);
    const urls: string[] = [];
    const tree = [
      { path: "SKILL.md", mode: "100644", type: "blob", sha: "a".repeat(40), size: 20 },
      ...Array.from({ length: 250 }, (_, idx) => ({
        path: `docs/f-${String(idx).padStart(3, "0")}.md`,
        mode: "100644",
        type: "blob",
        sha: `${String(idx).padStart(3, "0")}${"d".repeat(37)}`,
        size: 100
      }))
    ];
    const client = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith("/repos/acme/huge-skill")) {
          return new Response(JSON.stringify({ id: 200, full_name: "acme/huge-skill", private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } }), { status: 200 });
        }
        if (url.endsWith("/git/ref/heads/main")) return new Response(JSON.stringify({ object: { sha: commit } }), { status: 200 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        if (url.includes(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "unexpected_blob_call" }), { status: 500 });
      }
    });
    const parsed = parseGitHubSkillInput("https://github.com/acme/huge-skill");
    const { snapshot } = await client.fetchSkillSnapshot(parsed, { contentMode: "metadata" });
    expect(snapshot.files.length).toBe(251);
    expect(snapshot.truncated).toBe(false);
    expect(urls.filter((u) => u.includes("/git/blobs/")).length).toBe(0);
    expect(urls.length).toBeLessThanOrEqual(4);
  });

  it("allows scanning an entire multi-skill repo when allowMultiSkillRoot is true", async () => {
    const commit = "7".repeat(40);
    const client = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/multi-skill")) {
          return new Response(JSON.stringify({ id: 300, full_name: "acme/multi-skill", private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } }), { status: 200 });
        }
        if (url.endsWith("/git/ref/heads/main")) return new Response(JSON.stringify({ object: { sha: commit } }), { status: 200 });
        if (url.endsWith("/commits/main")) return new Response(JSON.stringify({ sha: commit }), { status: 200 });
        if (url.includes(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree: [
            { path: "skills/a/SKILL.md", mode: "100644", type: "blob", sha: "1".repeat(40), size: 10 },
            { path: "skills/b/SKILL.md", mode: "100644", type: "blob", sha: "2".repeat(40), size: 10 }
          ] }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "missing" }), { status: 404 });
      }
    });
    const parsed = parseGitHubSkillInput("https://github.com/acme/multi-skill");
    const { snapshot } = await client.fetchSkillSnapshot(parsed, { contentMode: "metadata", allowMultiSkillRoot: true });
    expect(snapshot.path).toBe(".");
    expect(snapshot.files.map((f) => f.path)).toEqual(["skills/a/SKILL.md", "skills/b/SKILL.md"]);
  });

  it("maps Cisco Skill Scanner categories and defaults missing file_path to SKILL.md", async () => {
    const runner: EngineProcessRunner = {
      async run() {
        return {
          stdout: JSON.stringify({
            findings: [
              { category: "command_injection", severity: "HIGH", file_path: "scripts/run.py", rule_id: "CMD-1" },
              { category: "unauthorized_tool_use", severity: "MEDIUM", file_path: null, rule_id: "TOOL-1" },
              { category: "hardcoded_secrets", severity: "CRITICAL", file_path: "config.json", rule_id: "SEC-1" },
              { category: "system_manipulation", severity: "MEDIUM", file_path: "scripts/io.py", rule_id: "SYS-1" },
              { category: "unicode_steganography", severity: "LOW", file_path: "SKILL.md", rule_id: "UNI-1" }
            ]
          }),
          stderr: "",
          exit_code: 0,
          timed_out: false,
          duration_ms: 10
        };
      }
    };
    const res = await runExternalEngine("cisco", {
      imageDigest: `sha256:${"d".repeat(64)}`,
      sourceDir: "/tmp/fixture",
      command: ["skill-scanner"],
      runner
    });
    expect(res.summary.status).toBe("ok");
    expect(res.findings.map((f) => [f.category, f.file])).toEqual([
      ["command_execution", "scripts/run.py"],
      ["permission_transparency", "SKILL.md"],
      ["credential_access", "config.json"],
      ["file_system", "scripts/io.py"],
      ["obfuscation", "SKILL.md"]
    ]);
  });

  it("routes Claude models to claude_cli and OpenAI/GPT models to codex_cli", () => {
    expect(selectCliProviderForModel("claude-sonnet-4-6")).toBe("claude_cli");
    expect(selectCliProviderForModel("claude-opus-4-6")).toBe("claude_cli");
    expect(selectCliProviderForModel("gpt-6-luna")).toBe("codex_cli");
    expect(selectCliProviderForModel("o3-mini")).toBe("codex_cli");
  });

  it("flattens Cisco skill-scanner scan-all multi-skill JSON results", async () => {
    const runner: EngineProcessRunner = {
      async run() {
        return {
          stdout: JSON.stringify({
            summary: { total_skills_scanned: 2, total_findings: 2 },
            results: [
              {
                skill_name: "captions",
                skill_path: "/workspace/skills/captions",
                findings: [{ category: "policy_violation", severity: "INFO", file_path: "SKILL.md", rule_id: "MANIFEST_MISSING_LICENSE" }]
              },
              {
                skill_name: "minecraft-shorts",
                skill_path: "/workspace/skills/minecraft-shorts",
                findings: [{ category: "command_injection", severity: "HIGH", file_path: "scripts/run.py", rule_id: "CMD-1" }]
              }
            ]
          }),
          stderr: "",
          exit_code: 0,
          timed_out: false,
          duration_ms: 15
        };
      }
    };
    const res = await runExternalEngine("cisco", {
      imageDigest: `sha256:${"e".repeat(64)}`,
      sourceDir: "/tmp/fixture",
      command: ["skill-scanner", "scan-all", "/workspace", "--recursive", "--format", "json"],
      runner
    });
    expect(res.summary.status).toBe("ok");
    expect(res.findings.map((f) => [f.category, f.file])).toEqual([
      ["permission_transparency", "skills/captions/SKILL.md"],
      ["command_execution", "skills/minecraft-shorts/scripts/run.py"]
    ]);
  });
});
