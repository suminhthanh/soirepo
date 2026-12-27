import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  canonicalSerialize,
  getTargetCommitOrDigest,
  getTargetDisplayLabel,
  sha256Hex,
  type PublicReportV1,
  type Verdict
} from "@soirepo/contracts";
import type { RegistryIndex, RegistryLatestPointer } from "@soirepo/registry";

export type BadgeFreshness = "FRESH" | "STALE" | "UNKNOWN";

export function buildPublicApiHeaders(params: {
  body: string;
  kind: "report" | "latest" | "badge" | "shard";
  maxAgeSeconds?: number;
}): Record<string, string> {
  const etag = `"${crypto.createHash("sha256").update(params.body).digest("hex").slice(0, 24)}"`;
  // 03.5c: never use `immutable` for revocable/withdrawable reports; never allow credentialed CORS
  const cacheControl =
    params.kind === "badge" || params.kind === "latest"
      ? `public, max-age=${Math.min(params.maxAgeSeconds ?? 300, 900)}, must-revalidate`
      : `public, max-age=${params.maxAgeSeconds ?? 300}, must-revalidate`;
  return {
    ETag: etag,
    "Cache-Control": cacheControl,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD",
    "X-Content-Type-Options": "nosniff"
  };
}

export interface ShardManifestV1 {
  schema_version: "1.0";
  generated_at: string;
  suppression_version: string;
  total_items: number;
  page_size: number;
  total_pages: number;
  pages: Array<{ page: number; path: string; count: number; sha256: string }>;
}

/**
 * 03.5c & 03.5e: Splits large registries (e.g. 10,000+ scopes) into static paginated JSON shards.
 */
