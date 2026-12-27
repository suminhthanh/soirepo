import {
  canonicalSerialize,
  sha256Hex,
  validatePublicReport,
  type PackageEcosystem,
  type PackageTargetV1,
  type PublicFindingV1,
  type PublicReportV1,
  type PullRequestTargetV1,
  type RepositoryTargetV1
} from "@soirepo/contracts";
import { computePackageScopeId, computeScopeId, discoverSkillPaths } from "@soirepo/source";

export const REPO_BUDGET_LIMITS = {
  maxTotalBytes: 25 * 1024 * 1024, // 25 MiB (04.1c)
  maxFiles: 1000,
  maxFileBytes: 1 * 1024 * 1024, // 1 MiB
  maxTimeoutSeconds: 600
} as const;

export const ALLOWED_PACKAGE_REGISTRIES: Record<PackageEcosystem, Set<string>> = {
  npm: new Set(["registry.npmjs.org"]),
  pypi: new Set(["pypi.org", "files.pythonhosted.org"]),
  oci: new Set(["ghcr.io", "registry-1.docker.io", "gcr.io"])
};

export type RepoClassificationKind =
  | "skill"
  | "collection"
  | "mcp"
  | "plugin"
  | "repository"
  | "hybrid";

export interface ClassificationResult {
  kind: RepoClassificationKind;
  confidence: "high" | "medium" | "low";
  skill_paths: string[];
  has_mcp_manifest: boolean;
  has_plugin_manifest: boolean;
  has_codebase: boolean;
  require_scope_selection: boolean;
  fallback_mode?: "read_only_summary";
  choices: Array<{
    id: "whole_repo" | "select_skills" | "mcp_profile" | "plugin_profile";
    label_vi: string;
    label_en: string;
    quota_cost: number;
    note: string;
  }>;
}

/**
 * 04.1a: Classify a repository tree into skill, collection, mcp, plugin, repository, or hybrid.
 * Hybrid repos expose both "Cả repo" and "Chọn skill" with clear separate quota costs.
 * Low-confidence classifications fall back to scope selection + read-only summary.
 */
