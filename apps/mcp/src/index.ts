import {
  getTargetCommitOrDigest,
  type CoverageSummaryV1,
  type PublicReportV1
} from "@soirepo/contracts";
import { compareSnapshots } from "@soirepo/profile-repository";
import type { RegistryIndex, RegistryLatestPointer } from "@soirepo/registry";
import type { SuppressionEdgeGuard } from "../../site/src/index.js";

export type ReadOnlyMcpToolName =
  | "search_skills"
  | "get_security_report"
  | "check_skill_version"
  | "compare_skill_versions"
  | "get_skill_permissions";

export interface McpToolDescriptor {
  name: ReadOnlyMcpToolName;
  readOnly: true;
  description: string;
}

export interface ReadOnlyMcpDataSource {
  getIndex(): RegistryIndex;
  getReportById(reportId: string): PublicReportV1 | null;
  getScopeHistory(scopeId: string): RegistryLatestPointer[];
  isScopeStale(scopeId: string): boolean;
  suppressionGuard: SuppressionEdgeGuard;
}

export interface McpToolResponse {
  ok: boolean;
  http_status: 200 | 400 | 404 | 410 | 503;
  error?: string;
  data?: unknown;
}

/**
 * 04.3b: Strictly read-only MCP server.
 * Exposes ONLY the 5 lookup tools over sanitized public index/reports.
 * - Includes source_sha, stale, and coverage on every report-bearing response.
 * - Respects SuppressionEdgeGuard (returns 410 on suppressed resources).
 * - Never injects auto-install instructions or exposes write/job-creation tools.
 */
export class ReadOnlyMcpServer {
  constructor(private readonly ds: ReadOnlyMcpDataSource) {}

  listTools(): McpToolDescriptor[] {
    return [
      {
        name: "search_skills",
        readOnly: true,
        description: "Search sanitized public SoiRepo registry entries."
      },
      {
        name: "get_security_report",
        readOnly: true,
        description: "Fetch a sanitized PublicReportV1 by report_id with source_sha, stale, and coverage."
      },
      {
        name: "check_skill_version",
        readOnly: true,
        description: "Check whether a given commit/digest matches the latest reviewed version for a scope."
      },
      {
        name: "compare_skill_versions",
        readOnly: true,
        description: "Compare two reviewed reports for license, findings, permission, and coverage deltas."
      },
      {
        name: "get_skill_permissions",
        readOnly: true,
        description: "Return inferred permissions and coverage for a reviewed report without install instructions."
      }
    ];
  }

  private checkSuppression(params: {
    routePath: string;
    reportId?: string;
    scopeId?: string;
    repository?: string;
  }): McpToolResponse | null {
    if (!this.ds.suppressionGuard) {
      return { ok: false, http_status: 503, error: "SUPPRESSION_GUARD_UNCONFIGURED_FAIL_CLOSED" };
    }
    const idx = this.ds.getIndex();
    const res = this.ds.suppressionGuard.checkRequest({
      routePath: params.routePath,
      buildSuppressionVersion: idx.suppression_version,
      reportId: params.reportId,
      scopeId: params.scopeId,
      repository: params.repository
    });
    if (res.http_status !== 200) {
      return { ok: false, http_status: res.http_status, error: res.reason };
    }
    return null;
  }

  private checkReportSuppression(report: PublicReportV1): McpToolResponse | null {
    const scopeId = report.target.scope_id;
    const repository =
      report.target.type === "package"
        ? `${report.target.ecosystem}:${report.target.canonical_name}`
        : report.target.repository;
    return this.checkSuppression({
      routePath: `/api/v1/reports/${report.report_id}.json`,
      reportId: report.report_id,
      scopeId,
      repository
    });
  }

