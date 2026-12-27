# SoiRepo Compatibility, Schema Migration & Extension Contract (04.3d)

## 1. Public Envelope & Discriminated `TargetV1`
- Canonical public schema: `PublicReportV1` (`schema_version: "1.0"`, JSON Schema 2020-12, strict allowlist via Ajv `additionalProperties: false`).
- `TargetV1` is a discriminated union across `skill`, `repository`, `mcp`, `plugin`, `pull_request`, and `package`:
  - GitHub targets pin `repository_id`, 40-char `commit` (or `base_commit` + `head_commit` + `diff_fingerprint` for PRs), POSIX `path`, and `scope_id`.
  - Package targets pin `ecosystem`, `registry`, `canonical_name`, `version`, and integrity `digest` (`sha256:`/`sha512:`) — never a synthetic commit SHA.
- Existing v1 skill reports remain readable without breaking migrations.

## 2. Additive D1 Migrations
- Migrations under `infra/d1/migrations/` are strictly additive and ordered lexicographically (`0001_initial.sql`, `0002_phase04_phase05.sql`, `0003_remaining_local_phases.sql`).
- Destructive migrations on live data are prohibited; table constraint expansions (e.g. `targets.kind`) use non-destructive copy-and-swap preserving all rows.

## 3. CLI, Read-Only MCP & SDK Compatibility
- **CLI** (`soirepo`): supports `inspect`, `scan`, `review [--kind skill|repository|mcp|package]`, `validate`, `build-registry`, and `validate-shard` with `--json` output and stable exit codes (`0` pass, `1` policy/validation fail, `2` input/live-engine-unavailable, `3` `INCOMPLETE`).
- **GitHub Action** (`packages/action/action.yml`): offline by default, zero network upload, read-only fork PR safe, emits JSON + filtered SARIF 2.1.0.
- **Read-Only MCP Server** (`apps/mcp`): exposes strictly 5 lookup tools (`search_skills`, `get_security_report`, `check_skill_version`, `compare_skill_versions`, `get_skill_permissions`) over JSON-RPC 2.0 stdio and HTTP transports. Every report response includes `source_sha`, `stale`, and `coverage`; suppressed resources return `410`. Job creation remains a separate API.
- **TypeScript SDK** (`@soirepo/sdk`): read-only public API client supporting `ETag` (`If-None-Match` -> `304`), explicit `404`/`410` errors, and `AdapterHealthDashboard`.

## 4. Provider & Profile Extension Invariants
Swapping an AI reviewer endpoint (e.g., `openai_responses` -> `anthropic_messages`) or adding a new analysis profile (e.g., `repository-v1` -> `mcp-v1`) **MUST NOT** relax:
1. **No-execute & no-write**: untrusted source code, hooks, build scripts, or MCP servers are never executed; reviewers have zero tool/shell/MCP/GitHub-write access.
2. **Redaction & evidence binding**: only `RedactedEvidenceBundle` reaches models; every cited `evidence_id` is validated against the bundle.
3. **Quota, rights & domain isolation**: every lookup, cache entry, reservation, and artifact is partitioned by `domain_id`.
4. **Calibration honesty**: new profiles start with `profile_calibrated: false` and `score: null`, and are excluded from `recommended_scopes` until calibrated.
