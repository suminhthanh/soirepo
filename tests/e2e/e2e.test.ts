import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PublicReportV1 } from "@soirepo/contracts";
import { RegistryPublisher, type RegistryLatestPointer } from "@soirepo/registry";
import { evaluateRights } from "@soirepo/rights";
import {
  buildPublicApiHeaders,
  buildStaticSite,
  evaluateBadge,
  resolveOwnerRepoAlias,
  SuppressionEdgeGuard,
  writePaginatedShards
} from "../../apps/site/src/index.js";

describe("Phase 03 Site build, API v1, SVG badge freshness & independent suppression guard (T27, T28)", () => {
  it("builds static HTML, API v1 JSON, and SVG badges from registry snapshot", () => {
    const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-e2e-reg-"));
    const tmpSite = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-e2e-site-"));
    try {
      const pub = new RegistryPublisher(tmpReg);
      const rights = evaluateRights({
        origin: "https://github.com/acme/skills",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const report: PublicReportV1 = {
        schema_version: "1.0",
        report_id: "r_e2e_0001",
        target: {
          type: "skill",
          repository_id: "1001",
          repository: "acme/skills",
          commit: "a".repeat(40),
          path: "skills/demo",
          scope_id: "abcdef1234567890"
        },
        created_at: "2026-12-27T10:00:00Z",
        policy: "skills-v1",
        policy_version: "1.0",
        analysis_key: "1".repeat(64),
        snapshot_hash: "2".repeat(64),
        evidence_hash: "3".repeat(64),
        coverage: { total: 2, checked: 2, skipped: 0, complete: true },
        engines: [
          { id: "skillspector", version: "1.2.0", status: "ok" },
          { id: "cisco", version: "2.0.1", status: "ok" }
        ],
        review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: ["ev_meta_scope"] },
        findings: [],
        score: 98,
        verdict: "LOW_RISK",
        limitations: [],
        license: { spdx: "MIT", redistribution_allowed: false }
      };

      expect(pub.publishReport({ report, rights }).ok).toBe(true);
      pub.buildIndex({ suppressionVersion: "sup-v1" });

      const built = buildStaticSite({ registryDir: tmpReg, outDir: tmpSite });
      expect(built.pages_generated).toBeGreaterThanOrEqual(6);
      expect(built.api_files_generated).toBeGreaterThanOrEqual(6);
      expect(fs.existsSync(path.join(tmpSite, "api/v1/index.json"))).toBe(true);
      expect(fs.existsSync(path.join(tmpSite, "api/v1/badges/abcdef1234567890.svg"))).toBe(true);
      expect(fs.existsSync(path.join(tmpSite, "r/r_e2e_0001/index.html"))).toBe(true);
    } finally {
      fs.rmSync(tmpReg, { recursive: true, force: true });
      fs.rmSync(tmpSite, { recursive: true, force: true });
    }
  });

  it("T27: badge turns STALE on HEAD/policy change and UNKNOWN (never green) on TTL expiry or GitHub API error", () => {
    const ptr = {
      scope_id: "sc_1",
      repository_id: "1001",
      repository: "acme/skills",
      path: "skills/demo",
      report_id: "r_1",
      commit: "a".repeat(40),
      verdict: "LOW_RISK" as const,
      score: 100,
      policy: "skills-v1",
      complete: true,
      created_at: "2026-12-27T10:00:00Z",
      revision: 1,
      payload_digest: `sha256:${"a".repeat(64)}`
    };
    const checkedAt = new Date("2026-12-27T10:00:00Z");

    // Fresh match -> green LOW_RISK with bounded TTL <= 900s
    const fresh = evaluateBadge({
      pointer: ptr,
      currentPolicy: "skills-v1",
      headCheck: { status: "ok", headCommit: "a".repeat(40), checkedAt, ttlSeconds: 900 },
      now: new Date("2026-12-27T10:05:00Z")
    });
    expect(fresh.status).toBe("LOW_RISK");
    expect(fresh.http_cache_ttl_sec).toBe(600);

    // HEAD moved -> STALE (not green)
    const stale = evaluateBadge({
      pointer: ptr,
      currentPolicy: "skills-v1",
      headCheck: { status: "ok", headCommit: "b".repeat(40), checkedAt, ttlSeconds: 900 },
      now: new Date("2026-12-27T10:05:00Z")
    });
    expect(stale.status).toBe("STALE");
    expect(stale.color).not.toBe("#16a34a");

    // TTL expired -> UNKNOWN (not green, ttl 0)
    const expired = evaluateBadge({
      pointer: ptr,
      currentPolicy: "skills-v1",
      headCheck: { status: "ok", headCommit: "a".repeat(40), checkedAt, ttlSeconds: 900 },
      now: new Date("2026-12-27T10:16:00Z")
    });
    expect(expired.status).toBe("UNKNOWN");
    expect(expired.color).not.toBe("#16a34a");
    expect(expired.http_cache_ttl_sec).toBe(0);

    // GitHub API rate-limited -> UNKNOWN
    const rateLimited = evaluateBadge({
      pointer: ptr,
      currentPolicy: "skills-v1",
      headCheck: { status: "rate_limited", checkedAt, ttlSeconds: 900 },
      now: new Date("2026-12-27T10:01:00Z")
    });
    expect(rateLimited.status).toBe("UNKNOWN");
    expect(rateLimited.color).not.toBe("#16a34a");
  });

  it("T28: SuppressionEdgeGuard returns 410 for suppressed items, blocks rollback to stale build version, and fails closed (503) if list unreadable", () => {
    const guard = new SuppressionEdgeGuard(() => ({
      version: "sup-v2",
      suppressed_reports: new Set(["r_takedown"]),
      suppressed_scopes: new Set(["sc_takedown"]),
      suppressed_repos: new Set()
    }));

    // Direct hit on suppressed report -> 410 Gone
    const r410 = guard.checkRequest({
      routePath: "/r/r_takedown",
      buildSuppressionVersion: "sup-v2",
      reportId: "r_takedown"
    });
    expect(r410.http_status).toBe(410);

    // Rollback to older static build (sup-v1) serving search/aggregate API -> blocked (503)
    const rollbackBlocked = guard.checkRequest({
      routePath: "/api/v1/index.json",
      buildSuppressionVersion: "sup-v1"
    });
    expect(rollbackBlocked.http_status).toBe(503);
    expect(rollbackBlocked.reason).toBe("BUILD_SUPPRESSION_VERSION_STALE_REBUILD_REQUIRED");

    // Clean rebuild at sup-v2 -> allowed (200) with CSP headers
    const clean = guard.checkRequest({
      routePath: "/api/v1/index.json",
      buildSuppressionVersion: "sup-v2"
    });
    expect(clean.http_status).toBe(200);
    expect(clean.headers["Content-Security-Policy"]).toContain("object-src 'none'");

    // Unreadable suppression list -> fail-closed 503
    const brokenGuard = new SuppressionEdgeGuard(() => null);
    expect(
      brokenGuard.checkRequest({
        routePath: "/r/r_any",
        buildSuppressionVersion: "sup-v2",
        reportId: "r_any"
      }).http_status
    ).toBe(503);
  });

  it("03.5a–03.5e: builds Astro+Tailwind+Pagefind site with 10-tab report, owner/repo aliases, API headers, and 10,000-fixture paginated shards", () => {
    const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-astro-reg-"));
    const tmpSite = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-astro-out-"));
    const tmpShards = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-10k-shards-"));
    try {
      // 1. Publish a report and run the real Astro + Tailwind + Pagefind build against tmpReg
      const pub = new RegistryPublisher(tmpReg);
      const rights = evaluateRights({
        origin: "https://github.com/acme/skills",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const report: PublicReportV1 = {
        schema_version: "1.0",
        report_id: "r_astro_0001",
        target: {
          type: "skill",
          repository_id: "1001",
          repository: "acme/skills",
          commit: "a".repeat(40),
          path: "skills/demo",
          scope_id: "abcdef1234567890"
        },
        created_at: "2026-12-27T10:00:00Z",
        policy: "skills-v1",
        policy_version: "1.0",
        analysis_key: "1".repeat(64),
        snapshot_hash: "2".repeat(64),
        evidence_hash: "3".repeat(64),
        coverage: { total: 2, checked: 2, skipped: 0, complete: true },
        engines: [
          { id: "skillspector", version: "1.2.0", status: "ok" },
          { id: "cisco", version: "2.0.1", status: "ok" }
        ],
        review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: ["ev_meta_scope"] },
        findings: [],
        score: 98,
        verdict: "LOW_RISK",
        limitations: [],
        license: { spdx: "MIT", redistribution_allowed: false }
      };
      expect(pub.publishReport({ report, rights }).ok).toBe(true);
      pub.buildIndex({ suppressionVersion: "sup-v1" });

      const buildOut = execFileSync("pnpm", ["exec", "tsx", "apps/site/src/build.ts"], {
        env: { ...process.env, SOIREPO_REGISTRY_DIR: tmpReg, SOIREPO_SITE_OUT: tmpSite },
        encoding: "utf8"
      });
      const summary = JSON.parse(buildOut) as { ok: boolean; framework: string; pagefind_indexed: boolean };
      expect(summary.ok).toBe(true);
      expect(summary.framework).toBe("astro+tailwind+pagefind");
      expect(summary.pagefind_indexed).toBe(true);
      expect(fs.existsSync(path.join(tmpSite, "pagefind/pagefind.js"))).toBe(true);
      expect(fs.existsSync(path.join(tmpSite, "404.html"))).toBe(true);
      expect(fs.existsSync(path.join(tmpSite, "410.html"))).toBe(true);
      expect(fs.existsSync(path.join(tmpSite, "api/v1/aliases/acme/skills.json"))).toBe(true);

      const reportHtml = fs.readFileSync(path.join(tmpSite, "r/r_astro_0001/index.html"), "utf8");
      for (const tabId of ["overview", "security", "permissions", "network", "ai-review", "license", "history", "compare", "video", "raw-json"]) {
        expect(reportHtml).toContain(`id="${tabId}"`);
      }

      // 2. API headers: ETag present, never immutable, never credentialed CORS
      const headers = buildPublicApiHeaders({ body: "{}", kind: "report" });
      expect(headers.ETag).toBeDefined();
      expect(headers["Cache-Control"]).not.toContain("immutable");
      expect(headers["Access-Control-Allow-Credentials"]).toBeUndefined();

      // 3. 10,000-fixture static shard pagination + owner/repo single vs multi-skill alias resolution
      const tenK: RegistryLatestPointer[] = [];
      for (let i = 0; i < 10_000; i++) {
        tenK.push({
          scope_id: `sc_${String(i).padStart(16, "0")}`,
          kind: "skill",
          repository_id: String(10000 + Math.floor(i / 2)),
          repository: i < 2 ? "acme/multi" : `org${i}/repo${i}`,
          path: i < 2 ? `skills/s${i}` : "skills/default",
          report_id: `r_${i}`,
          commit: "a".repeat(40),
          verdict: "LOW_RISK",
          score: 95,
          policy: "skills-v1",
          complete: true,
          created_at: "2026-12-27T10:00:00Z",
          revision: 1,
          payload_digest: `sha256:${"a".repeat(64)}`
        });
      }
      const manifest = writePaginatedShards({
        scopes: tenK,
        apiDir: tmpShards,
        suppressionVersion: "sup-v1",
        generatedAt: "2026-12-27T10:00:00Z",
        pageSize: 500
      });
      expect(manifest.total_items).toBe(10_000);
      expect(manifest.total_pages).toBe(20);
      expect(fs.existsSync(path.join(tmpShards, "shards/page-0020.json"))).toBe(true);
      expect(resolveOwnerRepoAlias(tenK, "acme/multi").mode).toBe("list");
      expect(resolveOwnerRepoAlias(tenK, "org5/repo5").mode).toBe("single");
    } finally {
      fs.rmSync(tmpReg, { recursive: true, force: true });
      fs.rmSync(tmpSite, { recursive: true, force: true });
      fs.rmSync(tmpShards, { recursive: true, force: true });
    }
  }, 45_000);
});
