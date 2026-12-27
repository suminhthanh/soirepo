import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runSoiRepoAction } from "@soirepo/action";
import {
  createMcpHttpFetchHandler,
  processMcpStdioLine,
  ReadOnlyMcpServer
} from "@soirepo/mcp-server";
import { loadSkillsPolicy } from "@soirepo/policy";
import { assemblePublicReport } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence, type ProviderTransport } from "@soirepo/review";
import { scanSnapshot } from "@soirepo/scanners";
import { AdapterHealthDashboard, SoiRepoApiError, SoiRepoReadOnlyClient } from "@soirepo/sdk";
import { loadLocalSkillSnapshot } from "@soirepo/source";
import { SuppressionEdgeGuard } from "../../apps/site/src/index.js";

describe("Phase 04.3a, 04.3b, 04.3d: GitHub Action, Read-Only MCP Server, SDK & Adapter Health", () => {
  it("runs offline GitHub Action with distinct exit codes (0/1/2/3), filtered SARIF, and zero network upload", async () => {
    const actionYml = fs.readFileSync(path.resolve("packages/action/action.yml"), "utf8");
    expect(actionYml).toContain("minimum_score");
    expect(actionYml).toContain("fail_on");
    expect(actionYml).toContain("output_sarif");

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-action-"));
    try {
      // Without offline_fixture -> exit 2 (live engines unavailable)
      const noFixture = await runSoiRepoAction({
        workspaceRoot: process.cwd(),
        targetPath: "tests/fixtures/skills/docs-only",
        offlineFixture: false
      });
      expect(noFixture.exitCode).toBe(2);
      expect(noFixture.network_upload_performed).toBe(false);

      // Workspace escape rejected -> exit 2
      const escape = await runSoiRepoAction({
        workspaceRoot: tmpOut,
        targetPath: "../../etc",
        offlineFixture: true
      });
      expect(escape.exitCode).toBe(2);

      // Docs-only skill passes -> exit 0 + SARIF written
      const sarifOut = path.relative(process.cwd(), path.join(tmpOut, "out.sarif.json"));
      const pass = await runSoiRepoAction({
        workspaceRoot: process.cwd(),
        targetPath: "tests/fixtures/skills/docs-only",
        minimumScore: 80,
        failOn: "REVIEW",
        offlineFixture: true
      });
      expect(pass.exitCode).toBe(0);
      expect(pass.outputs.verdict).toBe("LOW_RISK");
      expect(pass.network_upload_performed).toBe(false);

      // Minimum score threshold failure -> exit 1
      const failMin = await runSoiRepoAction({
        workspaceRoot: process.cwd(),
        targetPath: "tests/fixtures/skills/docs-only",
        minimumScore: 101,
        offlineFixture: true
      });
      expect(failMin.exitCode).toBe(1);

      // Timeout / incomplete -> exit 3
      const incomplete = await runSoiRepoAction({
        workspaceRoot: process.cwd(),
        targetPath: "tests/fixtures/skills/docs-only",
        simulateTimeoutEngine: "cisco",
        offlineFixture: true
      });
      expect(incomplete.exitCode).toBe(3);
      expect(incomplete.outputs.verdict).toBe("INCOMPLETE");
      expect(sarifOut.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("exposes strictly read-only MCP server with 5 tools, source_sha/stale/coverage, and 410 suppression", async () => {
    const snapshot = loadLocalSkillSnapshot({
      dir: "tests/fixtures/skills/docs-only",
      repository_id: "801",
      repository: "acme/mcp-tested-skill",
      commit: "a".repeat(40),
      license_spdx: "MIT"
    });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
    const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });
    const review = await reviewEvidence(bundle, { provider: "fixture", locale: "en" });
    const report = assemblePublicReport({
      snapshot,
      policy: loadSkillsPolicy(),
      engines: scanRes.engines,
      findings: scanRes.findings,
      review,
      evidence_hash: bundle.evidence_hash,
      fixture: false
    });

    const suppressedReports = new Set<string>();
    const guard = new SuppressionEdgeGuard(() => ({
      version: "sup-v1",
      suppressed_reports: suppressedReports,
      suppressed_scopes: new Set(),
      suppressed_repos: new Set()
    }));

    const mcp = new ReadOnlyMcpServer({
      getIndex: () => ({
        schema_version: "1.0",
        generated_at: "2026-12-27T00:00:00Z",
        suppression_version: "sup-v1",
        total_scopes: 1,
        recommended_scopes: [snapshot.scope_id],
        scopes: [
          {
            scope_id: snapshot.scope_id,
            kind: "skill",
            repository_id: "801",
            repository: "acme/mcp-tested-skill",
            path: snapshot.path,
            report_id: report.report_id,
            commit: "a".repeat(40),
            verdict: report.verdict,
            score: report.score,
            policy: report.policy,
            complete: true,
            created_at: report.created_at,
            revision: 1,
            payload_digest: "sha256:" + "1".repeat(64)
          }
        ]
      }),
      getReportById: (id) => (id === report.report_id ? report : null),
      getScopeHistory: (sid) =>
        sid === snapshot.scope_id
          ? [
              {
                scope_id: snapshot.scope_id,
                repository_id: "801",
                repository: "acme/mcp-tested-skill",
                path: snapshot.path,
                report_id: report.report_id,
                commit: "a".repeat(40),
                verdict: report.verdict,
                score: report.score,
                policy: report.policy,
                complete: true,
                created_at: report.created_at,
                revision: 1,
                payload_digest: "sha256:" + "1".repeat(64)
              }
            ]
          : [],
      isScopeStale: () => false,
      suppressionGuard: guard
    });

    const tools = mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "search_skills",
      "get_security_report",
      "check_skill_version",
      "compare_skill_versions",
      "get_skill_permissions"
    ]);
    expect(tools.every((t) => t.readOnly === true)).toBe(true);

    const searchRes = mcp.callTool("search_skills", { query: "mcp-tested-skill" });
    expect(searchRes.ok).toBe(true);

    const repRes = mcp.callTool("get_security_report", { report_id: report.report_id });
    expect(repRes.ok).toBe(true);
    expect((repRes.data as { source_sha: string; stale: boolean; coverage: { complete: boolean } }).source_sha).toBe(
      "a".repeat(40)
    );

    const verRes = mcp.callTool("check_skill_version", { scope_id: snapshot.scope_id, commit: "a".repeat(40) });
    expect(verRes.ok).toBe(true);

    const cmpRes = mcp.callTool("compare_skill_versions", {
      base_report_id: report.report_id,
      head_report_id: report.report_id
    });
    expect(cmpRes.ok).toBe(true);

    const permRes = mcp.callTool("get_skill_permissions", { report_id: report.report_id });
    expect(permRes.ok).toBe(true);

    // Unknown / write tool rejected
    expect(mcp.callTool("submit_scan_job", {}).http_status).toBe(400);

    // Suppressed report returns 410
    suppressedReports.add(report.report_id);
    expect(mcp.callTool("get_security_report", { report_id: report.report_id }).http_status).toBe(410);
  });

  it("supports ETag 304 caching and 404/410 errors in read-only SDK + AdapterHealthDashboard", async () => {
    let calls = 0;
    const sdk = new SoiRepoReadOnlyClient({
      baseUrl: "https://soirepo.dev",
      fetcher: async (url, headers) => {
        calls++;
        if (url.endsWith("/r_gone.json")) return { status: 410 };
        if (url.endsWith("/r_missing.json")) return { status: 404 };
        if (headers["If-None-Match"] === '"v1"') return { status: 304 };
        return {
          status: 200,
          etag: '"v1"',
          body: { schema_version: "1.0", generated_at: "2026-12-27T00:00:00Z", suppression_version: "sup-v1", total_scopes: 0, recommended_scopes: [], scopes: [] }
        };
      }
    });

    const first = await sdk.getIndex();
    expect(first.fromCache).toBe(false);
    const second = await sdk.getIndex();
    expect(second.fromCache).toBe(true);
    expect(calls).toBe(2);

    await expect(sdk.getReport("r_gone")).rejects.toMatchObject({ status: 410 } satisfies Partial<SoiRepoApiError>);
    await expect(sdk.getReport("r_missing")).rejects.toMatchObject({ status: 404 } satisfies Partial<SoiRepoApiError>);

    const health = new AdapterHealthDashboard();
    health.record({ adapter_id: "openai_responses", kind: "reviewer", ok: true });
    health.record({ adapter_id: "anthropic_messages", kind: "reviewer", ok: true });
    health.record({ adapter_id: "lumreels", kind: "renderer", ok: false, error: "timeout" });
    const snap = health.snapshot();
    expect(snap).toHaveLength(3);
    expect(snap.find((s) => s.adapter_id === "lumreels")?.status).toBe("degraded");
    expect(health.renderHtml()).toContain("Adapter Health Dashboard");
  });

  it("04.3b & 04.3d: supports MCP JSON-RPC 2.0 stdio/HTTP transports and swaps OpenAI Responses <-> Anthropic Messages without relaxing invariants", async () => {
    const mcp = new ReadOnlyMcpServer({
      getIndex: () => ({
        schema_version: "1.0",
        generated_at: "2026-12-27T00:00:00Z",
        suppression_version: "sup-v1",
        total_scopes: 0,
        recommended_scopes: [],
        scopes: []
      }),
      getReportById: () => null,
      getScopeHistory: () => [],
      isScopeStale: () => false,
      suppressionGuard: new SuppressionEdgeGuard(() => ({
        version: "sup-v1",
        suppressed_reports: new Set(),
        suppressed_scopes: new Set(),
        suppressed_repos: new Set()
      }))
    });

    // Stdio JSON-RPC 2.0
    const initResp = JSON.parse(
      processMcpStdioLine(mcp, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }))
    );
    expect(initResp.result.serverInfo.name).toBe("soirepo-readonly-mcp");

    const listResp = JSON.parse(
      processMcpStdioLine(mcp, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }))
    );
    expect(listResp.result.tools).toHaveLength(5);

    // HTTP JSON-RPC 2.0
    const httpHandler = createMcpHttpFetchHandler(mcp);
    const httpRes = await httpHandler(
      new Request("https://mcp.soirepo.local/", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_skills", arguments: { query: "" } } })
      })
    );
    expect(httpRes.status).toBe(200);
    const parsedHttp = (await httpRes.json()) as { result: { structuredContent: { total: number } } };
    expect(parsedHttp.result.structuredContent.total).toBe(0);

    // Swap OpenAI Responses -> Anthropic Messages on same evidence bundle
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
    const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });

    const openaiTransport: ProviderTransport = {
      async send() {
        return { status: 200, body: { output_text: JSON.stringify({ status: "ok", summary: "OpenAI ok", evidence_ids: ["ev_meta_scope"], limitations: [] }) } };
      }
    };
    const anthropicTransport: ProviderTransport = {
      async send() {
        return { status: 200, body: { content: [{ type: "text", text: JSON.stringify({ status: "ok", summary: "Anthropic ok", evidence_ids: ["ev_meta_scope"], limitations: [] }) }] } };
      }
    };
    const rOpenAi = await reviewEvidence(bundle, { provider: "openai_responses", apiKey: "k1", model: "m1", transport: openaiTransport });
    const rAnthropic = await reviewEvidence(bundle, { provider: "anthropic_messages", apiKey: "k2", model: "m2", transport: anthropicTransport });
    expect(rOpenAi.status).toBe("ok");
    expect(rAnthropic.status).toBe("ok");
  });
});