export function classifyRepositoryTree(treePaths: string[]): ClassificationResult {
  const normalized = treePaths.map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
  const skillPaths = discoverSkillPaths(normalized);
  const hasMcp = normalized.some(
    (p) =>
      /(^|\/)(mcp\.json|mcp-server\.json|smithery\.yaml)$/i.test(p) ||
      /(^|\/)src\/.*mcp.*\.(ts|js|py)$/i.test(p)
  );
  const hasPlugin = normalized.some(
    (p) =>
      /(^|\/)\.cursorrules$/i.test(p) ||
      /(^|\/)\.cursor\/rules\//i.test(p) ||
      /(^|\/)\.claude-plugin\/plugin\.json$/i.test(p) ||
      /(^|\/)\.codex\/plugin\.json$/i.test(p)
  );
  const hasCodebase = normalized.some(
    (p) =>
      /^(package\.json|pyproject\.toml|go\.mod|Cargo\.toml|Dockerfile|src\/|apps\/|cmd\/)/i.test(p)
  );

  if (normalized.length === 0) {
    return {
      kind: "repository",
      confidence: "low",
      skill_paths: [],
      has_mcp_manifest: false,
      has_plugin_manifest: false,
      has_codebase: false,
      require_scope_selection: true,
      fallback_mode: "read_only_summary",
      choices: [
        {
          id: "whole_repo",
          label_vi: "Tóm tắt chỉ đọc (chưa rõ phạm vi)",
          label_en: "Read-only summary (scope unclear)",
          quota_cost: 1,
          note: "Low-confidence classification; select explicit scope before deep review."
        }
      ]
    };
  }

  // Hybrid: repo has codebase/MCP/plugin AND skills
  if (skillPaths.length > 0 && (hasCodebase || hasMcp || hasPlugin)) {
    return {
      kind: "hybrid",
      confidence: "high",
      skill_paths: skillPaths,
      has_mcp_manifest: hasMcp,
      has_plugin_manifest: hasPlugin,
      has_codebase: hasCodebase,
      require_scope_selection: true,
      choices: [
        {
          id: "whole_repo",
          label_vi: "Cả repo (tổng quan)",
          label_en: "Whole repo (overview)",
          quota_cost: 1,
          note: "1 lượt cho profile tổng quan toàn repo; không tự chạy phân tích sâu từng skill."
        },
        {
          id: "select_skills",
          label_vi: `Chọn skill (${skillPaths.length} skill)`,
          label_en: `Select skills (${skillPaths.length} skills)`,
          quota_cost: 1,
          note: "Mỗi skill chọn thêm tính 1 lượt riêng sau khi xác nhận."
        }
      ]
    };
  }

  if (skillPaths.length > 1) {
    return {
      kind: "collection",
      confidence: "high",
      skill_paths: skillPaths,
      has_mcp_manifest: false,
      has_plugin_manifest: false,
      has_codebase: false,
      require_scope_selection: true,
      choices: [
        {
          id: "select_skills",
          label_vi: `Chọn skill (${skillPaths.length} skill)`,
          label_en: `Select skills (${skillPaths.length} skills)`,
          quota_cost: 1,
          note: "Mỗi skill là một đơn vị review độc lập."
        }
      ]
    };
  }

  if (skillPaths.length === 1) {
    return {
      kind: "skill",
      confidence: "high",
      skill_paths: skillPaths,
      has_mcp_manifest: false,
      has_plugin_manifest: false,
      has_codebase: false,
      require_scope_selection: false,
      choices: []
    };
  }

  if (hasMcp) {
    return {
      kind: "mcp",
      confidence: "high",
      skill_paths: [],
      has_mcp_manifest: true,
      has_plugin_manifest: hasPlugin,
      has_codebase: hasCodebase,
      require_scope_selection: false,
      choices: [
        {
          id: "mcp_profile",
          label_vi: "Phân tích MCP (tĩnh)",
          label_en: "MCP static profile",
          quota_cost: 1,
          note: "Chỉ đọc khai báo tĩnh, không khởi chạy MCP server."
        }
      ]
    };
  }

  if (hasPlugin) {
    return {
      kind: "plugin",
      confidence: "high",
      skill_paths: [],
      has_mcp_manifest: false,
      has_plugin_manifest: true,
      has_codebase: hasCodebase,
      require_scope_selection: false,
      choices: [
        {
          id: "plugin_profile",
          label_vi: "Phân tích Plugin / Rules",
          label_en: "Plugin / Rules profile",
          quota_cost: 1,
          note: "Chưa hiệu chỉnh điểm (score = null)."
        }
      ]
    };
  }

  const hasRecognizableFiles = hasCodebase || normalized.some((p) => /^README/i.test(p));
  return {
    kind: "repository",
    confidence: hasRecognizableFiles ? "high" : "low",
    skill_paths: [],
    has_mcp_manifest: false,
    has_plugin_manifest: false,
    has_codebase: hasCodebase,
    require_scope_selection: !hasRecognizableFiles,
    ...(!hasRecognizableFiles ? { fallback_mode: "read_only_summary" as const } : {}),
    choices: [
      {
        id: "whole_repo",
        label_vi: "Cả repo",
        label_en: "Whole repository",
        quota_cost: 1,
        note: "Phân tích tổng quan tĩnh, không chạy build/test nguồn."
      }
    ]
  };
}

export interface RepoFileInput {
  path: string;
  size: number;
  content?: string;
}

export interface RepoAnalysisInput {
  domain_id?: string;
  repository_id: string;
  repository: string;
  commit: string;
  path?: string;
  visibility: "public" | "private";
  github_spdx?: string | null;
  tree_truncated?: boolean;
  total_known_files?: number;
  files: RepoFileInput[];
  fixture?: boolean;
  created_at?: string;
}

export interface EvidenceStatement {
  claim: string;
  kind: "author_described" | "static_observed" | "unverified_runtime";
  source_ref: string; // e.g. file:line@sha or github_metadata@sha
}

