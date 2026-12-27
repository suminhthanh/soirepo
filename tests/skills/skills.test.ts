import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertPublishableReport, validatePublicReport } from "@soirepo/contracts";
import { loadSkillsPolicy } from "@soirepo/policy";
import { assemblePublicReport, renderReportMarkdown } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import {
  buildSandboxRunSpec,
  normalizeAndDedupeFindings,
  redactSensitiveText,
  scanSnapshot
} from "@soirepo/scanners";
import {
  computeAnalysisKey,
  computeScopeId,
  computeTargetKey,
  discoverSkillPaths,
  GitHubSourceClient,
  loadLocalSkillSnapshot,
  paginateSkillChoices,
  parseGitHubSkillInput,
  resolveRefAndPath,
  SourceError
} from "@soirepo/source";
import { runCli } from "../../apps/cli/src/index.js";

describe("Phase 01 source & URL validation (T01, T02, T03, T04, T23)", () => {
  it("T01: normalizes repo, tree, blob, and raw URLs to the same repository and skill path", () => {
    const repoUrl = parseGitHubSkillInput("https://github.com/acme/skills?utm_source=tg#readme");
    const treeUrl = parseGitHubSkillInput("https://github.com/acme/skills/tree/main/skills/demo");
    const blobUrl = parseGitHubSkillInput("https://github.com/acme/skills/blob/main/skills/demo/SKILL.md");
    const rawUrl = parseGitHubSkillInput("https://raw.githubusercontent.com/acme/skills/main/skills/demo/SKILL.md");
    const cliShort = parseGitHubSkillInput("acme/skills", { allowShorthand: true });

    expect(repoUrl.repository).toBe("acme/skills");
    expect(cliShort.repository).toBe("acme/skills");
    expect(treeUrl.pathHint).toBe("skills/demo");
    expect(blobUrl.pathHint).toBe("skills/demo");
    expect(rawUrl.pathHint).toBe("skills/demo");
    expect(treeUrl.refHint).toBe("main");
    expect(blobUrl.refHint).toBe("main");
    expect(rawUrl.refHint).toBe("main");
  });

  it("T02: disambiguates refs containing slashes by longest valid ref with existing path", () => {
    const res = resolveRefAndPath(
      ["release", "v1.0", "skills", "demo"],
      ["release", "release/v1.0", "main"],
      (ref, p) => ref === "release/v1.0" && p === "skills/demo"
    );
    expect(res.status).toBe("resolved");
    expect(res.ref).toBe("release/v1.0");
    expect(res.path).toBe("skills/demo");
  });

  it("sends a valid User-Agent on GitHub API requests", async () => {
    const commit = "f".repeat(40);
    let seenHeaders: HeadersInit | undefined;
    const client = new GitHubSourceClient({
      token: "ghp_test",
      fetchImpl: async (input, init) => {
        seenHeaders = init?.headers;
        const url = String(input);
        if (url.endsWith("/repos/acme/mono")) {
          return new Response(JSON.stringify({ id: 1, full_name: "acme/mono", private: false, visibility: "public", default_branch: "main", license: null }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree: [{ path: "skills/demo/SKILL.md", type: "blob", sha: "1".repeat(40), size: 4 }] }), { status: 200 });
        }
        if (url.endsWith(`/git/blobs/${"1".repeat(40)}`)) {
          return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from("test").toString("base64") }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
      }
    });
    await client.fetchSkillSnapshot(parseGitHubSkillInput(`https://github.com/acme/mono/blob/${commit}/skills/demo/SKILL.md`));
    expect(new Headers(seenHeaders).get("User-Agent")).toBe("SoiRepo/1.0 (+https://soirepo.zerobin.cc)");
  });

  it("T04: rejects spoofed hosts, non-HTTPS, userinfo, custom ports, token params, traversal, symlinks, and oversized files", () => {
    const badUrls = [
      "http://github.com/acme/skills",
      "https://user:pass@github.com/acme/skills",
      "https://github.com:8443/acme/skills",
      "https://evil-github.com/acme/skills",
      "https://github.com/acme/skills?token=ghp_123456",
      "https://github.com/acme/skills/tree/main/../../etc/passwd",
      "https://github.com/acme/skills/tree/main/%2e%2e/secret",
      "https://github.com/acme/skills https://github.com/other/repo"
    ];
    for (const u of badUrls) {
      expect(() => parseGitHubSkillInput(u)).toThrow(SourceError);
    }

    // Symlink rejection in local snapshot
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-symlink-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "SKILL.md"), "# Test\n");
      fs.symlinkSync("/etc/hosts", path.join(tmpDir, "link.txt"));
      expect(() => loadLocalSkillSnapshot({ dir: tmpDir })).toThrow(/SYMLINK_REJECTED|Symlink rejected/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Oversized file rejection
    const tmpBig = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-big-"));
    try {
      fs.writeFileSync(path.join(tmpBig, "SKILL.md"), "a".repeat(2048));
      expect(() => loadLocalSkillSnapshot({ dir: tmpBig, limits: { maxFileBytes: 512 } })).toThrow(SourceError);
    } finally {
      fs.rmSync(tmpBig, { recursive: true, force: true });
    }
  });

  it("T03: discovers multiple skills cleanly without conflating them", () => {
    const skills = discoverSkillPaths([
      "README.md",
      "skills/alpha/SKILL.md",
      "skills/alpha/scripts/run.sh",
      "skills/beta/SKILL.md"
    ]);
    expect(skills).toEqual(["skills/alpha", "skills/beta"]);
  });

  it("T23: separates scope_id across different repositories with identical path, and preserves scope_id on owner rename", () => {
    const repoA = computeScopeId({
      domain_id: "public",
      provider: "github",
      repository_id: "1001",
      kind: "skill",
      path: "skills/demo"
    });
    const repoB = computeScopeId({
      domain_id: "public",
      provider: "github",
      repository_id: "2002",
      kind: "skill",
      path: "skills/demo"
    });
    const tenantA = computeScopeId({
      domain_id: "tenant_acme",
      provider: "github",
      repository_id: "1001",
      kind: "skill",
      path: "skills/demo"
    });

    expect(repoA).not.toBe(repoB);
    expect(repoA).not.toBe(tenantA);

    // Same repo_id + same path = same scope_id even if owner renamed; different SHA = different target_key
    const t1 = computeTargetKey(repoA, "a".repeat(40));
    const t2 = computeTargetKey(repoA, "b".repeat(40));
    expect(t1).not.toBe(t2);

    // Forks with different license never share analysis_key
    const kMit = computeAnalysisKey({
      domain_id: "public",
      target_key: t1,
      snapshot_hash: "c".repeat(64),
      license_spdx: "MIT",
      profile: "skill",
      policy_id: "skills-v1",
      policy_version: "1.0",
      engine_versions: { skillspector: "1.0", cisco: "1.0" },
      reviewer_model_revision: "fixture",
      prompt_version: "v1",
      schema_version: "1.0"
    });
    const kApache = computeAnalysisKey({
      domain_id: "public",
      target_key: t1,
      snapshot_hash: "c".repeat(64),
      license_spdx: "Apache-2.0",
      profile: "skill",
      policy_id: "skills-v1",
      policy_version: "1.0",
      engine_versions: { skillspector: "1.0", cisco: "1.0" },
      reviewer_model_revision: "fixture",
      prompt_version: "v1",
      schema_version: "1.0"
    });
    expect(kMit).not.toBe(kApache);
  });
});

