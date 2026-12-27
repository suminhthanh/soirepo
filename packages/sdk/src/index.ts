import type { PublicReportV1 } from "@soirepo/contracts";
import type { RegistryIndex, RegistryLatestPointer } from "@soirepo/registry";

export class SoiRepoApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "SoiRepoApiError";
  }
}

export interface HttpResponseLike {
  status: number;
  etag?: string | null;
  body?: unknown;
}

export type FetchLike = (url: string, headers: Record<string, string>) => Promise<HttpResponseLike>;

/**
 * 04.3b: Read-only TypeScript SDK for the public SoiRepo API.
 * Supports ETag caching (If-None-Match -> 304), handles 404/410 explicitly,
 * and is strictly separated from job-creation endpoints.
 */
export class SoiRepoReadOnlyClient {
  private readonly cache = new Map<string, { etag: string; data: unknown }>();
  private readonly baseUrl: string;

  constructor(
    options: { baseUrl: string; fetcher: FetchLike }
  ) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetcher = options.fetcher;
  }

  private readonly fetcher: FetchLike;

  private async getJson<T>(relPath: string): Promise<{ data: T; fromCache: boolean }> {
    const url = `${this.baseUrl}${relPath}`;
    const cached = this.cache.get(url);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (cached?.etag) {
      headers["If-None-Match"] = cached.etag;
    }

    const res = await this.fetcher(url, headers);
    if (res.status === 304 && cached) {
      return { data: cached.data as T, fromCache: true };
    }
    if (res.status === 410) {
      this.cache.delete(url);
      throw new SoiRepoApiError(410, "RESOURCE_WITHDRAWN", `Resource at ${relPath} was withdrawn or suppressed`);
    }
    if (res.status === 404) {
      throw new SoiRepoApiError(404, "RESOURCE_NOT_FOUND", `Resource at ${relPath} not found`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SoiRepoApiError(res.status, "UPSTREAM_ERROR", `HTTP ${res.status} for ${relPath}`);
    }

    if (res.etag) {
      this.cache.set(url, { etag: res.etag, data: res.body });
    }
    return { data: res.body as T, fromCache: false };
  }

  getIndex(): Promise<{ data: RegistryIndex; fromCache: boolean }> {
    return this.getJson<RegistryIndex>("/api/v1/index.json");
  }

  getReport(reportId: string): Promise<{ data: PublicReportV1; fromCache: boolean }> {
    return this.getJson<PublicReportV1>(`/api/v1/reports/${encodeURIComponent(reportId)}.json`);
  }

  getTargetHistory(scopeId: string): Promise<{ data: RegistryLatestPointer[]; fromCache: boolean }> {
    return this.getJson<RegistryLatestPointer[]>(`/api/v1/targets/${encodeURIComponent(scopeId)}/history.json`);
  }
}

export interface AdapterHealthRecord {
  adapter_id: string;
  kind: "source" | "scanner" | "reviewer" | "profile" | "renderer" | "storage";
  status: "healthy" | "degraded" | "offline";
  success_count: number;
  error_count: number;
  last_checked_at: string;
  last_error?: string;
}

/**
 * 04.3d: Per-adapter health dashboard for observability across providers/profiles.
 */
export class AdapterHealthDashboard {
  private readonly adapters = new Map<string, AdapterHealthRecord>();

  record(params: {
    adapter_id: string;
    kind: AdapterHealthRecord["kind"];
    ok: boolean;
    error?: string;
    now?: Date;
  }): AdapterHealthRecord {
    const existing = this.adapters.get(params.adapter_id);
    const successCount = (existing?.success_count ?? 0) + (params.ok ? 1 : 0);
    const errorCount = (existing?.error_count ?? 0) + (params.ok ? 0 : 1);
    const total = successCount + errorCount;
    const errorRate = total > 0 ? errorCount / total : 0;

    const status: AdapterHealthRecord["status"] = params.ok
      ? errorRate > 0.2
        ? "degraded"
        : "healthy"
      : errorCount >= 3 && successCount === 0
        ? "offline"
        : "degraded";

    const rec: AdapterHealthRecord = {
      adapter_id: params.adapter_id,
      kind: params.kind,
      status,
      success_count: successCount,
      error_count: errorCount,
      last_checked_at: (params.now ?? new Date()).toISOString(),
      ...(params.error ? { last_error: params.error } : {})
    };
    this.adapters.set(params.adapter_id, rec);
    return rec;
  }

  snapshot(): AdapterHealthRecord[] {
    return [...this.adapters.values()].sort((a, b) => (a.adapter_id < b.adapter_id ? -1 : 1));
  }

  renderHtml(): string {
    const esc = (s: string) =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    const rows = this.snapshot()
      .map(
        (r) =>
          `<tr><td>${esc(r.adapter_id)}</td><td>${esc(r.kind)}</td><td>${esc(r.status)}</td><td>${r.success_count}</td><td>${r.error_count}</td><td>${esc(r.last_checked_at)}</td></tr>`
      )
      .join("");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Adapter Health · SoiRepo</title></head><body><h1>Adapter Health Dashboard</h1><table><thead><tr><th>Adapter</th><th>Kind</th><th>Status</th><th>OK</th><th>Errors</th><th>Checked</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
  }
}