export interface RepoAnalysisOutput {
  report: PublicReportV1;
  inventory: {
    total_known: number | null;
    inspected: number;
    skipped_by_reason: Record<string, number>;
    bytes: number;
    scope: string;
    languages: Record<string, number>;
    license_detection: {
      spdx: string;
      nested_licenses: string[];
      has_notice: boolean;
      conflicting: boolean;
      needs_original_verification: boolean;
    };
    architecture_mermaid: string;
    statements: EvidenceStatement[];
  };
}

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".mjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".md": "Markdown",
  ".yml": "YAML",
  ".yaml": "YAML",
  ".json": "JSON",
  ".sh": "Shell"
};

function detectLanguage(filePath: string): string | null {
  if (filePath.endsWith("Dockerfile")) return "Dockerfile";
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return null;
  return EXT_TO_LANG[filePath.slice(dot).toLowerCase()] ?? null;
}

function detectSpdxFromText(content: string): string | null {
  if (/Apache License\s+Version 2\.0/i.test(content)) return "Apache-2.0";
  if (/MIT License|Permission is hereby granted, free of charge/i.test(content)) return "MIT";
  if (/GNU GENERAL PUBLIC LICENSE\s+Version 3/i.test(content)) return "GPL-3.0-only";
  if (/BSD 3-Clause/i.test(content)) return "BSD-3-Clause";
  return null;
}

function assertValidSnapshotFile(file: RepoFileInput, seenPaths: Set<string>): void {
  if (!file.path || file.path.startsWith("/") || file.path.includes("\\") || /[\u0000-\u001f\u007f]/.test(file.path)) {
    throw new Error(`INVALID_SNAPSHOT_FILE_PATH:${file.path}`);
  }
  const segments = file.path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`PATH_TRAVERSAL_IN_SNAPSHOT:${file.path}`);
  }
  const normKey = file.path.toLowerCase();
  if (seenPaths.has(normKey)) {
    throw new Error(`DUPLICATE_SNAPSHOT_FILE_PATH:${file.path}`);
  }
  seenPaths.add(normKey);
  if (!Number.isInteger(file.size) || file.size < 0) {
    throw new Error(`INVALID_SNAPSHOT_FILE_SIZE:${file.path}`);
  }
  if (file.content !== undefined) {
    const actualBytes = Buffer.byteLength(file.content, "utf8");
    if (actualBytes !== file.size) {
      throw new Error(`SNAPSHOT_FILE_SIZE_MISMATCH:${file.path}`);
    }
  }
}

/**
 * 04.1b–04.1d: Static repository inventory, budget enforcement, license/language analysis,
 * and evidence-backed summary (distinguishing author_described vs static_observed vs unverified_runtime).
 */