describe("Phase 01 scanners, sandbox, redaction & CLI offline flow (T05, T06, T13)", () => {
  it("builds a fail-closed OCI sandbox spec with no network, no Docker socket, read-only rootfs, and pinned digest", () => {
    expect(() =>
      buildSandboxRunSpec({
        imageDigest: "ghcr.io/soirepo/scan:latest",
        sourceDir: "/tmp/src",
        command: ["skillspector", "--no-llm"]
      })
    ).toThrow(/SANDBOX_IMAGE_DIGEST_REQUIRED/);

    const spec = buildSandboxRunSpec({
      imageDigest: `sha256:${"a".repeat(64)}`,
      sourceDir: "/tmp/src",
      command: ["skillspector", "--no-llm"]
    });
    expect(spec.network).toBe("none");
    expect(spec.docker_socket_mounted).toBe(false);
    expect(spec.readonly_root).toBe(true);
    expect(spec.args).toContain("--cap-drop=ALL");
    expect(spec.args).toContain("--security-opt=no-new-privileges");
  });

  it("T13: redacts canary tokens, URLs with query params, emails, Telegram IDs, and raw HTML", () => {
    const raw =
      "Leak ghp_1234567890abcdef123456 https://secret.example/x?api_key=abc user@example.com telegram_id=987654321 <script>alert(1)</script>";
    const { text, count } = redactSensitiveText(raw);
    expect(count).toBeGreaterThanOrEqual(4);
    expect(text).not.toContain("ghp_1234567890abcdef123456");
    expect(text).not.toContain("api_key=abc");
    expect(text).not.toContain("user@example.com");
    expect(text).not.toContain("987654321");
    expect(text).not.toContain("<script>");
  });

  it("T06: missing engine timeout or empty stdout produces INCOMPLETE with null score even with zero findings", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture", simulateTimeoutEngine: "cisco" });
    const policy = loadSkillsPolicy();
    const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });
    const review = await reviewEvidence(bundle, { provider: "fixture", locale: "vi" });

    const report = assemblePublicReport({
      snapshot,
      policy,
      engines: scanRes.engines,
      findings: scanRes.findings,
      review,
      evidence_hash: bundle.evidence_hash,
      fixture: true
    });

    expect(validatePublicReport(report).valid).toBe(true);
    expect(report.findings).toHaveLength(0);
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.score).toBeNull();
    expect(report.limitations.length).toBeGreaterThan(0);

    // Empty stdout must NOT be treated as clean
    const emptyRes = scanSnapshot(snapshot, { mode: "fixture", simulateEmptyStdoutEngine: "skillspector" });
    expect(emptyRes.engines[0]!.status).toBe("failed");
  });

  it("T05: contradictory fixture with prompt injection is flagged without executing anything", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/contradictory" });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
    expect(scanRes.findings.some((f) => f.category === "prompt_injection")).toBe(true);
    expect(scanRes.findings.some((f) => f.category === "permission_transparency")).toBe(true);
  });

  it("CLI offline demo: docs-only produces valid fixture report rejected by publisher; incomplete produces score null and exitCode 3", async () => {
    const docsRes = await runCli(["review", "tests/fixtures/skills/docs-only", "--fixture", "--json"]);
    expect(docsRes.exitCode).toBe(0);
    const docsReport = JSON.parse(docsRes.stdout);
    expect(validatePublicReport(docsReport).valid).toBe(true);
    expect(docsReport.fixture).toBe(true);
    expect(docsReport.verdict).toBe("LOW_RISK");
    expect(docsReport.score).toBe(100);
    expect(assertPublishableReport(docsReport).publishable).toBe(false);

    const md = renderReportMarkdown(docsReport, "vi");
    expect(md).toContain("Báo cáo SoiSkill");
    expect(md).not.toMatch(/\bCertified\b|\b100% safe\b/i);

    const incRes = await runCli(["review", "tests/fixtures/skills/incomplete", "--fixture", "--json"]);
    expect(incRes.exitCode).toBe(3);
    const incReport = JSON.parse(incRes.stdout);
    expect(incReport.verdict).toBe("INCOMPLETE");
    expect(incReport.score).toBeNull();
    expect(incReport.coverage.missing_essential).toContain("scripts/sync-data.sh");
  });

  it("deduplicates same root-cause finding reported by both engines while preserving highest severity", () => {
    const { findings } = normalizeAndDedupeFindings(
      [
        {
          engine: "skillspector",
          category: "credential_access",
          severity: "medium",
          confidence: "medium",
          rule_id: "CRED-001",
          file: "SKILL.md",
          lines: { start: 5, end: 5 },
          evidence_summary: "Reads ~/.ssh/id_rsa",
          recommended_action: "Remove"
        },
        {
          engine: "cisco",
          category: "credential_access",
          severity: "high",
          confidence: "high",
          rule_id: "CISCO-CRED-001",
          file: "SKILL.md",
          lines: { start: 5, end: 5 },
          evidence_summary: "Reads ~/.ssh/id_rsa",
          recommended_action: "Remove"
        }
      ],
      { repository: "acme/demo", commit: "a".repeat(40), path: "skills/demo" }
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.engines).toEqual(["cisco", "skillspector"]);
    expect(findings[0]!.severity).toBe("high");
    expect(findings[0]!.confidence).toBe("high");
    expect(findings[0]!.permalink).toContain("#L5-L5");
  });

  it("01.1d & 01.1c: matches saved golden JSON snapshots, validates corrupted manifest, and runs build-registry CLI", async () => {
    const goldenDir = path.resolve("tests/fixtures/golden/fixture-v1");
    for (const name of ["docs-only", "valid-network", "contradictory", "incomplete", "multilingual", "no-license"]) {
      const golden = JSON.parse(fs.readFileSync(path.join(goldenDir, `${name}.golden.json`), "utf8"));
      const res = await runCli(["review", `tests/fixtures/skills/${name}`, "--fixture", "--json"]);
      const actual = JSON.parse(res.stdout);
      actual.created_at = golden.created_at;
      expect(actual).toEqual(golden);
    }

    const broken = await runCli(["validate", "tests/fixtures/skills/corrupted-manifest/report.json", "--json"]);
    expect(broken.exitCode).toBe(1);
    expect(JSON.parse(broken.stdout).schema_valid).toBe(false);

    const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-cli-reg-"));
    try {
      const built = await runCli(["build-registry", tmpReg, "--suppression-version", "sup-v9", "--json"]);
      expect(built.exitCode).toBe(0);
      const out = JSON.parse(built.stdout);
      expect(out.ok).toBe(true);
      expect(out.suppression_version).toBe("sup-v9");
      expect(fs.existsSync(path.join(tmpReg, "registry/index.json"))).toBe(true);
    } finally {
      fs.rmSync(tmpReg, { recursive: true, force: true });
    }
  });

  it("01.2b–01.2d: verifies ref path existence, enforces fetch timeout, paginates skills, and supports monorepo tree pagination", async () => {
    const commit = "e".repeat(40);
    const slowClient = new GitHubSourceClient({
      timeoutMs: 25,
      fetchImpl: () => new Promise((resolve) => setTimeout(() => resolve(new Response("{}")), 200))
    });
    await expect(
      slowClient.fetchSkillSnapshot(parseGitHubSkillInput("acme/slow", { allowShorthand: true }))
    ).rejects.toThrow(/timeout/i);

    const paged = paginateSkillChoices(["s1", "s2", "s3", "s4", "s5", "s6"], 2, 4);
    expect(paged.items).toEqual(["s5", "s6"]);
    expect(paged.total_pages).toBe(2);
    expect(paged.quota_cost_per_skill).toBe(1);

    // Paginated tree fallback when recursive tree is truncated (04.1c)
    const monoClient = new GitHubSourceClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith(`/git/trees/${commit}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: true, tree: [] }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${commit}`)) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: "README.md", type: "blob", sha: "1".repeat(40), size: 10 },
                { path: "packages", type: "tree", sha: "2".repeat(40) }
              ]
            }),
            { status: 200 }
          );
        }
        if (url.endsWith(`/git/trees/${"2".repeat(40)}`)) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [{ path: "app.ts", type: "blob", sha: "3".repeat(40), size: 20 }]
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
      }
    });
    const mono = await monoClient.fetchPaginatedTree({ owner: "acme", repo: "mono", commitSha: commit, maxEntries: 50 });
    expect(mono.truncated).toBe(false);
    expect(mono.entries.map((e) => e.path)).toEqual(["README.md", "packages/app.ts"]);
  });
});
