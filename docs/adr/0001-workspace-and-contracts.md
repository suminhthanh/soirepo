# ADR 0001: Workspace Architecture, Contracts, and Schema Validation

- **Status**: Accepted
- **Date**: 2026-12-27

## Context
SoiRepo requires strict separation between internal operational state (D1, raw scanner metrics, encrypted contacts) and public published reports (`PublicReportV1`), with zero unknown fields, deterministic hashing, and identical JSON/Markdown conclusions across CLI, Telegram bot, and static web.

## Decision
1. Use a `pnpm` TypeScript workspace (Node >= 22, ESM `NodeNext`, Vitest).
2. Define canonical JSON Schema 2020-12 schemas in `@soirepo/contracts` with `additionalProperties: false` and runtime validation via `ajv` (`Ajv2020`) + `ajv-formats`.
3. Enforce semantic invariants beyond structural schema (e.g., `INCOMPLETE` and `BLOCKED` MUST have `score === null`; fixture reports MUST be rejected by publisher gates).
4. Use `node:sqlite` (`DatabaseSync`) locally for real SQLite transaction/constraint/partial-unique-index emulation of Cloudflare D1 migrations.

## Fallback
If Cloudflare D1 `wrangler` local emulator is required in staging CI, the same SQL migration files under `infra/d1/migrations/` apply directly to D1 without schema changes.