export function writePaginatedShards(params: {
  scopes: RegistryLatestPointer[];
  apiDir: string;
  suppressionVersion: string;
  generatedAt: string;
  pageSize?: number;
}): ShardManifestV1 {
  const pageSize = Math.max(1, params.pageSize ?? 250);
  const shardsDir = path.join(params.apiDir, "shards");
  fs.mkdirSync(shardsDir, { recursive: true });

  const totalPages = Math.max(1, Math.ceil(params.scopes.length / pageSize));
  const pages: ShardManifestV1["pages"] = [];
  for (let p = 1; p <= totalPages; p++) {
    const slice = params.scopes.slice((p - 1) * pageSize, p * pageSize);
    const fileName = `page-${String(p).padStart(4, "0")}.json`;
    const body = JSON.stringify({ page: p, page_size: pageSize, items: slice }) + "\n";
    fs.writeFileSync(path.join(shardsDir, fileName), body, "utf8");
    pages.push({
      page: p,
      path: `/api/v1/shards/${fileName}`,
      count: slice.length,
      sha256: crypto.createHash("sha256").update(body).digest("hex")
    });
  }

  const manifest: ShardManifestV1 = {
    schema_version: "1.0",
    generated_at: params.generatedAt,
    suppression_version: params.suppressionVersion,
    total_items: params.scopes.length,
    page_size: pageSize,
    total_pages: totalPages,
    pages
  };
  fs.writeFileSync(path.join(shardsDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

/**
 * 03.5c: Owner/repo alias resolution: returns single target if unique scope, or list if multi-skill repo.
 */
export function resolveOwnerRepoAlias(
  scopes: RegistryLatestPointer[],
  ownerRepo: string
): { mode: "single"; scope: RegistryLatestPointer } | { mode: "list"; scopes: RegistryLatestPointer[] } | { mode: "not_found" } {
  const matches = scopes.filter((s) => s.repository.toLowerCase() === ownerRepo.toLowerCase());
  if (matches.length === 0) return { mode: "not_found" };
  if (matches.length === 1) return { mode: "single", scope: matches[0]! };
  return { mode: "list", scopes: matches };
}

export interface BadgeDecision {
  status: Verdict | "STALE" | "UNKNOWN";
  color: string;
  label: string;
  verified_at: string;
  http_cache_ttl_sec: number;
  svg: string;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BADGE_COLORS: Record<string, string> = {
  LOW_RISK: "#16a34a",
  CAUTION: "#ca8a04",
  REVIEW: "#ea580c",
  HIGH_RISK: "#dc2626",
  INCOMPLETE: "#64748b",
  BLOCKED: "#111827",
  STALE: "#9ca3af",
  UNKNOWN: "#6b7280"
};

/**
 * Generates an SVG badge from strict enum values and enforces freshness (03.5d, T27):
 * - Changed HEAD or policy => STALE (never green)
 * - Expired TTL + GitHub API error/rate-limit => UNKNOWN (never green)
 * - HTTP Cache-Control TTL never exceeds remaining verification window and never uses stale-if-error
 */
export function evaluateBadge(params: {
  pointer: RegistryLatestPointer;
  currentPolicy: string;
  headCheck: {
    status: "ok" | "error" | "rate_limited";
    headCommit?: string;
    checkedAt: Date;
    ttlSeconds?: number;
  };
  now?: Date;
}): BadgeDecision {
  const now = params.now ?? new Date();
  const maxTtl = Math.min(params.headCheck.ttlSeconds ?? 900, 900); // <= 15 minutes
  const elapsedSec = Math.floor((now.getTime() - params.headCheck.checkedAt.getTime()) / 1000);
  const remainingSec = Math.max(0, maxTtl - elapsedSec);

  let effectiveStatus: BadgeDecision["status"] = params.pointer.verdict;
  if (!params.pointer.complete) {
    effectiveStatus = params.pointer.verdict === "BLOCKED" ? "BLOCKED" : "INCOMPLETE";
  } else if (params.headCheck.status !== "ok" || remainingSec === 0) {
    effectiveStatus = "UNKNOWN";
  } else if (
    params.pointer.policy !== params.currentPolicy ||
    (params.headCheck.headCommit && params.headCheck.headCommit !== params.pointer.commit)
  ) {
    effectiveStatus = "STALE";
  }

  const color = BADGE_COLORS[effectiveStatus] ?? "#6b7280";
  const shortSha = params.pointer.commit.slice(0, 7);
  const dateStr = params.pointer.created_at.slice(0, 10);
  const label = `SoiSkill: ${effectiveStatus} · ${shortSha} · ${dateStr}`;
  const safeLabel = escapeHtml(label);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="24" role="img" aria-label="${safeLabel}"><rect width="320" height="24" rx="4" fill="${color}"/><text x="10" y="16" fill="#ffffff" font-family="monospace" font-size="11">${safeLabel}</text></svg>`;

  return {
    status: effectiveStatus,
    color,
    label,
    verified_at: params.headCheck.checkedAt.toISOString(),
    http_cache_ttl_sec: effectiveStatus === "UNKNOWN" ? 0 : remainingSec,
    svg
  };
}

export interface SuppressionSnapshot {
  version: string;
  suppressed_reports: Set<string>;
  suppressed_scopes: Set<string>;
  suppressed_repos: Set<string>;
}

/**
 * Independent suppression edge guard (03.5g, T28):
 * Runs in front of ALL public routes (HTML, API v1, badges, search shards).
 * - Fail-closed (503) if suppression list cannot be read.
 * - Returns 410 Gone for any suppressed report/scope/repo.
 * - Blocks aggregate APIs / search shards built with an older suppression version (rollback protection).
 */
export class SuppressionEdgeGuard {
  constructor(private readonly getSuppressionList: () => SuppressionSnapshot | null) {}

  checkRequest(params: {
    routePath: string;
    buildSuppressionVersion: string;
    reportId?: string;
    scopeId?: string;
    repository?: string;
  }): { http_status: 200 | 410 | 503; reason: string; headers: Record<string, string> } {
    const sup = this.getSuppressionList();
    if (!sup) {
      return {
        http_status: 503,
        reason: "SUPPRESSION_LIST_UNAVAILABLE_FAIL_CLOSED",
        headers: { "Cache-Control": "no-store" }
      };
    }

    // Extract reportId and scopeId directly from route paths so callers cannot accidentally bypass suppression
    const parsedReportMatch =
      params.routePath.match(/^\/r\/([A-Za-z0-9_-]+)/) ??
      params.routePath.match(/^\/api\/v1\/reports\/([A-Za-z0-9_-]+)\.json$/);
    const parsedScopeMatch =
      params.routePath.match(/^\/api\/v1\/badges\/([A-Za-z0-9_-]+)\.svg$/) ??
      params.routePath.match(/^\/api\/v1\/targets\/([A-Za-z0-9_-]+)\/history\.json$/);

    const effectiveReportId = params.reportId ?? parsedReportMatch?.[1];
    const effectiveScopeId = params.scopeId ?? parsedScopeMatch?.[1];

    if (
      (effectiveReportId && sup.suppressed_reports.has(effectiveReportId)) ||
      (effectiveScopeId && sup.suppressed_scopes.has(effectiveScopeId)) ||
      (params.repository && sup.suppressed_repos.has(params.repository))
    ) {
      return {
        http_status: 410,
        reason: "RESOURCE_SUPPRESSED_OR_WITHDRAWN",
        headers: { "Cache-Control": "no-store" }
      };
    }

    // Rollback protection: if static build / search shard / aggregate API / public listing is older than active suppression version
    const isAggregateOrSearch =
      params.routePath.startsWith("/api/v1/index.json") ||
      params.routePath.startsWith("/api/v1/skills.json") ||
      params.routePath.startsWith("/api/v1/stats.json") ||
      params.routePath.startsWith("/api/v1/queue.json") ||
      params.routePath.startsWith("/api/v1/shards/") ||
      params.routePath.startsWith("/api/v1/aliases/") ||
      params.routePath.startsWith("/pagefind/") ||
      params.routePath.startsWith("/search/") ||
      params.routePath === "/" ||
      params.routePath === "/skills" ||
      params.routePath.startsWith("/skills/") ||
      params.routePath === "/repos" ||
      params.routePath.startsWith("/repos/") ||
      params.routePath === "/mcp" ||
      params.routePath.startsWith("/mcp/") ||
      params.routePath === "/shorts" ||
      params.routePath.startsWith("/shorts/") ||
      params.routePath === "/queue" ||
      params.routePath.startsWith("/queue/") ||
      params.routePath === "/stats" ||
      params.routePath.startsWith("/stats/") ||
      params.routePath === "/daily" ||
      params.routePath.startsWith("/daily/");

    if (isAggregateOrSearch && params.buildSuppressionVersion !== sup.version) {
      return {
        http_status: 503,
        reason: "BUILD_SUPPRESSION_VERSION_STALE_REBUILD_REQUIRED",
        headers: { "Cache-Control": "no-store" }
      };
    }

    return {
      http_status: 200,
      reason: "ALLOWED",
      headers: {
        "Content-Security-Policy":
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'",
        "X-Content-Type-Options": "nosniff"
      }
    };
  }
}

const SAFE_SITE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

function assertSafeSiteSegment(seg: string, label: string): string {
  if (!SAFE_SITE_SEGMENT_RE.test(seg) || seg === "." || seg === "..") {
    throw new Error(`INVALID_SITE_PATH_SEGMENT:${label}`);
  }
  return seg;
}

function resolveContainedPath(rootDir: string, ...segments: string[]): string {
  const root = path.resolve(rootDir);
  const full = path.resolve(root, ...segments);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) {
    throw new Error("SITE_PATH_ESCAPE");
  }
  return full;
}

/**
 * 03.5g: Edge HTTP route handler wiring SuppressionEdgeGuard directly in front of
 * static site HTML, API v1 JSON, badges, shards, aliases, and Pagefind search routes.
 */
export function createSiteEdgeHandler(params: {
  siteDir: string;
  suppressionGuard: SuppressionEdgeGuard;
  buildSuppressionVersion: string;
}) {
  const rootDir = path.resolve(params.siteDir);

  // Build canonical metadata bindings from static snapshot so scope/repo takedowns also block direct report URLs
  const reportMeta = new Map<string, { scope_id?: string; repository?: string }>();
  const scopeMeta = new Map<string, { repository?: string }>();
  const indexJsonPath = resolveContainedPath(rootDir, "api", "v1", "index.json");
  if (fs.existsSync(indexJsonPath)) {
    const idx = JSON.parse(fs.readFileSync(indexJsonPath, "utf8")) as RegistryIndex;
    for (const ptr of idx.scopes) {
      reportMeta.set(ptr.report_id, { scope_id: ptr.scope_id, repository: ptr.repository });
      scopeMeta.set(ptr.scope_id, { repository: ptr.repository });
    }
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;

    let reportId: string | undefined;
    let scopeId: string | undefined;
    let repository: string | undefined;

    const rMatch =
      pathname.match(/^\/r\/([A-Za-z0-9_-]+)/) ??
      pathname.match(/^\/api\/v1\/reports\/([A-Za-z0-9_-]+)\.json$/);
    if (rMatch?.[1]) {
      reportId = rMatch[1];
      let meta = reportMeta.get(reportId);
      if (!meta) {
        try {
          const repPath = resolveContainedPath(rootDir, "api", "v1", "reports", `${reportId}.json`);
          if (fs.existsSync(repPath) && !fs.lstatSync(repPath).isSymbolicLink()) {
            const rep = JSON.parse(fs.readFileSync(repPath, "utf8")) as PublicReportV1;
            const repoName =
              rep.target.type === "package"
                ? `${rep.target.ecosystem}:${rep.target.canonical_name}`
                : rep.target.repository;
            meta = { scope_id: rep.target.scope_id, repository: repoName };
            reportMeta.set(reportId, meta);
          }
        } catch {
          // ignore malformed path
        }
      }
      scopeId = meta?.scope_id;
      repository = meta?.repository;
    }

    const sMatch =
      pathname.match(/^\/api\/v1\/badges\/([A-Za-z0-9_-]+)\.svg$/) ??
      pathname.match(/^\/api\/v1\/targets\/([A-Za-z0-9_-]+)\/history\.json$/);
    if (sMatch?.[1]) {
      scopeId = sMatch[1];
      repository = scopeMeta.get(scopeId)?.repository;
    }

    const aliasMatch = pathname.match(/^\/api\/v1\/aliases\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\.json$/);
    if (aliasMatch?.[1] && aliasMatch?.[2]) {
      repository = `${aliasMatch[1]}/${aliasMatch[2]}`;
    }

    const guard = params.suppressionGuard.checkRequest({
      routePath: pathname,
      buildSuppressionVersion: params.buildSuppressionVersion,
      reportId,
      scopeId,
      repository
    });
    if (guard.http_status === 410) {
      const html410Path = resolveContainedPath(rootDir, "410.html");
      const body = fs.existsSync(html410Path) ? fs.readFileSync(html410Path, "utf8") : "410 Gone";
      return new Response(body, {
        status: 410,
        headers: { ...guard.headers, "Content-Type": "text/html; charset=utf-8" }
      });
    }
    if (guard.http_status !== 200) {
      return new Response(JSON.stringify({ error: guard.reason }), {
        status: guard.http_status,
        headers: { ...guard.headers, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    const rel = pathname.replace(/^\/+/, "");
    let filePath: string;
    try {
      const candidate = resolveContainedPath(rootDir, rel || "index.html");
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        filePath = resolveContainedPath(candidate, "index.html");
      } else if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        filePath = candidate;
      } else if (fs.existsSync(resolveContainedPath(rootDir, rel, "index.html"))) {
        filePath = resolveContainedPath(rootDir, rel, "index.html");
      } else {
        const html404Path = resolveContainedPath(rootDir, "404.html");
        return new Response(fs.existsSync(html404Path) ? fs.readFileSync(html404Path, "utf8") : "404 Not Found", {
          status: 404,
          headers: { ...guard.headers, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
    } catch {
      return new Response("400 Bad Request", { status: 400, headers: { "Cache-Control": "no-store" } });
    }

    const body = fs.readFileSync(filePath, "utf8");
    const isJson = filePath.endsWith(".json");
    const isSvg = filePath.endsWith(".svg");
    const contentType = isJson
      ? "application/json; charset=utf-8"
      : isSvg
        ? "image/svg+xml; charset=utf-8"
        : filePath.endsWith(".js")
          ? "application/javascript; charset=utf-8"
          : filePath.endsWith(".css")
            ? "text/css; charset=utf-8"
            : "text/html; charset=utf-8";
    const apiHeaders =
      pathname.startsWith("/api/v1/")
        ? buildPublicApiHeaders({
            body,
            kind: pathname.includes("/badges/")
              ? "badge"
              : pathname.includes("/shards/")
                ? "shard"
                : pathname.includes("/reports/")
                  ? "report"
                  : "latest"
          })
        : {};
    return new Response(body, {
      status: 200,
      headers: { ...guard.headers, ...apiHeaders, "Content-Type": contentType }
    });
  };
}

export function buildStaticSite(params: {
  registryDir: string;
  outDir: string;
  skipHtml?: boolean;
  shardPageSize?: number;
  suppressedReports?: Set<string>;
  suppressedScopes?: Set<string>;
  suppressedRepos?: Set<string>;
  now?: Date;
}): {
  pages_generated: number;
  api_files_generated: number;
  shards_generated: number;
  suppression_version: string;
} {
  const registryRoot = path.resolve(params.registryDir);
  const outRoot = path.resolve(params.outDir);
  const indexPath = resolveContainedPath(registryRoot, "registry", "index.json");
  const queuePath = resolveContainedPath(registryRoot, "registry", "queue.json");
  const index: RegistryIndex = fs.existsSync(indexPath)
    ? (JSON.parse(fs.readFileSync(indexPath, "utf8")) as RegistryIndex)
    : {
        schema_version: "1.0",
        generated_at: (params.now ?? new Date()).toISOString(),
        suppression_version: "sup-v1",
        total_scopes: 0,
        recommended_scopes: [],
        scopes: []
      };
  const queuePayload = fs.existsSync(queuePath)
    ? JSON.parse(fs.readFileSync(queuePath, "utf8"))
    : { schema_version: "1.0", generated_at: index.generated_at, items: [] };

  // Clean stale generated API/report directories so withdrawn/suppressed items never linger on disk
  const apiDir = resolveContainedPath(outRoot, "api", "v1");
  fs.rmSync(apiDir, { recursive: true, force: true });
  if (!params.skipHtml) {
    fs.rmSync(resolveContainedPath(outRoot, "r"), { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(apiDir, "reports"), { recursive: true });
  fs.mkdirSync(path.join(apiDir, "targets"), { recursive: true });
  fs.mkdirSync(path.join(apiDir, "badges"), { recursive: true });
  fs.mkdirSync(path.join(apiDir, "aliases"), { recursive: true });

  let apiFiles = 0;
  let pages = 0;

  // API v1 files
  fs.writeFileSync(path.join(apiDir, "index.json"), JSON.stringify(index, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(apiDir, "skills.json"), JSON.stringify({ scopes: index.scopes.filter((scope) => !scope.kind || scope.kind === "skill") }, null, 2) + "\n", "utf8");
  fs.writeFileSync(
    path.join(apiDir, "stats.json"),
    JSON.stringify(
      {
        generated_at: index.generated_at,
        cutoff_date: index.generated_at.slice(0, 10),
        total_scopes: index.total_scopes,
        distinct_repositories: new Set(index.scopes.map((s) => s.repository_id)).size
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(apiDir, "queue.json"), JSON.stringify(queuePayload, null, 2) + "\n", "utf8");
  apiFiles += 4;

  // Paginated static shards (03.5c & 03.5e)
  const shardManifest = writePaginatedShards({
    scopes: index.scopes,
    apiDir,
    suppressionVersion: index.suppression_version,
    generatedAt: index.generated_at,
    pageSize: params.shardPageSize ?? 250
  });
  apiFiles += 1 + shardManifest.pages.length;

  // Owner/repo aliases (03.5c)
  const byRepo = new Map<string, RegistryLatestPointer[]>();
  for (const s of index.scopes) {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s.repository)) continue;
    const list = byRepo.get(s.repository) ?? [];
    list.push(s);
    byRepo.set(s.repository, list);
  }
  for (const [repo, list] of byRepo.entries()) {
    const [owner, name] = repo.split("/");
    const safeOwner = assertSafeSiteSegment(owner!, "alias_owner");
    const safeName = assertSafeSiteSegment(name!, "alias_repo");
    const aliasDir = resolveContainedPath(apiDir, "aliases", safeOwner);
    fs.mkdirSync(aliasDir, { recursive: true });
    const payload = list.length === 1 ? { mode: "single", scope: list[0] } : { mode: "list", scopes: list };
    fs.writeFileSync(resolveContainedPath(aliasDir, `${safeName}.json`), JSON.stringify(payload, null, 2) + "\n", "utf8");
    apiFiles++;
  }

  const pageShell = (title: string, body: string) => `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'" />
  <title>${escapeHtml(title)} · SoiRepo</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 960px; margin: 0 auto; padding: 1.5rem; line-height: 1.5; }
    code { background: rgba(128,128,128,0.15); padding: 0.1rem 0.3rem; border-radius: 4px; }
  </style>
</head>
<body>
  <header><nav><a href="/">SoiRepo</a> · <a href="/skills">SoiSkill</a> · <a href="/queue">Queue</a> · <a href="/stats">Stats</a> · <a href="/methodology">Methodology</a></nav></header>
  <main>${body}</main>
</body>
</html>\n`;

  if (!params.skipHtml) {
    fs.mkdirSync(params.outDir, { recursive: true });
    fs.writeFileSync(
      path.join(params.outDir, "index.html"),
      pageShell(
        "Trang chủ",
        `<h1>SoiRepo · SoiSkill</h1><p>Tổng số scope đã duyệt: ${index.total_scopes}. Phiên bản suppression: <code>${escapeHtml(index.suppression_version)}</code>.</p>`
      ),
      "utf8"
    );
    pages++;

    for (const sub of ["skills", "repos", "mcp", "shorts", "queue", "stats", "methodology", "policy"]) {
      fs.mkdirSync(path.join(params.outDir, sub), { recursive: true });
      fs.writeFileSync(
        path.join(params.outDir, sub, "index.html"),
        pageShell(sub.toUpperCase(), `<h1>${escapeHtml(sub)}</h1><p>Static snapshot generated at ${escapeHtml(index.generated_at)}.</p>`),
        "utf8"
      );
      pages++;
    }
    for (const policy of ["skills-v1", "rights-v1", "publication-v1"]) {
      const policyDir = path.join(params.outDir, "policy", policy);
      fs.mkdirSync(policyDir, { recursive: true });
      fs.writeFileSync(
        path.join(policyDir, "index.html"),
        pageShell(policy, `<h1>${escapeHtml(policy)}</h1><p>Policy text is versioned with the registry snapshot.</p>`),
        "utf8"
      );
      pages++;
    }
    fs.writeFileSync(path.join(params.outDir, "404.html"), pageShell("Không tìm thấy", "<h1>404</h1><p>Trang không tồn tại.</p>"), "utf8");
    fs.writeFileSync(path.join(params.outDir, "410.html"), pageShell("Đã gỡ", "<h1>410</h1><p>Nội dung đã bị gỡ hoặc hạn chế.</p>"), "utf8");
  }

  for (const ptr of index.scopes) {
    const safeRepoId = assertSafeSiteSegment(ptr.repository_id, "repository_id");
    const safeScopeId = assertSafeSiteSegment(ptr.scope_id, "scope_id");
    const safeReportId = assertSafeSiteSegment(ptr.report_id, "report_id");

    // Static build cannot verify live GitHub HEAD; mark UNKNOWN until served by live freshness worker (T27)
    const badge = evaluateBadge({
      pointer: ptr,
      currentPolicy: ptr.policy,
      headCheck: { status: "error", checkedAt: params.now ?? new Date(), ttlSeconds: 0 },
      now: params.now
    });
    fs.writeFileSync(resolveContainedPath(apiDir, "badges", `${safeScopeId}.svg`), badge.svg, "utf8");
    apiFiles++;

    const categoryDir =
      ptr.kind === "repository" || ptr.kind === "pull_request"
        ? "repos"
        : ptr.kind === "mcp" || ptr.kind === "plugin"
          ? "mcp"
          : ptr.kind === "package"
            ? "packages"
            : "skills";
    const versionOrShaDir = assertSafeSiteSegment(
      ptr.kind === "package" ? ptr.path.replace(/[^A-Za-z0-9._-]/g, "_") : ptr.commit,
      "commit_or_version"
    );

    const reportSrc = resolveContainedPath(
      registryRoot,
      "registry",
      categoryDir,
      safeRepoId,
      safeScopeId,
      "reports",
      versionOrShaDir,
      `${safeReportId}.json`
    );
    if (fs.existsSync(reportSrc)) {
      if (fs.lstatSync(reportSrc).isSymbolicLink()) {
        throw new Error(`SITE_SYMLINK_REJECTED:${reportSrc}`);
      }
      const report = JSON.parse(fs.readFileSync(reportSrc, "utf8")) as PublicReportV1;
      const computedDigest = `sha256:${sha256Hex(canonicalSerialize(report))}`;
      if (
        report.report_id !== ptr.report_id ||
        report.target.scope_id !== ptr.scope_id ||
        (ptr.payload_digest && computedDigest !== ptr.payload_digest)
      ) {
        throw new Error(`SITE_REPORT_DIGEST_OR_TARGET_MISMATCH:${ptr.report_id}`);
      }
      const safeOutReportId = assertSafeSiteSegment(report.report_id, "report_id");
      fs.writeFileSync(resolveContainedPath(apiDir, "reports", `${safeOutReportId}.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
      apiFiles++;

      if (!params.skipHtml) {
        const rDir = resolveContainedPath(outRoot, "r", safeOutReportId);
        fs.mkdirSync(rDir, { recursive: true });
        fs.writeFileSync(
          path.join(rDir, "index.html"),
          pageShell(
            `Report ${report.report_id}`,
            `<h1>${escapeHtml(getTargetDisplayLabel(report.target))}</h1><p>Ref: <code>${escapeHtml(getTargetCommitOrDigest(report.target))}</code> · Verdict: <strong>${escapeHtml(report.verdict)}</strong> · Score: ${report.score === null ? "N/A" : report.score}</p><section id="overview"><h2>Overview</h2></section><section id="security"><h2>Security</h2></section><section id="permissions"><h2>Permissions</h2></section><section id="network"><h2>Network</h2></section><section id="ai-review"><h2>AI Review</h2></section><section id="license"><h2>License</h2></section><section id="history"><h2>History</h2></section><section id="compare"><h2>Compare</h2></section><section id="video"><h2>Video</h2></section><section id="raw-json"><h2>Raw JSON</h2><pre>${escapeHtml(JSON.stringify(report, null, 2))}</pre></section>`
          ),
          "utf8"
        );
        pages++;
      }
    }

    const historySrc = resolveContainedPath(
      registryRoot,
      "registry",
      categoryDir,
      safeRepoId,
      safeScopeId,
      "history.json"
    );
    if (fs.existsSync(historySrc) && !fs.lstatSync(historySrc).isSymbolicLink()) {
      const rawHistory = JSON.parse(fs.readFileSync(historySrc, "utf8")) as RegistryLatestPointer[];
      const history = rawHistory.filter(
        (h) =>
          !params.suppressedReports?.has(h.report_id) &&
          !params.suppressedScopes?.has(h.scope_id) &&
          !params.suppressedRepos?.has(h.repository)
      );
      const historyDir = resolveContainedPath(apiDir, "targets", safeScopeId);
      fs.mkdirSync(historyDir, { recursive: true });
      fs.writeFileSync(
        resolveContainedPath(historyDir, "history.json"),
        JSON.stringify({ scope_id: safeScopeId, history }, null, 2) + "\n",
        "utf8"
      );
      apiFiles++;
    }
  }

  return {
    pages_generated: pages,
    api_files_generated: apiFiles,
    shards_generated: shardManifest.pages.length,
    suppression_version: index.suppression_version
  };
}
