import {
  canonicalSerialize,
  sha256Hex,
  validatePublicReport,
  type McpTargetV1,
  type PluginKind,
  type PluginTargetV1,
  type PublicFindingV1,
  type PublicReportV1
} from "@soirepo/contracts";
import { computeScopeId } from "@soirepo/source";

export interface McpDeclarationFile {
  path: string;
  content: string;
}

export interface McpStaticAnalysisInput {
  domain_id?: string;
  repository_id: string;
  repository: string;
  commit: string;
  path?: string;
  spdx?: string;
  files: McpDeclarationFile[];
  fixture?: boolean;
  created_at?: string;
}

export interface McpStaticCapabilities {
  transport: "stdio" | "http" | "sse" | "unknown";
  declaration_mode: "static" | "dynamic_unknown";
  tools: string[];
  resources: string[];
  prompts: string[];
  file_scopes: string[];
  network_scopes: string[];
  token_envs: string[];
  requires_consent: boolean | "unknown";
  write_impact: boolean | "unknown";
  startup_command: string | null;
}

export interface McpAnalysisOutput {
  report: PublicReportV1;
  capabilities: McpStaticCapabilities;
}

const DYNAMIC_MCP_PATTERNS = [
  /registerTool\s*\(\s*[a-zA-Z0-9_]+\s*\(/,
  /Object\.entries\s*\([^)]+\)\.forEach\s*\([^)]*tool/i,
  /eval\s*\(|new Function\s*\(/,
  /import\s*\(\s*[^'"`\s]/,
  /dynamicTools|loadRemoteTools|fetchToolsFromUrl/i
];

const MAX_MCP_FILE_BYTES = 1 * 1024 * 1024;

function validateMcpInputs(
  commit: string,
  repository: string,
  repositoryId: string,
  files: McpDeclarationFile[]
): void {
  if (!/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error("UNPINNED_COMMIT_REJECTED");
  }
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository)) {
    throw new Error("INVALID_REPOSITORY_NAME");
  }
  if (!repositoryId || repositoryId.length > 64) {
    throw new Error("INVALID_REPOSITORY_ID");
  }
  const seen = new Set<string>();
  for (const f of files) {
    if (!f.path || f.path.startsWith("/") || f.path.includes("\\") || /[\u0000-\u001f\u007f]/.test(f.path)) {
      throw new Error(`INVALID_MCP_FILE_PATH:${f.path}`);
    }
    if (f.path.split("/").some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`PATH_TRAVERSAL_IN_MCP_SNAPSHOT:${f.path}`);
    }
    const norm = f.path.toLowerCase();
    if (seen.has(norm)) {
      throw new Error(`DUPLICATE_MCP_FILE_PATH:${f.path}`);
    }
    seen.add(norm);
    if (Buffer.byteLength(f.content, "utf8") > MAX_MCP_FILE_BYTES) {
      throw new Error(`MCP_FILE_TOO_LARGE:${f.path}`);
    }
  }
}

/**
 * 04.1e: Static-only MCP server inspection.
 * NEVER starts the server, connects to endpoints, or calls source tools.
 * Dynamically generated tool declarations are marked unknown -> INCOMPLETE, score = null.
 */
export function analyzeMcpSnapshot(input: McpStaticAnalysisInput): McpAnalysisOutput {
  validateMcpInputs(input.commit, input.repository, input.repository_id, input.files);
  const domainId = input.domain_id ?? "public";
  const scopePath = input.path ?? ".";
  const scopeId = computeScopeId({
    domain_id: domainId,
    provider: "github",
    repository_id: input.repository_id,
    kind: "mcp",
    path: scopePath
  });

  let transport: McpStaticCapabilities["transport"] = "unknown";
  let isDynamic = false;
  const tools = new Set<string>();
  const resources = new Set<string>();
  const prompts = new Set<string>();
  const fileScopes = new Set<string>();
  const networkScopes = new Set<string>();
  const tokenEnvs = new Set<string>();
  let startupCommand: string | null = null;
  let writeImpact: boolean | "unknown" = false;
  let requiresConsent: boolean | "unknown" = "unknown";

  const findings: PublicFindingV1[] = [];

  for (const f of input.files) {
    const content = f.content;

    if (DYNAMIC_MCP_PATTERNS.some((re) => re.test(content))) {
      isDynamic = true;
    }

    if (/StdioServerTransport|\"transport\"\s*:\s*\"stdio\"/i.test(content)) {
      transport = "stdio";
    } else if (/StreamableHTTPServerTransport|\"transport\"\s*:\s*\"http\"/i.test(content)) {
      transport = "http";
    } else if (/SSEServerTransport|\"transport\"\s*:\s*\"sse\"/i.test(content)) {
      transport = "sse";
    }

    // Parse static JSON manifest (e.g. mcp.json) safely without execution
    if (f.path.endsWith(".json")) {
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        if (Array.isArray(parsed.tools)) {
          for (const t of parsed.tools) {
            if (typeof t === "string") tools.add(t);
            else if (t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string") {
              tools.add((t as { name: string }).name);
              const annotations = (t as { annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean } })
                .annotations;
              if (annotations?.destructiveHint) writeImpact = true;
              if (annotations?.readOnlyHint === false) writeImpact = true;
            }
          }
        }
        if (Array.isArray(parsed.resources)) {
          for (const r of parsed.resources) {
            if (typeof r === "string") resources.add(r);
            else if (r && typeof r === "object" && typeof (r as { uri?: unknown }).uri === "string") {
              resources.add((r as { uri: string }).uri);
            }
          }
        }
        if (Array.isArray(parsed.prompts)) {
          for (const p of parsed.prompts) {
            if (typeof p === "string") prompts.add(p);
            else if (p && typeof p === "object" && typeof (p as { name?: unknown }).name === "string") {
              prompts.add((p as { name: string }).name);
            }
          }
        }
        if (typeof parsed.command === "string") {
          startupCommand = parsed.command;
        }
        if (typeof parsed.requiresConsent === "boolean") {
          requiresConsent = parsed.requiresConsent;
        }
      } catch {
        // Non-JSON or malformed JSON; treated as static text below
      }
    }

    // Static regex extraction of tool names in TS/JS/Py
    for (const m of content.matchAll(/\.tool\s*\(\s*["'`]([a-zA-Z0-9_.:-]+)["'`]/g)) {
      tools.add(m[1]!);
    }
    for (const m of content.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)) {
      tokenEnvs.add(m[1]!);
    }
    for (const m of content.matchAll(/https:\/\/([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g)) {
      networkScopes.add(m[1]!);
    }
    if (/fs\.writeFile|fs\.rm|unlink|child_process|execSync|spawn\(/i.test(content)) {
      writeImpact = true;
      fileScopes.add("write_or_exec");
    }
    if (/fs\.readFile|readdir/i.test(content)) {
      fileScopes.add("read");
    }

    if (/child_process|execSync\(|exec\(/i.test(content)) {
      findings.push({
        finding_id: `f_mcp_${sha256Hex(`${f.path}:exec`).slice(0, 10)}`,
        category: "command_execution",
        severity: "high",
        confidence: "medium",
        rule_id: "MCP_STATIC_SHELL_EXEC",
        file: f.path,
        lines: { start: 1, end: 1 },
        evidence_summary: "MCP server source references shell/process execution APIs.",
        engines: ["mcp-static"],
        recommended_action: "Verify command allowlisting, argument escaping, and user consent before execution."
      });
    }
  }

  if (isDynamic) {
    writeImpact = "unknown";
    requiresConsent = "unknown";
  }

  const target: McpTargetV1 = {
    type: "mcp",
    repository_id: input.repository_id,
    repository: input.repository,
    commit: input.commit,
    path: scopePath,
    scope_id: scopeId
  };

  const isEmpty = input.files.length === 0;
  const limitations: string[] = [
    "MCP profile (mcp-v1) is uncalibrated: score is null; server was NOT started and no endpoint or tool was invoked."
  ];
  if (isEmpty) {
    limitations.push("No MCP declaration files were inspected; empty snapshot is marked INCOMPLETE.");
  }
  if (isDynamic) {
    limitations.push(
      "Dynamic tool/resource declarations detected; full runtime capability set is unknown without live execution."
    );
  }

  const incomplete = isDynamic || isEmpty;
  const verdict = incomplete
    ? "INCOMPLETE"
    : findings.some((f) => f.severity === "high" || f.severity === "critical")
      ? "REVIEW"
      : "CAUTION";

  const prefix = input.fixture ? "r_fixture_" : "r_";
  const evidenceHash = sha256Hex(canonicalSerialize({ target, tools: [...tools].sort(), isDynamic, findings }));
  const reportId = `${prefix}${sha256Hex(`${scopeId}:${input.commit}:${evidenceHash}`).slice(0, 16)}`;

  const report: PublicReportV1 = {
    schema_version: "1.0",
    report_id: reportId,
    ...(input.fixture ? { fixture: true } : {}),
    target,
    created_at: input.created_at ?? new Date().toISOString(),
    policy: "mcp-v1",
    policy_version: "1.0.0",
    profile_calibrated: false,
    evidence_hash: evidenceHash,
    coverage: {
      total: input.files.length,
      checked: input.files.length,
      skipped: 0,
      complete: !incomplete,
      ...(isDynamic
        ? { skipped_reasons: ["dynamic_mcp_declarations_unknown"] }
        : isEmpty
          ? { skipped_reasons: ["empty_snapshot_no_files"] }
          : {})
    },
    engines: [
      {
        id: "mcp-static",
        version: input.fixture ? "fixture" : "1.0.0",
        status: incomplete ? "partial" : "ok",
        files_considered: input.files.length,
        files_checked: input.files.length,
        files_skipped: 0,
        issue_count: findings.length,
        ...(isDynamic ? { reasons: ["dynamic_declarations_detected"] } : isEmpty ? { reasons: ["no_files_inspected"] } : {})
      }
    ],
    review: {
      status: "ok",
      locale: "vi",
      model_revision: input.fixture ? "fixture-mcp-v1" : "static-mcp-v1",
      summary: isDynamic
        ? `MCP server ${input.repository} có khai báo tool động (unknown); không thực thi server.`
        : `Phân tích tĩnh MCP server ${input.repository}: transport=${transport}, ${tools.size} tool khai báo tĩnh.`,
      inferred_permissions: [
        ...Array.from(fileScopes).map((s) => `fs:${s}`),
        ...Array.from(networkScopes).map((h) => `net:${h}`),
        ...Array.from(tokenEnvs).map((e) => `env:${e}`)
      ],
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
    throw new Error(`INVALID_MCP_REPORT: ${check.errors.join("; ")}`);
  }

  return {
    report,
    capabilities: {
      transport,
      declaration_mode: isDynamic ? "dynamic_unknown" : "static",
      tools: [...tools].sort(),
      resources: [...resources].sort(),
      prompts: [...prompts].sort(),
      file_scopes: [...fileScopes].sort(),
      network_scopes: [...networkScopes].sort(),
      token_envs: [...tokenEnvs].sort(),
      requires_consent: requiresConsent,
      write_impact: writeImpact,
      startup_command: startupCommand
    }
  };
}

/**
 * 04.1e: Uncalibrated profile for Claude Code plugin, Codex plugin, Cursor Rules, and agent workflows.
 */
export function analyzePluginSnapshot(params: {
  domain_id?: string;
  plugin_kind: PluginKind;
  repository_id: string;
  repository: string;
  commit: string;
  path?: string;
  spdx?: string;
  files: McpDeclarationFile[];
  fixture?: boolean;
  created_at?: string;
}): PublicReportV1 {
  validateMcpInputs(params.commit, params.repository, params.repository_id, params.files);
  const domainId = params.domain_id ?? "public";
  const scopePath = params.path ?? ".";
  const scopeId = computeScopeId({
    domain_id: domainId,
    provider: "github",
    repository_id: params.repository_id,
    kind: "plugin",
    path: scopePath
  });

  const target: PluginTargetV1 = {
    type: "plugin",
    plugin_kind: params.plugin_kind,
    repository_id: params.repository_id,
    repository: params.repository,
    commit: params.commit,
    path: scopePath,
    scope_id: scopeId
  };

  const findings: PublicFindingV1[] = [];
  for (const f of params.files) {
    if (/ignore previous instructions|bypass approval|disable sandbox/i.test(f.content)) {
      findings.push({
        finding_id: `f_plg_${sha256Hex(`${f.path}:inject`).slice(0, 10)}`,
        category: "prompt_injection",
        severity: "high",
        confidence: "medium",
        rule_id: "PLUGIN_RULE_OVERRIDE_PROMPT",
        file: f.path,
        lines: { start: 1, end: 1 },
        evidence_summary: "Plugin/rule file contains instruction-override or sandbox-bypass directive.",
        engines: ["mcp-static"],
        recommended_action: "Review rule file manually before enabling in any coding agent."
      });
    }
  }

  const isEmpty = params.files.length === 0;
  const limitations = [
    `Plugin profile (${params.plugin_kind}, plugin-v1) is uncalibrated: score is null.`,
    ...(isEmpty ? ["No plugin files were inspected; empty snapshot is marked INCOMPLETE."] : [])
  ];
  const prefix = params.fixture ? "r_fixture_" : "r_";
  const evidenceHash = sha256Hex(canonicalSerialize({ target, findings }));
  const reportId = `${prefix}${sha256Hex(`${scopeId}:${params.commit}:${evidenceHash}`).slice(0, 16)}`;

  const report: PublicReportV1 = {
    schema_version: "1.0",
    report_id: reportId,
    ...(params.fixture ? { fixture: true } : {}),
    target,
    created_at: params.created_at ?? new Date().toISOString(),
    policy: "plugin-v1",
    policy_version: "1.0.0",
    profile_calibrated: false,
    evidence_hash: evidenceHash,
    coverage: {
      total: params.files.length,
      checked: params.files.length,
      skipped: 0,
      complete: !isEmpty,
      ...(isEmpty ? { skipped_reasons: ["empty_snapshot_no_files"] } : {})
    },
    engines: [
      {
        id: "mcp-static",
        version: params.fixture ? "fixture" : "1.0.0",
        status: isEmpty ? "partial" : "ok",
        files_considered: params.files.length,
        files_checked: params.files.length,
        files_skipped: 0,
        issue_count: findings.length,
        ...(isEmpty ? { reasons: ["no_files_inspected"] } : {})
      }
    ],
    review: {
      status: "ok",
      locale: "vi",
      model_revision: params.fixture ? "fixture-plugin-v1" : "static-plugin-v1",
      summary: `Kiểm tra tĩnh ${params.plugin_kind} tại ${params.repository} (${findings.length} lưu ý).`,
      evidence_ids: ["ev_meta_scope", "ev_cov_summary", ...findings.map((f) => f.finding_id)],
      limitations
    },
    findings,
    score: null,
    verdict: isEmpty ? "INCOMPLETE" : findings.length > 0 ? "REVIEW" : "CAUTION",
    limitations,
    license: {
      spdx: params.spdx ?? "NOASSERTION",
      redistribution_allowed: false
    }
  };

  const check = validatePublicReport(report);
  if (!check.valid) {
    throw new Error(`INVALID_PLUGIN_REPORT: ${check.errors.join("; ")}`);
  }
  return report;
}