export function analyzeRepositorySnapshot(input: RepoAnalysisInput): RepoAnalysisOutput {
  if (input.visibility !== "public" && (!input.domain_id || input.domain_id === "public")) {
    throw new Error("PRIVATE_REPO_DENIED_IN_PUBLIC_DOMAIN");
  }
  if (!/^[a-f0-9]{40}$/.test(input.commit)) {
    throw new Error("UNPINNED_COMMIT_REJECTED");
  }
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(input.repository)) {
    throw new Error("INVALID_REPOSITORY_NAME");
  }
  const seenPaths = new Set<string>();
  for (const f of input.files) {
    assertValidSnapshotFile(f, seenPaths);
  }

  const domainId = input.domain_id ?? "public";
  const scopePath = input.path ?? ".";
  const scopeId = computeScopeId({
    domain_id: domainId,
    provider: "github",
    repository_id: input.repository_id,
    kind: "repository",
    path: scopePath
  });

  const skippedByReason: Record<string, number> = {};
  const inspectedFiles: RepoFileInput[] = [];
  const languages: Record<string, number> = {};
  let totalBytes = 0;

  const sorted = [...input.files].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const f of sorted) {
    if (inspectedFiles.length >= REPO_BUDGET_LIMITS.maxFiles) {
      skippedByReason["max_files_budget"] = (skippedByReason["max_files_budget"] ?? 0) + 1;
      continue;
    }
    if (f.size > REPO_BUDGET_LIMITS.maxFileBytes) {
      skippedByReason["file_too_large"] = (skippedByReason["file_too_large"] ?? 0) + 1;
      continue;
    }
    if (totalBytes + f.size > REPO_BUDGET_LIMITS.maxTotalBytes) {
      skippedByReason["max_total_bytes_budget"] = (skippedByReason["max_total_bytes_budget"] ?? 0) + 1;
      continue;
    }
    totalBytes += f.size;
    inspectedFiles.push(f);
    const lang = detectLanguage(f.path);
    if (lang) languages[lang] = (languages[lang] ?? 0) + f.size;
  }

  // License inspection (04.1b: Licensee/SPDX model, nested LICENSE, NOTICE, conflicts)
  const licenseFiles = inspectedFiles.filter((f) => /(^|\/)LICENSE(\..+)?$/i.test(f.path));
  const nestedLicenses = licenseFiles.filter((f) => f.path.includes("/")).map((f) => f.path);
  const hasNotice = inspectedFiles.some((f) => /(^|\/)NOTICE(\..+)?$/i.test(f.path));
  const detectedSpdxSet = new Set<string>();
  if (input.github_spdx && input.github_spdx !== "NOASSERTION") {
    detectedSpdxSet.add(input.github_spdx);
  }
  for (const lf of licenseFiles) {
    const inferred = lf.content ? detectSpdxFromText(lf.content) : null;
    if (inferred) detectedSpdxSet.add(inferred);
  }
  const conflicting = detectedSpdxSet.size > 1;
  const spdx = conflicting
    ? "NOASSERTION"
    : [...detectedSpdxSet][0] ?? input.github_spdx ?? "NOASSERTION";

  // Findings & evidence statements (04.1d)
  const findings: PublicFindingV1[] = [];
  const statements: EvidenceStatement[] = [];
  const components: string[] = [];

  for (const f of inspectedFiles) {
    const ref = `${f.path}:1@${input.commit.slice(0, 12)}`;
    if (/^README/i.test(f.path)) {
      const firstLine = (f.content ?? "").split("\n").find((l) => l.trim().length > 0) ?? "README";
      statements.push({
        claim: `Author describes project: ${firstLine.replace(/^#+\s*/, "").slice(0, 120)}`,
        kind: "author_described",
        source_ref: ref
      });
    }
    if (f.path === "package.json") {
      components.push("NodeApp[package.json]");
      statements.push({
        claim: "Observed Node.js package manifest (dependencies not installed or executed).",
        kind: "static_observed",
        source_ref: ref
      });
    }
    if (f.path === "Dockerfile") {
      components.push("Container[Dockerfile]");
      statements.push({
        claim: "Observed Dockerfile for self-hosting; runtime resource requirements are unverified.",
        kind: "unverified_runtime",
        source_ref: ref
      });
      if (f.content && /curl\s+[^|\n]+\|\s*(sh|bash)/i.test(f.content)) {
        findings.push({
          finding_id: `f_repo_${sha256Hex(`${f.path}:pipe_sh`).slice(0, 10)}`,
          category: "supply_chain",
          severity: "high",
          confidence: "high",
          rule_id: "REPO_DOCKER_CURL_PIPE_SH",
          file: f.path,
          lines: { start: 1, end: 1 },
          evidence_summary: "Dockerfile downloads and pipes remote script directly into shell.",
          engines: ["repo-inventory"],
          recommended_action: "Pin downloaded artifact checksums instead of piping curl to shell."
        });
      }
    }
    if (f.path.startsWith(".github/workflows/")) {
      components.push("CI[.github/workflows]");
      if (f.content && /pull_request_target/i.test(f.content)) {
        findings.push({
          finding_id: `f_repo_${sha256Hex(`${f.path}:prt`).slice(0, 10)}`,
          category: "command_execution",
          severity: "medium",
          confidence: "medium",
          rule_id: "REPO_WORKFLOW_PULL_REQUEST_TARGET",
          file: f.path,
          lines: { start: 1, end: 1 },
          evidence_summary: "Workflow uses pull_request_target trigger; verify fork checkout isolation.",
          engines: ["repo-inventory"],
          recommended_action: "Ensure untrusted PR head code is never checked out or executed under pull_request_target."
        });
      }
    }
  }

  const skippedCount = Object.values(skippedByReason).reduce((a, b) => a + b, 0);
  const noFilesInspected = inspectedFiles.length === 0;
  const truncated = input.tree_truncated === true || skippedCount > 0 || noFilesInspected;
  const totalCount = input.total_known_files ?? input.files.length;

  const limitations: string[] = [
    "Repository profile (repository-v1) is uncalibrated: score is null and cannot be compared with SoiSkill scores.",
    "Runtime behavior, RAM/CPU sizing, and deployment commands were not executed or verified."
  ];
  if (noFilesInspected) {
    limitations.push("No files were inspected; empty snapshot is marked INCOMPLETE.");
  } else if (truncated) {
    limitations.push(
      `Partial inspection (${inspectedFiles.length}/${totalCount} files, tree_truncated=${input.tree_truncated === true}): whole-repository safety cannot be inferred from a sample.`
    );
  }
  if (conflicting) {
    limitations.push(
      `Conflicting licenses detected (${[...detectedSpdxSet].join(", ")}); manual verification against original LICENSE files required.`
    );
  }

  const uniqueComponents = [...new Set(components)];
  const architectureMermaid =
    uniqueComponents.length > 0
      ? `flowchart LR\n  Repo["${input.repository}"] --> ${uniqueComponents.join("\n  Repo --> ")}`
      : `flowchart LR\n  Repo["${input.repository}"] --> StaticFiles["Static files (${inspectedFiles.length})"]`;

  const target: RepositoryTargetV1 = {
    type: "repository",
    repository_id: input.repository_id,
    repository: input.repository,
    commit: input.commit,
    path: scopePath,
    scope_id: scopeId
  };

  const verdict = truncated ? "INCOMPLETE" : findings.some((f) => f.severity === "high" || f.severity === "critical") ? "REVIEW" : "CAUTION";
  const prefix = input.fixture ? "r_fixture_" : "r_";
  const evidenceHash = sha256Hex(canonicalSerialize({ target, findings, statements }));
  const reportId = `${prefix}${sha256Hex(`${scopeId}:${input.commit}:${evidenceHash}`).slice(0, 16)}`;

  const report: PublicReportV1 = {
    schema_version: "1.0",
    report_id: reportId,
    ...(input.fixture ? { fixture: true } : {}),
    target,
    created_at: input.created_at ?? new Date().toISOString(),
    policy: "repository-v1",
    policy_version: "1.0.0",
    profile_calibrated: false,
    evidence_hash: evidenceHash,
    coverage: {
      total: Math.max(totalCount, inspectedFiles.length + skippedCount),
      checked: inspectedFiles.length,
      skipped: skippedCount + (input.tree_truncated ? Math.max(0, totalCount - inspectedFiles.length - skippedCount) : 0),
      complete: !truncated,
      ...(Object.keys(skippedByReason).length > 0
        ? { skipped_reasons: Object.entries(skippedByReason).map(([k, v]) => `${k}:${v}`) }
        : input.tree_truncated
          ? { skipped_reasons: ["github_tree_truncated"] }
          : {})
    },
    engines: [
      {
        id: "repo-inventory",
        version: input.fixture ? "fixture" : "1.0.0",
        status: truncated ? "partial" : "ok",
        files_considered: totalCount,
        files_checked: inspectedFiles.length,
        files_skipped: skippedCount,
        issue_count: findings.length
      }
    ],
    review: {
      status: "ok",
      locale: "vi",
      model_revision: input.fixture ? "fixture-repo-v1" : "static-inventory-v1",
      summary: `Phân tích tĩnh kho ${input.repository} tại commit ${input.commit.slice(0, 12)} (${inspectedFiles.length} file kiểm tra, license ${spdx}).`,
      evidence_ids: ["ev_meta_scope", "ev_cov_summary", ...findings.map((f) => f.finding_id)],
      limitations
    },
    findings,
    score: null,
    verdict,
    limitations,
    license: {
      spdx,
      redistribution_allowed: false,
      basis: conflicting ? "conflicting_licenses" : "static_licensee_model"
    }
  };

  const check = validatePublicReport(report);
  if (!check.valid) {
    throw new Error(`INVALID_REPO_REPORT: ${check.errors.join("; ")}`);
  }

  return {
    report,
    inventory: {
      total_known: input.total_known_files ?? (input.tree_truncated ? null : input.files.length),
      inspected: inspectedFiles.length,
      skipped_by_reason: skippedByReason,
      bytes: totalBytes,
      scope: scopePath,
      languages,
      license_detection: {
        spdx,
        nested_licenses: nestedLicenses,
        has_notice: hasNotice,
        conflicting,
        needs_original_verification: true
      },
      architecture_mermaid: architectureMermaid,
      statements
    }
  };
}

