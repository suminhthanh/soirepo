import { sha256Hex, type PublicReportV1 } from "@soirepo/contracts";
import { computeScopeId } from "@soirepo/source";

export interface TenantConfig {
  domain_id: string;
  org_slug: string;
  github_installation_id: string;
  owner_opt_in_verified: boolean;
  allowed_repositories: string[]; // least-privilege selected repos only
  allowed_packages?: string[]; // explicit tenant package ownership allowlist (default empty = public-only)
  oidc_issuer: string;
  allowed_roles: string[];
  quota_daily_reviews: number;
  retention_days: number;
  policy_id: string;
  billing_enabled: boolean; // default false
}

export interface TenantPrincipal {
  domain_id: string;
  subject: string;
  issuer: string;
  roles: string[];
}

export interface TenantAuditEntry {
  audit_id: string;
  domain_id: string;
  subject: string;
  action: string;
  decision: "allow" | "deny";
  reason: string;
  recorded_at: string;
}

export type PublicSurfaceName =
  | "public_git"
  | "public_actions"
  | "public_badge"
  | "soirepo_daily"
  | "public_search"
  | "public_analytics"
  | "cross_tenant_cache";

/**
 * 04.3c & T18: Multi-tenant private repository isolation controller.
 * - PRIVATE_SCAN_ENABLED defaults to false; billing defaults to false.
 * - Enforces owner opt-in, least-privilege repo allowlist, OIDC/RBAC checks.
 * - Partitions scope_id, storage keys, cache keys, search index, and audit logs by domain_id.
 * - Hard-blocks any non-public domain from leaking into public Git, Actions, badges, Daily, or search.
 */
export class TenantIsolationManager {
  private readonly tenants = new Map<string, TenantConfig>();
  private readonly tenantReports = new Map<string, Map<string, PublicReportV1>>(); // domain_id -> (report_id -> report)
  private readonly tenantCache = new Map<string, Map<string, string>>(); // domain_id -> (cache_key -> value)
  private readonly auditLog: TenantAuditEntry[] = [];
  private readonly privateScanEnabled: boolean;

  constructor(options: { privateScanEnabled?: boolean } = {}) {
    this.privateScanEnabled = options.privateScanEnabled === true;
  }

  registerTenant(config: Omit<TenantConfig, "billing_enabled"> & { billing_enabled?: boolean }): TenantConfig {
    if (!config.domain_id || config.domain_id === "public") {
      throw new Error("TENANT_DOMAIN_ID_MUST_NOT_BE_PUBLIC");
    }
    const full: TenantConfig = {
      ...config,
      billing_enabled: config.billing_enabled === true
    };
    this.tenants.set(full.domain_id, full);
    if (!this.tenantReports.has(full.domain_id)) {
      this.tenantReports.set(full.domain_id, new Map());
    }
    if (!this.tenantCache.has(full.domain_id)) {
      this.tenantCache.set(full.domain_id, new Map());
    }
    return full;
  }

  private recordAudit(
    domainId: string,
    subject: string,
    action: string,
    decision: "allow" | "deny",
    reason: string,
    now: Date = new Date()
  ): void {
    this.auditLog.push({
      audit_id: `ta_${sha256Hex(`${domainId}:${subject}:${action}:${now.toISOString()}:${this.auditLog.length}`).slice(0, 12)}`,
      domain_id: domainId,
      subject,
      action,
      decision,
      reason,
      recorded_at: now.toISOString()
    });
  }

  authorizePrivateScan(params: {
    principal: TenantPrincipal;
    repository: string;
    now?: Date;
  }): { allowed: boolean; reason: string } {
    const now = params.now ?? new Date();
    if (!this.privateScanEnabled) {
      this.recordAudit(params.principal.domain_id, params.principal.subject, "private_scan", "deny", "PRIVATE_SCAN_DISABLED", now);
      return { allowed: false, reason: "PRIVATE_SCAN_DISABLED" };
    }
    const tenant = this.tenants.get(params.principal.domain_id);
    if (!tenant) {
      return { allowed: false, reason: "RESOURCE_NOT_FOUND_OR_UNAUTHORIZED" };
    }
    if (!tenant.owner_opt_in_verified) {
      this.recordAudit(tenant.domain_id, params.principal.subject, "private_scan", "deny", "OWNER_OPT_IN_REQUIRED", now);
      return { allowed: false, reason: "OWNER_OPT_IN_REQUIRED" };
    }
    if (params.principal.issuer !== tenant.oidc_issuer) {
      this.recordAudit(tenant.domain_id, params.principal.subject, "private_scan", "deny", "OIDC_ISSUER_MISMATCH", now);
      return { allowed: false, reason: "RESOURCE_NOT_FOUND_OR_UNAUTHORIZED" };
    }
    if (!params.principal.roles.some((r) => tenant.allowed_roles.includes(r))) {
      this.recordAudit(tenant.domain_id, params.principal.subject, "private_scan", "deny", "RBAC_ROLE_DENIED", now);
      return { allowed: false, reason: "RESOURCE_NOT_FOUND_OR_UNAUTHORIZED" };
    }
    if (!tenant.allowed_repositories.includes(params.repository)) {
      this.recordAudit(tenant.domain_id, params.principal.subject, "private_scan", "deny", "REPO_NOT_IN_INSTALLATION_SCOPE", now);
      return { allowed: false, reason: "REPO_NOT_IN_INSTALLATION_SCOPE" };
    }

    this.recordAudit(tenant.domain_id, params.principal.subject, "private_scan", "allow", "AUTHORIZED", now);
    return { allowed: true, reason: "AUTHORIZED" };
  }

