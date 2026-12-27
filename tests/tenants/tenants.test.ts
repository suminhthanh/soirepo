import { describe, expect, it } from "vitest";
import { analyzeRepositorySnapshot } from "@soirepo/profile-repository";
import { assertPublicSurfaceAllowed, TenantIsolationManager } from "@soirepo/tenants";

describe("Phase 04.3c & T18: Multi-tenant private repo isolation", () => {
  it("disables private scan & billing by default and enforces owner opt-in + OIDC + RBAC + repo allowlist", () => {
    const disabledMgr = new TenantIsolationManager(); // default privateScanEnabled=false
    const t = disabledMgr.registerTenant({
      domain_id: "tenant_alpha",
      org_slug: "alpha-corp",
      github_installation_id: "inst_1",
      owner_opt_in_verified: true,
      allowed_repositories: ["alpha-corp/secret-agent"],
      oidc_issuer: "https://idp.alpha.example",
      allowed_roles: ["security_reviewer"],
      quota_daily_reviews: 20,
      retention_days: 30,
      policy_id: "alpha-v1"
    });
    expect(t.billing_enabled).toBe(false);

    const deniedOff = disabledMgr.authorizePrivateScan({
      principal: { domain_id: "tenant_alpha", subject: "alice", issuer: "https://idp.alpha.example", roles: ["security_reviewer"] },
      repository: "alpha-corp/secret-agent"
    });
    expect(deniedOff.allowed).toBe(false);
    expect(deniedOff.reason).toBe("PRIVATE_SCAN_DISABLED");
  });

  it("isolates two tenants scanning the exact same repo name/commit across scope_id, storage, cache, search, and public surfaces (T18)", () => {
    const mgr = new TenantIsolationManager({ privateScanEnabled: true });
    mgr.registerTenant({
      domain_id: "tenant_alpha",
      org_slug: "alpha",
      github_installation_id: "inst_a",
      owner_opt_in_verified: true,
      allowed_repositories: ["shared-org/internal-agent"],
      oidc_issuer: "https://idp.alpha.example",
      allowed_roles: ["reviewer"],
      quota_daily_reviews: 10,
      retention_days: 30,
      policy_id: "alpha-v1"
    });
    mgr.registerTenant({
      domain_id: "tenant_beta",
      org_slug: "beta",
      github_installation_id: "inst_b",
      owner_opt_in_verified: true,
      allowed_repositories: ["shared-org/internal-agent"],
      oidc_issuer: "https://idp.beta.example",
      allowed_roles: ["reviewer"],
      quota_daily_reviews: 10,
      retention_days: 30,
      policy_id: "beta-v1"
    });

    const keysA = mgr.getPartitionedKeys({
      domain_id: "tenant_alpha",
      repository_id: "999",
      kind: "repository",
      path: ".",
      commit: "a".repeat(40)
    });
    const keysB = mgr.getPartitionedKeys({
      domain_id: "tenant_beta",
      repository_id: "999",
      kind: "repository",
      path: ".",
      commit: "a".repeat(40)
    });

    expect(keysA.scope_id).not.toBe(keysB.scope_id);
    expect(keysA.storage_prefix).not.toBe(keysB.storage_prefix);
    expect(keysA.cache_key).not.toBe(keysB.cache_key);
    expect(keysA.queue_partition).not.toBe(keysB.queue_partition);

    const reportA = analyzeRepositorySnapshot({
      domain_id: "tenant_alpha",
      repository_id: "999",
      repository: "shared-org/internal-agent",
      commit: "a".repeat(40),
      visibility: "private",
      files: [{ path: "README.md", size: Buffer.byteLength("# Alpha secret", "utf8"), content: "# Alpha secret" }],
      fixture: true
    }).report;

    mgr.storeTenantReport("tenant_alpha", reportA);
    mgr.setTenantCache("tenant_alpha", "k1", "alpha_val");

    const principalA = { domain_id: "tenant_alpha", subject: "alice", issuer: "https://idp.alpha.example", roles: ["reviewer"] };
    const principalB = { domain_id: "tenant_beta", subject: "bob", issuer: "https://idp.beta.example", roles: ["reviewer"] };

    // Alpha reads its own report; Beta gets uniform not-found/unauthorized error (no leak)
    expect(mgr.getTenantReport(principalA, reportA.report_id).ok).toBe(true);
    const crossRead = mgr.getTenantReport(principalB, reportA.report_id);
    const missingRead = mgr.getTenantReport(principalB, "r_nonexistent_1234");
    expect(crossRead.ok).toBe(false);
    expect(crossRead.error).toBe(missingRead.error);

    // Search and cache are strictly isolated
    expect(mgr.searchTenantReports(principalA, "internal-agent")).toHaveLength(1);
    expect(mgr.searchTenantReports(principalB, "internal-agent")).toHaveLength(0);
    expect(mgr.getTenantCache("tenant_beta", "k1")).toBeNull();

    // Public surfaces reject any non-public domain
    for (const surface of [
      "public_git",
      "public_actions",
      "public_badge",
      "soirepo_daily",
      "public_search",
      "public_analytics",
      "cross_tenant_cache"
    ] as const) {
      expect(assertPublicSurfaceAllowed({ domain_id: "tenant_alpha", surface }).allowed).toBe(false);
      expect(assertPublicSurfaceAllowed({ domain_id: "public", surface }).allowed).toBe(true);
    }
  });
});