export interface SnapshotComparisonInput {
  base: {
    report: PublicReportV1;
    egress_hosts?: string[];
    dependencies?: string[];
    permissions?: string[];
    config_keys?: string[];
  };
  head: {
    report: PublicReportV1;
    egress_hosts?: string[];
    dependencies?: string[];
    permissions?: string[];
    config_keys?: string[];
  };
}

export interface SnapshotComparisonResult {
  policy_mismatch: boolean;
  score_comparison_allowed: boolean;
  warning?: string;
  re_evaluation_suggested: boolean;
  two_column_view: {
    base: { policy: string; verdict: string; score: number | null; coverage_complete: boolean };
    head: { policy: string; verdict: string; score: number | null; coverage_complete: boolean };
  };
  license_changed: { from: string; to: string } | null;
  added_egress: string[];
  added_dependencies: string[];
  added_permissions: string[];
  changed_config: string[];
  new_high_or_critical_findings: PublicFindingV1[];
  resolved_findings: PublicFindingV1[];
  coverage_delta: {
    checked_diff: number;
    complete_changed: boolean;
  };
}

/**
 * 04.2a: Compare two pinned snapshots (releases, tags, or PR base vs head).
 * Enforces two-column non-comparable warning when policies differ.
 */
export function compareSnapshots(input: SnapshotComparisonInput): SnapshotComparisonResult {
  const baseR = input.base.report;
  const headR = input.head.report;
  const policyMismatch = baseR.policy !== headR.policy || baseR.policy_version !== headR.policy_version;

  const baseEgress = new Set(input.base.egress_hosts ?? []);
  const addedEgress = (input.head.egress_hosts ?? []).filter((h) => !baseEgress.has(h));

  const baseDeps = new Set(input.base.dependencies ?? []);
  const addedDeps = (input.head.dependencies ?? []).filter((d) => !baseDeps.has(d));

  const basePerms = new Set(input.base.permissions ?? []);
  const addedPerms = (input.head.permissions ?? []).filter((p) => !basePerms.has(p));

  const baseCfg = new Set(input.base.config_keys ?? []);
  const changedConfig = (input.head.config_keys ?? []).filter((c) => !baseCfg.has(c));

  const baseFindingKeys = new Set(baseR.findings.map((f) => `${f.rule_id}:${f.file}`));
  const headFindingKeys = new Set(headR.findings.map((f) => `${f.rule_id}:${f.file}`));

  const newHighOrCritical = headR.findings.filter(
    (f) => (f.severity === "high" || f.severity === "critical") && !baseFindingKeys.has(`${f.rule_id}:${f.file}`)
  );
  const resolvedFindings = baseR.findings.filter((f) => !headFindingKeys.has(`${f.rule_id}:${f.file}`));

  return {
    policy_mismatch: policyMismatch,
    score_comparison_allowed: !policyMismatch && baseR.score !== null && headR.score !== null,
    ...(policyMismatch
      ? {
          warning: `Không so sánh trực tiếp điểm vì khác policy (${baseR.policy} vs ${headR.policy}). Hiển thị hai cột độc lập.`
        }
      : {}),
    re_evaluation_suggested: policyMismatch,
    two_column_view: {
      base: {
        policy: baseR.policy,
        verdict: baseR.verdict,
        score: baseR.score,
        coverage_complete: baseR.coverage.complete
      },
      head: {
        policy: headR.policy,
        verdict: headR.verdict,
        score: headR.score,
        coverage_complete: headR.coverage.complete
      }
    },
    license_changed:
      baseR.license.spdx !== headR.license.spdx
        ? { from: baseR.license.spdx, to: headR.license.spdx }
        : null,
    added_egress: addedEgress,
    added_dependencies: addedDeps,
    added_permissions: addedPerms,
    changed_config: changedConfig,
    new_high_or_critical_findings: newHighOrCritical,
    resolved_findings: resolvedFindings,
    coverage_delta: {
      checked_diff: headR.coverage.checked - baseR.coverage.checked,
      complete_changed: baseR.coverage.complete !== headR.coverage.complete
    }
  };
}