  callTool(name: string, args: Record<string, unknown>): McpToolResponse {
    switch (name) {
      case "search_skills": {
        const sup = this.checkSuppression({ routePath: "/api/v1/skills.json" });
        if (sup) return sup;
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const idx = this.ds.getIndex();
        const matches = idx.scopes
          .filter(
            (s) =>
              !query ||
              s.repository.toLowerCase().includes(query) ||
              s.path.toLowerCase().includes(query) ||
              s.scope_id.toLowerCase().includes(query)
          )
          .slice(0, 25)
          .map((s) => ({
            scope_id: s.scope_id,
            kind: s.kind ?? "skill",
            repository: s.repository,
            path: s.path,
            report_id: s.report_id,
            source_sha: s.commit,
            verdict: s.verdict,
            score: s.score,
            stale: this.ds.isScopeStale(s.scope_id),
            coverage_complete: s.complete
          }));
        return { ok: true, http_status: 200, data: { total: matches.length, items: matches } };
      }

      case "get_security_report": {
        const reportId = typeof args.report_id === "string" ? args.report_id : "";
        if (!reportId) return { ok: false, http_status: 400, error: "MISSING_REPORT_ID" };
        const sup = this.checkSuppression({ routePath: `/api/v1/reports/${reportId}.json`, reportId });
        if (sup) return sup;
        const report = this.ds.getReportById(reportId);
        if (!report) return { ok: false, http_status: 404, error: "REPORT_NOT_FOUND" };
        const fullSup = this.checkReportSuppression(report);
        if (fullSup) return fullSup;
        const scopeId = report.target.scope_id ?? "";
        return {
          ok: true,
          http_status: 200,
          data: {
            report_id: report.report_id,
            source_sha: getTargetCommitOrDigest(report.target),
            stale: scopeId ? this.ds.isScopeStale(scopeId) : true,
            coverage: report.coverage,
            verdict: report.verdict,
            score: report.score,
            policy: report.policy,
            license: report.license,
            findings: report.findings,
            limitations: report.limitations
          }
        };
      }

      case "check_skill_version": {
        const scopeId = typeof args.scope_id === "string" ? args.scope_id : "";
        const commit = typeof args.commit === "string" ? args.commit : "";
        if (!scopeId || !commit) {
          return { ok: false, http_status: 400, error: "MISSING_SCOPE_ID_OR_COMMIT" };
        }
        const sup = this.checkSuppression({ routePath: `/api/v1/targets/${scopeId}/history.json`, scopeId });
        if (sup) return sup;
        const history = this.ds.getScopeHistory(scopeId);
        if (history.length === 0) return { ok: false, http_status: 404, error: "SCOPE_NOT_FOUND" };
        const latest = history[0]!;
        const repoSup = this.checkSuppression({
          routePath: `/api/v1/targets/${scopeId}/history.json`,
          reportId: latest.report_id,
          scopeId,
          repository: latest.repository
        });
        if (repoSup) return repoSup;
        const matched = history.find((h) => h.commit === commit) ?? null;
        return {
          ok: true,
          http_status: 200,
          data: {
            scope_id: scopeId,
            requested_sha: commit,
            latest_sha: latest.commit,
            matches_latest: latest.commit === commit,
            reviewed: matched !== null,
            stale: this.ds.isScopeStale(scopeId) || latest.commit !== commit,
            coverage: { complete: matched?.complete ?? false }
          }
        };
      }

      case "compare_skill_versions": {
        const baseId = typeof args.base_report_id === "string" ? args.base_report_id : "";
        const headId = typeof args.head_report_id === "string" ? args.head_report_id : "";
        if (!baseId || !headId) {
          return { ok: false, http_status: 400, error: "MISSING_REPORT_IDS" };
        }
        const supBase = this.checkSuppression({ routePath: `/api/v1/reports/${baseId}.json`, reportId: baseId });
        if (supBase) return supBase;
        const supHead = this.checkSuppression({ routePath: `/api/v1/reports/${headId}.json`, reportId: headId });
        if (supHead) return supHead;

        const base = this.ds.getReportById(baseId);
        const head = this.ds.getReportById(headId);
        if (!base || !head) return { ok: false, http_status: 404, error: "REPORT_NOT_FOUND" };
        const fullSupBase = this.checkReportSuppression(base);
        if (fullSupBase) return fullSupBase;
        const fullSupHead = this.checkReportSuppression(head);
        if (fullSupHead) return fullSupHead;

        const diff = compareSnapshots({ base: { report: base }, head: { report: head } });
        return {
          ok: true,
          http_status: 200,
          data: {
            base_source_sha: getTargetCommitOrDigest(base.target),
            head_source_sha: getTargetCommitOrDigest(head.target),
            stale: head.target.scope_id ? this.ds.isScopeStale(head.target.scope_id) : true,
            coverage: { base: base.coverage, head: head.coverage },
            comparison: diff
          }
        };
      }

      case "get_skill_permissions": {
        const reportId = typeof args.report_id === "string" ? args.report_id : "";
        if (!reportId) return { ok: false, http_status: 400, error: "MISSING_REPORT_ID" };
        const sup = this.checkSuppression({ routePath: `/api/v1/reports/${reportId}.json`, reportId });
        if (sup) return sup;
        const report = this.ds.getReportById(reportId);
        if (!report) return { ok: false, http_status: 404, error: "REPORT_NOT_FOUND" };
        const fullSup = this.checkReportSuppression(report);
        if (fullSup) return fullSup;
        const coverage: CoverageSummaryV1 = report.coverage;
        return {
          ok: true,
          http_status: 200,
          data: {
            report_id: report.report_id,
            source_sha: getTargetCommitOrDigest(report.target),
            stale: report.target.scope_id ? this.ds.isScopeStale(report.target.scope_id) : true,
            coverage,
            inferred_permissions: report.review.inferred_permissions ?? [],
            note: "Static observation only; no auto-install instruction is provided."
          }
        };
      }

      default:
        return { ok: false, http_status: 400, error: `UNSUPPORTED_OR_FORBIDDEN_TOOL:${name}` };
    }
  }
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * 04.3b: JSON-RPC 2.0 protocol dispatcher for stdio and HTTP MCP transports.
 * Strictly read-only: supports initialize, tools/list, and tools/call for the 5 lookup tools only.
 */
export function handleMcpJsonRpc(server: ReadOnlyMcpServer, req: JsonRpcRequest): JsonRpcResponse {
  const id = req.id ?? null;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid JSON-RPC request" } };
  }
  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "soirepo-readonly-mcp", version: "0.1.0" }
      }
    };
  }
  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: server.listTools().map((t) => ({
          name: t.name,
          description: t.description,
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
        }))
      }
    };
  }
  if (req.method === "tools/call") {
    const name = typeof req.params?.name === "string" ? req.params.name : "";
    const args =
      req.params?.arguments && typeof req.params.arguments === "object"
        ? (req.params.arguments as Record<string, unknown>)
        : {};
    const out = server.callTool(name, args);
    if (!out.ok) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000 - out.http_status, message: out.error ?? "TOOL_ERROR", data: { http_status: out.http_status } }
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: JSON.stringify(out.data) }], structuredContent: out.data }
    };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } };
}

export function processMcpStdioLine(server: ReadOnlyMcpServer, line: string): string {
  try {
    const parsed = JSON.parse(line) as JsonRpcRequest;
    return JSON.stringify(handleMcpJsonRpc(server, parsed));
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
}

export function createMcpHttpFetchHandler(server: ReadOnlyMcpServer, options: { maxBodyBytes?: number } = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "METHOD_NOT_ALLOWED" }), {
        status: 405,
        headers: { "Content-Type": "application/json" }
      });
    }
    const contentLength = request.headers.get("content-length");
    if (contentLength && Number(contentLength) > maxBodyBytes) {
      return new Response(JSON.stringify({ error: "PAYLOAD_TOO_LARGE" }), {
        status: 413,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }
    let raw = "";
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBodyBytes) {
            await reader.cancel();
            return new Response(JSON.stringify({ error: "PAYLOAD_TOO_LARGE" }), {
              status: 413,
              headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
            });
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      raw = Buffer.concat(chunks).toString("utf8");
    }
    const out = processMcpStdioLine(server, raw);
    return new Response(out, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
    });
  };
}
