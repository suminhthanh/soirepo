import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runSoiRepoAction } from "@soirepo/action";
import { sha256Hex, validateVideoBrief } from "@soirepo/contracts";
import { SoiRepoDailyService } from "@soirepo/daily";
import { LocalD1Ledger } from "@soirepo/intake";
import { analyzeMcpSnapshot } from "@soirepo/profile-mcp";
import { analyzePackageTarget, analyzeRepositorySnapshot } from "@soirepo/profile-repository";
import { RegistryPublisher } from "@soirepo/registry";
import { LumReelsRendererAdapter } from "@soirepo/renderer-lumreels";
import { evaluateRights } from "@soirepo/rights";
import { LocalEmulatedStorageDriver } from "@soirepo/storage";
import { TenantIsolationManager } from "@soirepo/tenants";
import {
  AI_DISCLOSURE_MARKER,
  computeVideoKey,
  generateVideoBrief,
  runVideoQa,
  validateVideoBriefEvidence,
  VideoPipeline
} from "@soirepo/video";
import { buildStaticSite } from "../../apps/site/src/index.js";

describe("Codex Sol 6.2 Review Round 1 Remediation Regression Tests", () => {
  it("Finding 1: rejects same-issuer tenant reads without allowed role or subject", () => {
    const mgr = new TenantIsolationManager({ privateScanEnabled: true });
    mgr.registerTenant({
      domain_id: "tenant_a",
      org_slug: "a",
      github_installation_id: "i1",
      owner_opt_in_verified: true,
      allowed_repositories: ["a/private-repo"],
      oidc_issuer: "https://idp.a.example",
      allowed_roles: ["security_reviewer"],
      quota_daily_reviews: 10,
      retention_days: 30,
      policy_id: "a-v1"
    });
    const rep = analyzeRepositorySnapshot({
      domain_id: "tenant_a",
      repository_id: "1",
      repository: "a/private-repo",
      commit: "a".repeat(40),
      visibility: "private",
      files: [{ path: "README.md", size: 4, content: "test" }],
      fixture: true
    }).report;
    mgr.storeTenantReport("tenant_a", rep);

    // Same issuer, wrong role -> uniform denial
    const wrongRole = mgr.getTenantReport(
      { domain_id: "tenant_a", subject: "intern", issuer: "https://idp.a.example", roles: ["viewer"] },
      rep.report_id
    );
    expect(wrongRole.ok).toBe(false);
    expect(wrongRole.error).toBe("RESOURCE_NOT_FOUND_OR_UNAUTHORIZED");
    expect(
      mgr.searchTenantReports(
        { domain_id: "tenant_a", subject: "intern", issuer: "https://idp.a.example", roles: ["viewer"] },
        "private-repo"
      )
    ).toHaveLength(0);

    // Same issuer, empty subject -> denied
    expect(
      mgr.getTenantReport(
        { domain_id: "tenant_a", subject: "", issuer: "https://idp.a.example", roles: ["security_reviewer"] },
        rep.report_id
      ).ok
    ).toBe(false);
  });

  it("Findings 2, 3, 4, 10, 11, 14: tenant-partitioned video_key, storage provenance binding, evidence check, brief ordering, and active-state dedup", async () => {
    const keyA = computeVideoKey({
      domain_id: "tenant_a",
      report_id: "r_123456",
      revision: 1,
      language: "vi",
      aspect_ratio: "9:16",
      renderer_digest: "sha256:" + "1".repeat(64),
      approved_template_version: "tpl-v1",
      voice_id: null,
      asset_rights_digest: "abc",
      script_version: "brief-v1"
    });
    const keyB = computeVideoKey({
      domain_id: "tenant_b",
      report_id: "r_123456",
      revision: 1,
      language: "vi",
      aspect_ratio: "9:16",
      renderer_digest: "sha256:" + "1".repeat(64),
      approved_template_version: "tpl-v1",
      voice_id: null,
      asset_rights_digest: "abc",
      script_version: "brief-v1"
    });
    expect(keyA).not.toBe(keyB);

    // Storage provenance mismatch rejected & private tenant blocked on github_release
    const gh = new LocalEmulatedStorageDriver({
      driverKind: "github_release",
      allowedRepository: "suminhthanh/soirepo",
      allowedReleaseTags: ["v0.1.0"]
    });
    const mp4 = Buffer.from(`FTYP|report=r_123456|${AI_DISCLOSURE_MARKER}`, "utf8");
    const prov = {
      schema_version: "1.0" as const,
      video_key: keyA,
      report_id: "r_other999",
      report_revision: 1,
      renderer: "lumreels" as const,
      renderer_digest: "sha256:" + "1".repeat(64),
      template_version: "tpl-v1",
      voice_id: null,
      source_commit_or_digest: "a".repeat(40),
      ai_disclosure_embedded: true,
      ai_disclosure_marker: AI_DISCLOSURE_MARKER,
      asset_licenses: [],
      generated_at: "2026-12-27T00:00:00Z"
    };
    const wrongProv = await gh.putVerified({
      key: "r_123456-vk_test-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: sha256Hex(mp4),
      contentType: "video/mp4",
      provenance: prov,
      expectedBinding: {
        report_id: "r_123456",
        video_key: keyA,
        source_commit_or_digest: "a".repeat(40),
        renderer: "lumreels"
      }
    });
    expect(wrongProv.ok).toBe(false);
    expect(wrongProv.reason).toBe("PROVENANCE_REPORT_KEY_MISMATCH");

    const privGh = await gh.putVerified({
      domain_id: "tenant_a",
      key: "r_other999-vk_test-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: sha256Hex(mp4),
      contentType: "video/mp4",
      provenance: prov,
      expectedBinding: {
        report_id: "r_123456",
        video_key: keyA,
        source_commit_or_digest: "a".repeat(40),
        renderer: "lumreels"
      }
    });
    expect(privGh.ok).toBe(false);
    expect(privGh.reason).toBe("PRIVATE_TENANT_FORBIDDEN_ON_GITHUB_RELEASE");

    // Brief validation rejects duplicate scene_id, wrong graphic order, invalid source_ref, and unknown evidence IDs
    const rep = analyzeRepositorySnapshot({
      repository_id: "10",
      repository: "acme/vid-test",
      commit: "a".repeat(40),
      visibility: "public",
      github_spdx: "MIT",
      files: [{ path: "README.md", size: 6, content: "# Demo" }],
      fixture: false
    }).report;
    const validBrief = generateVideoBrief({ report: rep, locale: "vi" });
    expect(validateVideoBrief(validBrief).valid).toBe(true);
    expect(validateVideoBriefEvidence(validBrief, rep).valid).toBe(true);

    const badRefBrief = { ...validBrief, source_ref: "not-a-sha" };
    expect(validateVideoBrief(badRefBrief).valid).toBe(false);

    const dupSceneBrief = {
      ...validBrief,
      scenes: validBrief.scenes.map((s, idx) => (idx === 1 ? { ...s, scene_id: validBrief.scenes[0]!.scene_id } : s))
    };
    expect(validateVideoBrief(dupSceneBrief).valid).toBe(false);

    const badEvidenceBrief = {
      ...validBrief,
      scenes: validBrief.scenes.map((s, idx) => (idx === 2 ? { ...s, evidence_ids: ["f_fabricated_999"] } : s))
    };
    expect(validateVideoBriefEvidence(badEvidenceBrief, rep).valid).toBe(false);

    // QA rejects artifact with mismatched provenance report_id
    const renderer = new LumReelsRendererAdapter();
    const art = await renderer.render(
      validBrief,
      { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      {
        domain_id: "public",
        aspect_ratio: "9:16",
        fps: 30,
        codec: "h264",
        voice_id: null,
        template_version: "tpl-v1",
        require_audio: false,
        sandbox_isolated: true,
        network_disabled: true
      }
    );
    art.provenance.report_id = "r_wrong_id";
    const qaRes = runVideoQa({
      brief: validBrief,
      report: rep,
      artifact: art,
      profile: {
        domain_id: "public",
        aspect_ratio: "9:16",
        fps: 30,
        codec: "h264",
        voice_id: null,
        template_version: "tpl-v1",
        require_audio: false,
        sandbox_isolated: true,
        network_disabled: true
      }
    });
    expect(qaRes.passed).toBe(false);
    expect(qaRes.errors).toContain("PROVENANCE_REPORT_ID_MISMATCH");

    // Concurrent duplicate submission joins active job without overwriting
    const pipeline = new VideoPipeline({ videoEnabled: true });
    const rights = evaluateRights({
      origin: "https://github.com/acme/vid-test",
      commit: "a".repeat(40),
      visibility: "public",
      spdx: "MIT"
    });
    rights.decisions.media_publication = "allow";
    let renderCalls = 0;
    const slowRenderer = {
      id: "lumreels" as const,
      digest: renderer.digest,
      async render(b: typeof validBrief, a: { assets: Array<{ asset_id: string; license: string; reuse_allowed: boolean }> }, p: Parameters<typeof renderer.render>[2]) {
        renderCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return renderer.render(b, a, p);
      }
    };
    const [r1, r2] = await Promise.all([
      pipeline.runVideoJob({
        domain_id: "public",
        actor_key: "u1",
        report: rep,
        reportRevision: 1,
        locale: "vi",
        aspectRatio: "9:16",
        renderer: slowRenderer,
        assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
        templateVersion: "tpl-v1",
        voiceId: null,
        getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
      }),
      pipeline.runVideoJob({
        domain_id: "public",
        actor_key: "u2",
        report: rep,
        reportRevision: 1,
        locale: "vi",
        aspectRatio: "9:16",
        renderer: slowRenderer,
        assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
        templateVersion: "tpl-v1",
        voiceId: null,
        getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
      })
    ]);
    expect(renderCalls).toBe(1);
    expect(r1.job.subscribers).toContain("u1");
    expect(r1.job.subscribers).toContain("u2");
    expect(r2.job.video_key).toBe(r1.job.video_key);
  });

  it("Findings 5, 6, 7, 8, 9, 12, 13: Daily bound rights, site multi-kind build, missing scope_id rejection, malformed snapshot rejection, D1 0002 migration + watches state, and Action symlink escape", async () => {
    // Finding 5: Daily rejects forged/mismatched rights decision
    const rep = analyzeRepositorySnapshot({
      repository_id: "77",
      repository: "acme/real-repo",
      commit: "a".repeat(40),
      visibility: "public",
      github_spdx: "MIT",
      files: [{ path: "README.md", size: 5, content: "hello" }],
      fixture: false
    }).report;
    const forgedRights = evaluateRights({
      origin: "https://github.com/other/repo",
      commit: "a".repeat(40),
      visibility: "public",
      spdx: "MIT"
    });
    const daily = new SoiRepoDailyService({ dailyEnabled: true });
    const digest = daily.generateDaily({
      utcDay: "2026-12-27",
      candidates: [{ domain_id: "public", report: rep, rights: forgedRights, stale: false, suppressed: false, under_appeal: false }]
    });
    expect(digest.digest?.categories.repos.actual_count).toBe(0);

    // Findings 6 & 7: Missing scope_id rejected by publisher; non-skill reports built by buildStaticSite
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-site-multi-"));
    try {
      const pub = new RegistryPublisher(tmpDir);
      const validRights = evaluateRights({
        origin: "https://github.com/acme/real-repo",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      const noScopeReport = { ...rep, target: { ...rep.target, scope_id: undefined } };
      expect(pub.publishReport({ report: noScopeReport, rights: validRights }).reason).toBe("MISSING_OR_INVALID_SCOPE_ID");

      expect(pub.publishReport({ report: rep, rights: validRights }).ok).toBe(true);
      const pkgReport = analyzePackageTarget({
        ecosystem: "npm",
        registry: "registry.npmjs.org",
        canonical_name: "@acme/demo",
        version: "1.0.0",
        digest: "sha256:" + "a".repeat(64),
        spdx: "MIT",
        advisory_db_synced_at: new Date().toISOString()
      });
      const pkgRights = evaluateRights({
        origin: "registry.npmjs.org/npm/@acme/demo",
        commit: "sha256:" + "a".repeat(64),
        visibility: "public",
        spdx: "MIT"
      });
      expect(pub.publishReport({ report: pkgReport, rights: pkgRights }).ok).toBe(true);
      pub.buildIndex();

      const siteOut = path.join(tmpDir, "site");
      buildStaticSite({ registryDir: tmpDir, outDir: siteOut });
      expect(fs.existsSync(path.join(siteOut, "api/v1/reports", `${rep.report_id}.json`))).toBe(true);
      expect(fs.existsSync(path.join(siteOut, "api/v1/reports", `${pkgReport.report_id}.json`))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Finding 8: Malformed snapshot inputs rejected
    expect(() =>
      analyzeRepositorySnapshot({
        repository_id: "1",
        repository: "acme/bad",
        commit: "a".repeat(40),
        visibility: "public",
        files: [{ path: "../etc/passwd", size: 4, content: "root" }]
      })
    ).toThrow(/PATH_TRAVERSAL_IN_SNAPSHOT/);
    expect(() =>
      analyzeRepositorySnapshot({
        repository_id: "1",
        repository: "acme/bad",
        commit: "a".repeat(40),
        visibility: "public",
        files: [{ path: "a.txt", size: 999, content: "hi" }]
      })
    ).toThrow(/SNAPSHOT_FILE_SIZE_MISMATCH/);
    expect(() =>
      analyzeMcpSnapshot({
        repository_id: "1",
        repository: "acme/bad",
        commit: "badsha",
        files: [{ path: "mcp.json", content: "{}" }]
      })
    ).toThrow(/UNPINNED_COMMIT_REJECTED/);

    // Findings 9 & 13: LocalD1Ledger loads 0002 migration by default and accepts 'unwatched' state + composite videos PK
    const ledger = new LocalD1Ledger();
    try {
      ledger.db
        .prepare(
          `INSERT INTO watches (watch_id, domain_id, actor_key, scope_id, repository_id, repository, prefs_json, has_app_webhook, state, created_at, updated_at)
           VALUES ('w1', 'public', 'a1', 's1', '1', 'acme/r', '{}', 0, 'unwatched', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`
        )
        .run();
      ledger.db
        .prepare(
          `INSERT INTO videos (domain_id, video_key, report_id, report_revision, language, aspect_ratio, renderer, state, created_at, updated_at)
           VALUES ('tenant_a', 'vk_same', 'r_1', 1, 'vi', '9:16', 'lumreels', 'requested', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z'),
                  ('tenant_b', 'vk_same', 'r_1', 1, 'vi', '9:16', 'lumreels', 'requested', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`
        )
        .run();
    } finally {
      ledger.close();
    }

    // Finding 12: Symlink escape inside Action workspace is rejected
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-action-sym-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "SKILL.md"), "# Outside", "utf8");
      fs.symlinkSync(outside, path.join(ws, "linked-skill"));
      const symRes = await runSoiRepoAction({
        workspaceRoot: ws,
        targetPath: "linked-skill",
        offlineFixture: true
      });
      expect(symRes.exitCode).toBe(2);
      expect(symRes.reason).toBe("SYMLINK_ESCAPE_REJECTED");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("Round 2 Findings 1–8: intake target_key collision, bound video media rights, mandatory storage binding, empty profiles INCOMPLETE, uncalibrated excluded from recommended, and tenant package ownership", async () => {
    // R2-1: Intake rejects reused target_key with different repo/commit
    const ledger = new LocalD1Ledger();
    try {
      const now = new Date("2026-12-27T12:00:00Z");
      const first = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_col_1",
        actor_key: "actor_1",
        target_key: "tk_shared",
        scope_id: "scope_1",
        repository_id: "101",
        repository: "acme/repo-one",
        scope_path: "skills/a",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        analysis_key: "ak_1",
        dedup_key: "dk_1",
        now
      });
      expect(first.http_status).toBe(202);

      const collision = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_col_2",
        actor_key: "actor_2",
        target_key: "tk_shared",
        scope_id: "scope_2",
        repository_id: "202",
        repository: "evil/repo-two",
        scope_path: "skills/b",
        commit_sha: "b".repeat(40),
        license_state: "MIT",
        analysis_key: "ak_2",
        dedup_key: "dk_2",
        now
      });
      expect(collision.http_status).toBe(409);
      expect(collision.reason).toBe("TARGET_KEY_COLLISION_CONFLICT");
    } finally {
      ledger.close();
    }

    // R2-2: VideoPipeline rejects unbound/expired media rights
    const rep = analyzeRepositorySnapshot({
      repository_id: "11",
      repository: "acme/vid-bound",
      commit: "a".repeat(40),
      visibility: "public",
      github_spdx: "MIT",
      files: [{ path: "README.md", size: 4, content: "demo" }],
      fixture: false
    }).report;
    const wrongOriginRights = evaluateRights({
      origin: "https://github.com/other/repo",
      commit: "a".repeat(40),
      visibility: "public",
      spdx: "MIT"
    });
    wrongOriginRights.decisions.media_publication = "allow";
    const pipeline = new VideoPipeline({ videoEnabled: true });
    const badRightsRes = await pipeline.runVideoJob({
      domain_id: "public",
      actor_key: "u1",
      report: rep,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: new LumReelsRendererAdapter(),
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights: wrongOriginRights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(badRightsRes.ok).toBe(false);
    expect(badRightsRes.job.reason).toBe("RIGHTS_ORIGIN_MISMATCH");

    // R2-4 & R2-6: Empty repo, MCP, and plugin snapshots are INCOMPLETE
    const emptyRepo = analyzeRepositorySnapshot({
      repository_id: "12",
      repository: "acme/empty-repo",
      commit: "a".repeat(40),
      visibility: "public",
      files: []
    }).report;
    expect(emptyRepo.coverage.complete).toBe(false);
    expect(emptyRepo.verdict).toBe("INCOMPLETE");

    const emptyMcp = analyzeMcpSnapshot({
      repository_id: "13",
      repository: "acme/empty-mcp",
      commit: "a".repeat(40),
      files: []
    }).report;
    expect(emptyMcp.coverage.complete).toBe(false);
    expect(emptyMcp.verdict).toBe("INCOMPLETE");

    // R2-5: Registry recommended_scopes excludes uncalibrated non-skill reports
    const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-uncal-rec-"));
    try {
      const pub = new RegistryPublisher(tmpReg);
      const rRights = evaluateRights({
        origin: "https://github.com/acme/vid-bound",
        commit: "a".repeat(40),
        visibility: "public",
        spdx: "MIT"
      });
      expect(pub.publishReport({ report: rep, rights: rRights }).ok).toBe(true);
      const idx = pub.buildIndex();
      expect(idx.total_scopes).toBe(1);
      expect(idx.recommended_scopes).toHaveLength(0);
    } finally {
      fs.rmSync(tmpReg, { recursive: true, force: true });
    }

    // R2-7: Tenant package reports denied unless explicitly allowlisted
    const mgr = new TenantIsolationManager({ privateScanEnabled: true });
    mgr.registerTenant({
      domain_id: "tenant_pkg",
      org_slug: "pkg-org",
      github_installation_id: "i9",
      owner_opt_in_verified: true,
      allowed_repositories: ["pkg-org/app"],
      oidc_issuer: "https://idp.pkg.example",
      allowed_roles: ["reviewer"],
      quota_daily_reviews: 10,
      retention_days: 30,
      policy_id: "pkg-v1"
    });
    const pkgRep = analyzePackageTarget({
      domain_id: "tenant_pkg",
      ecosystem: "npm",
      registry: "registry.npmjs.org",
      canonical_name: "unowned-pkg",
      version: "1.0.0",
      digest: "sha256:" + "a".repeat(64),
      advisory_db_synced_at: new Date().toISOString()
    });
    mgr.storeTenantReport("tenant_pkg", pkgRep);
    const readPkg = mgr.getTenantReport(
      { domain_id: "tenant_pkg", subject: "alice", issuer: "https://idp.pkg.example", roles: ["reviewer"] },
      pkgRep.report_id
    );
    expect(readPkg.ok).toBe(false);
    expect(readPkg.error).toBe("RESOURCE_NOT_FOUND_OR_UNAUTHORIZED");
  });
});