/**
 * 04.2a: Build a read-only PullRequestTargetV1 from public PR metadata & patch diff.
 * Never executes PR code or posts automatic comments.
 */
export function buildPullRequestTarget(params: {
  domain_id?: string;
  repository_id: string;
  repository: string;
  pr_number: number;
  base_commit: string;
  head_commit: string;
  path?: string;
  changed_files: string[];
}): PullRequestTargetV1 {
  const domainId = params.domain_id ?? "public";
  const scopePath = params.path ?? ".";
  const scopeId = computeScopeId({
    domain_id: domainId,
    provider: "github",
    repository_id: params.repository_id,
    kind: "pull_request",
    path: scopePath
  });
  const diffFingerprint = sha256Hex(
    canonicalSerialize({
      base: params.base_commit,
      head: params.head_commit,
      files: [...params.changed_files].sort()
    })
  ).slice(0, 32);

  return {
    type: "pull_request",
    repository_id: params.repository_id,
    repository: params.repository,
    pr_number: params.pr_number,
    base_commit: params.base_commit,
    head_commit: params.head_commit,
    path: scopePath,
    diff_fingerprint: diffFingerprint,
    scope_id: scopeId
  };
}

export interface PackageAnalysisInput {
  domain_id?: string;
  ecosystem: PackageEcosystem;
  registry: string;
  canonical_name: string;
  version: string;
  digest: string;
  spdx?: string;
  layer_bytes?: number;
  max_layer_bytes?: number;
  dependencies?: Array<{ name: string; version: string }>;
  advisories?: Array<{ id: string; severity: "low" | "medium" | "high" | "critical"; summary: string }>;
  advisory_db_synced_at: string;
  scorecard_signals?: { maintained?: boolean; signed_releases?: boolean };
  fixture?: boolean;
  now?: Date;
}