  /**
   * Partitioned scope_id and storage/cache keys ensure two tenants with the exact same
   * repo name/path/commit never collide or share cache.
   */
  getPartitionedKeys(params: {
    domain_id: string;
    repository_id: string;
    kind: "skill" | "repository" | "mcp";
    path: string;
    commit: string;
  }): { scope_id: string; storage_prefix: string; cache_key: string; queue_partition: string } {
    const scope_id = computeScopeId({
      domain_id: params.domain_id,
      provider: "github",
      repository_id: params.repository_id,
      kind: params.kind,
      path: params.path
    });
    return {
      scope_id,
      storage_prefix: `tenants/${params.domain_id}/scopes/${scope_id}/`,
      cache_key: `${params.domain_id}:${scope_id}:${params.commit}`,
      queue_partition: `tenant_pool_${params.domain_id}`
    };
  }

  storeTenantReport(domainId: string, report: PublicReportV1): void {
    const store = this.tenantReports.get(domainId);
    if (!store) throw new Error("UNKNOWN_TENANT");
    store.set(report.report_id, report);
  }

  private isAuthorizedReader(tenant: TenantConfig | undefined, principal: TenantPrincipal): boolean {
    if (!tenant) return false;
    if (!principal.subject || principal.subject.trim().length === 0) return false;
    if (principal.issuer !== tenant.oidc_issuer) return false;
    return principal.roles.some((r) => tenant.allowed_roles.includes(r));
  }

  private isReportOwnedByTenant(tenant: TenantConfig, report: PublicReportV1): boolean {
    if (report.target.type === "package") {
      const pkgKey = `${report.target.ecosystem}:${report.target.canonical_name}`;
      return (tenant.allowed_packages ?? []).includes(pkgKey);
    }
    return tenant.allowed_repositories.includes(report.target.repository);
  }

  /**
   * T18: Cross-tenant or unauthorized read returns identical uniform error to avoid existence/timing oracle.
   */
  getTenantReport(principal: TenantPrincipal, reportId: string): { ok: boolean; report?: PublicReportV1; error?: string } {
    const tenant = this.tenants.get(principal.domain_id);
    if (!this.isAuthorizedReader(tenant, principal)) {
      return { ok: false, error: "RESOURCE_NOT_FOUND_OR_UNAUTHORIZED" };
    }
    const store = this.tenantReports.get(principal.domain_id);
    const found = store?.get(reportId);
    if (!found || !this.isReportOwnedByTenant(tenant!, found)) {
      return { ok: false, error: "RESOURCE_NOT_FOUND_OR_UNAUTHORIZED" };
    }
    return { ok: true, report: found };
  }

  searchTenantReports(principal: TenantPrincipal, query: string): PublicReportV1[] {
    const tenant = this.tenants.get(principal.domain_id);
    if (!this.isAuthorizedReader(tenant, principal)) return [];
    const store = this.tenantReports.get(principal.domain_id);
    if (!store) return [];
    const q = query.trim().toLowerCase();
    return [...store.values()].filter((r) => {
      if (!this.isReportOwnedByTenant(tenant!, r)) return false;
      if (!q) return true;
      const targetStr = JSON.stringify(r.target).toLowerCase();
      return targetStr.includes(q) || r.report_id.toLowerCase().includes(q);
    });
  }

  setTenantCache(domainId: string, key: string, value: string): void {
    const cache = this.tenantCache.get(domainId);
    if (!cache) throw new Error("UNKNOWN_TENANT");
    cache.set(`${domainId}:${key}`, value);
  }

  getTenantCache(domainId: string, key: string): string | null {
    return this.tenantCache.get(domainId)?.get(`${domainId}:${key}`) ?? null;
  }

  getAuditLog(domainId: string): TenantAuditEntry[] {
    return this.auditLog.filter((a) => a.domain_id === domainId);
  }
}

/**
 * 04.3c: Hard gate preventing private-domain artifacts from entering any public surface.
 */
export function assertPublicSurfaceAllowed(params: {
  domain_id: string;
  surface: PublicSurfaceName;
}): { allowed: boolean; reason?: string } {
  if (params.domain_id !== "public") {
    return {
      allowed: false,
      reason: `PRIVATE_TENANT_FORBIDDEN_ON_${params.surface.toUpperCase()}`
    };
  }
  return { allowed: true };
}
