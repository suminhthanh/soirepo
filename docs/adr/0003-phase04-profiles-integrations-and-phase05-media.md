# ADR 0003: Phase 04 Profiles, Integrations, Tenant Isolation & Phase 05 Optional Media Pipeline

- **Status**: Accepted (offline/fixture-backed baseline; live upstream binaries & hosting pending authorization)
- **Date**: 2026-12-27

## Context

Phase 04 extends SoiRepo from SoiSkill (`type: "skill"`) to general repositories, MCP servers, agent plugins/rules, pull requests, packages (`npm`, `pypi`, `oci`), proactive `/watch`, GitHub Action, read-only MCP server + SDK, and multi-tenant private repository isolation. Phase 05 adds an optional, disabled-by-default (`VIDEO_ENABLED=false`) 60-second video pipeline, verified storage/withdrawal drivers, and disabled-by-default (`DAILY_ENABLED=false`) SoiRepo Daily.

## Decisions

1. **`TargetV1` Discriminated Union (`packages/contracts`)**
   - Replaced single-kind `skill` target with a strict JSON Schema 2020-12 `oneOf` union (`skill | repository | mcp | plugin | pull_request | package`).
   - Preserved 100% backwards compatibility with Phase 01–03 `skill` reports.
   - Enforced `profile_calibrated: false` => `score === null` so uncalibrated profiles cannot be compared against calibrated SoiSkill scores or enter `recommended_scopes`.
   - Package targets use pinned `version` + `digest` (`sha256:`/`sha512:`), never fake Git commit SHAs.

2. **Static-Only Profiles & Upstream Tooling Boundaries (`packages/profiles/{repository,mcp}`)**
   - Repository inventory models [Licensee](https://github.com/licensee/licensee) (MIT) and [Linguist](https://github.com/github-linguist/linguist) (MIT) signals without executing target code, build steps, or installers.
   - Package analysis models [Syft](https://github.com/anchore/syft), [OSV-Scanner](https://github.com/google/osv-scanner), [Grype](https://github.com/anchore/grype), and [OpenSSF Scorecard](https://github.com/ossf/scorecard) (all Apache-2.0) with allowlisted official registries, digest pinning, and stale-DB `INCOMPLETE` gating.
   - MCP/plugin inspection is strictly static-only; dynamic tool registrations or empty snapshots are marked `INCOMPLETE` with `score: null`.

3. **Proactive `/watch`, Integrations & Tenant Isolation (`packages/watch`, `packages/action`, `apps/mcp`, `packages/sdk`, `packages/tenants`)**
   - `/watch` requires DM + explicit consent, coalesces watchers per target, uses a separate maintenance budget (never deducting user review quota), and stops immediately on unwatch, consent revoke, repo turning private, or takedown.
   - `packages/action` runs offline by default (no code upload, read-only fork PR safe, symlink-escape rejection, distinct exit codes `0/1/2/3`, filtered SARIF 2.1.0).
   - `apps/mcp` exposes strictly 5 read-only tools over sanitized public data with `SuppressionEdgeGuard` enforcement (`410 Gone`), separated from job-creation APIs.
   - `packages/tenants` defaults `PRIVATE_SCAN_ENABLED=false` and `billing_enabled=false`, enforces owner opt-in + OIDC issuer + RBAC + repo/package allowlists, partitions keys/storage/cache by `domain_id`, returns uniform denial errors to prevent existence leaks, and blocks private data from all public surfaces.

4. **Optional 60s Video Pipeline, Storage & Daily (`packages/video`, `renderers/*`, `packages/storage`, `packages/daily`, `apps/media-worker`)**
   - `VIDEO_ENABLED=false` and `DAILY_ENABLED=false` by default; video failures never block or modify review delivery or review quota.
   - `renderers/lumreels` and `renderers/explainer-video` share `VideoRendererAdapter`, consume only filtered `VideoBriefV1`, strip upstream `LR_REPO`/`--clobber` write behavior, require isolated no-network execution, and embed machine-readable `SOIREPO_AI_DISCLOSURE_V1` metadata.
   - `StorageDriver` (`github_release | r2 | s3 | minio`) enforces destination repo allowlist (`suminhthanh/soirepo`), mandatory provenance binding, no-clobber digest checks, 1,000-file release cap, immutable-release guard, post-upload SHA-256 + AI marker read-back verification, and immediate withdrawal + CDN purge + re-publish blocking.
   - `SoiRepoDailyService` binds rights with `canPublishReportForTarget`, filters private/stale/suppressed/appealed/incomplete reports, uses 0 user review quota, and emits strictly draft-only social copy requiring manual editor confirmation.

## Fallback & Reversibility

- Every Phase 04/05 capability is gated by independent feature flags (`PRIVATE_SCAN_ENABLED=false`, `VIDEO_ENABLED=false`, `DAILY_ENABLED=false`).
- Additive SQLite/D1 migration `infra/d1/migrations/0002_phase04_phase05.sql` preserves all Phase 01–03 tables.
- Live upstream binaries (`syft`, `osv-scanner`, `grype`, `lumreels`, `ffmpeg`/`ffprobe`) and live GitHub/R2/S3 storage adapters plug behind the verified interfaces without changing canonical schemas.