/**
 * 04.2c: Non-executing package analysis (npm, PyPI, OCI) via allowlisted registries,
 * pinned version + digest, Syft inventory + OSV/Grype advisory matching + stale-DB guard.
 */
export function analyzePackageTarget(input: PackageAnalysisInput): PublicReportV1 {
  const allowedRegistries = ALLOWED_PACKAGE_REGISTRIES[input.ecosystem];
  if (!allowedRegistries || !allowedRegistries.has(input.registry.toLowerCase())) {
    throw new Error(`UNALLOWLISTED_PACKAGE_REGISTRY:${input.ecosystem}:${input.registry}`);
  }
  if (!/^(sha256|sha512):[a-f0-9]{32,128}$/.test(input.digest)) {
    throw new Error("MISSING_OR_INVALID_PACKAGE_DIGEST");
  }
  const maxLayerBytes = input.max_layer_bytes ?? 50 * 1024 * 1024;
  if (input.layer_bytes !== undefined && input.layer_bytes > maxLayerBytes) {
    throw new Error("PACKAGE_LAYER_LIMIT_EXCEEDED");
  }

  const now = input.now ?? new Date();
  const dbAgeMs = now.getTime() - new Date(input.advisory_db_synced_at).getTime();
  const dbStale = Number.isNaN(dbAgeMs) || dbAgeMs > 24 * 60 * 60 * 1000;

  const domainId = input.domain_id ?? "public";
  const scopeId = computePackageScopeId({
    domain_id: domainId,
    registry: input.registry,
    ecosystem: input.ecosystem,
    canonical_name: input.canonical_name
  });

  const target: PackageTargetV1 = {
    type: "package",
    ecosystem: input.ecosystem,
    registry: input.registry.toLowerCase(),
    canonical_name: input.canonical_name,
    version: input.version,
    digest: input.digest,
    scope_id: scopeId
  };

  const findings: PublicFindingV1[] = (input.advisories ?? []).map((adv) => ({
    finding_id: `f_pkg_${sha256Hex(`${adv.id}:${input.canonical_name}:${input.version}`).slice(0, 10)}`,
    category: "supply_chain",
    severity: adv.severity,
    confidence: "high",
    rule_id: adv.id,
    file: `${input.ecosystem}:${input.canonical_name}@${input.version}`,
    evidence_summary: adv.summary,
    engines: [input.ecosystem === "oci" ? "grype" : "osv-scanner"],
    recommended_action: "Upgrade to a non-affected pinned version and verify integrity digest."
  }));

  const limitations: string[] = [
    "Package profile (package-v1) is uncalibrated: score is null; manifest/SBOM inspected without executing install hooks or containers."
  ];
  if (dbStale) {
    limitations.push(
      `Advisory database synced at ${input.advisory_db_synced_at} is stale (>24h); results are incomplete.`
    );
  }

  const verdict = dbStale
    ? "INCOMPLETE"
    : findings.some((f) => f.severity === "critical")
      ? "HIGH_RISK"
      : findings.some((f) => f.severity === "high")
        ? "REVIEW"
        : "CAUTION";

  const prefix = input.fixture ? "r_fixture_" : "r_";
  const evidenceHash = sha256Hex(canonicalSerialize({ target, findings, advisory_db_synced_at: input.advisory_db_synced_at }));
  const reportId = `${prefix}${sha256Hex(`${scopeId}:${input.digest}:${evidenceHash}`).slice(0, 16)}`;

  const report: PublicReportV1 = {
    schema_version: "1.0",
    report_id: reportId,
    ...(input.fixture ? { fixture: true } : {}),
    target,
    created_at: now.toISOString(),
    policy: "package-v1",
    policy_version: "1.0.0",
    profile_calibrated: false,
    evidence_hash: evidenceHash,
    coverage: {
      total: Math.max(1, (input.dependencies?.length ?? 0) + 1),
      checked: Math.max(1, (input.dependencies?.length ?? 0) + 1),
      skipped: 0,
      complete: !dbStale,
      ...(dbStale ? { skipped_reasons: ["advisory_db_stale"] } : {})
    },
    engines: [
      {
        id: "syft",
        version: input.fixture ? "fixture" : "1.0.0",
        status: "ok",
        issue_count: 0
      },
      {
        id: input.ecosystem === "oci" ? "grype" : "osv-scanner",
        version: input.fixture ? "fixture" : "1.0.0",
        status: dbStale ? "partial" : "ok",
        issue_count: findings.length,
        ...(dbStale ? { reasons: [`advisory_db_stale:${input.advisory_db_synced_at}`] } : {})
      },
      ...(input.scorecard_signals
        ? [
            {
              id: "scorecard" as const,
              version: input.fixture ? "fixture" : "1.0.0",
              status: "ok" as const,
              issue_count: 0
            }
          ]
        : [])
    ],
    review: {
      status: "ok",
      locale: "vi",
      model_revision: input.fixture ? "fixture-pkg-v1" : "static-sbom-v1",
      summary: `Kiểm tra tĩnh gói ${input.ecosystem}:${input.canonical_name}@${input.version} (${findings.length} advisory).`,
      evidence_ids: ["ev_meta_scope", "ev_cov_summary", ...findings.map((f) => f.finding_id)],
      limitations
    },
    findings,
    score: null,
    verdict,
    limitations,
    license: {
      spdx: input.spdx ?? "NOASSERTION",
      redistribution_allowed: false
    }
  };

  const check = validatePublicReport(report);
  if (!check.valid) {
    throw new Error(`INVALID_PACKAGE_REPORT: ${check.errors.join("; ")}`);
  }
  return report;
}
