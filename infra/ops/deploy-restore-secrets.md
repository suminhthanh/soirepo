# SoiRepo Deployment, Backup/Restore & Secret Rotation Guide

Status: `LOCAL / STAGING RUNBOOK — DO NOT ACTIVATE PRODUCTION WITHOUT OWNER SIGN-OFF`

## 1. Environment Separation
- Maintain completely isolated environments (`local`, `staging`, `production`) with separate GitHub Apps, Telegram bots, D1 databases, Queues, buckets, DNS records, and encryption keys.
- Production MUST reject `AI_REVIEWER=fixture`, `localhost` endpoints, shared cross-role tokens, plain HTTP provider URLs, and approval-bypass modes.
- Keep production feature flags disabled until their corresponding release gates pass:
  - `PUBLICATION_ENABLED=false`
  - `ALLOW_UPSTREAM_SCAN_IN_ACTIONS=false`
  - `VIDEO_ENABLED=false`
  - `DAILY_ENABLED=false`
  - `PRIVATE_SCAN_ENABLED=false`

## 2. Secret Isolation & Rotation
- Store `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `AI_API_KEY`, HMAC pseudonym keys, and AES-256-GCM contact encryption keys exclusively in per-component secret stores — NEVER in `.env` files committed to Git, scan containers, prompts, logs, or reports.
- **Pseudonym HMAC key rotation (02.3e)**:
  1. Provision new key version (`v2`) alongside previous version (`v1`).
  2. Call `registerActorKeyRotation(domain_id, v2Key, v1Key)` during the dual-read window so daily UTC quota sums across both keys and never grants double quota on rotation day.
  3. After the 72h quota reconciliation window, retire `v1` from active writes.
- **Contact encryption key rotation**: increment `key_version` (`k2`) for new rows in `contacts`; purge old ciphertext automatically after TTL (`runRetentionPurge`).

## 3. Backup, Restore & Tombstone Replay (R3d / T21)
1. Store encrypted D1 backups on a 30-day rolling schedule separate from the independent `deletion_tombstones` log.
2. When restoring a D1 backup in staging or production:
   - Keep `INTAKE_ENABLED=false` and `PUBLICATION_ENABLED=false`.
   - Restore the D1 snapshot.
   - **Mandatory**: Replay EVERY record from the external `deletion_tombstones` store via `deleteActorWithTombstone(...)` BEFORE re-enabling intake, notifications, or watches so deleted actors can never be resurrected from older backups.
   - Verify `SuppressionEdgeGuard` serves the latest `suppression_version` (blocking any stale static site/search shards).
3. Rebuild the static site strictly from the verified public Git registry snapshot (`pnpm build:site`).

## 4. Emergency Rollback
1. Set `INTAKE_ENABLED=false` and `PUBLICATION_ENABLED=false`.
2. Drain or revoke in-flight worker leases (`reconcile()`).
3. Roll back to the previous verified OCI digest, policy version, and site snapshot **only after** verifying `suppression_version` parity.
4. Never run destructive SQL migrations on live D1 data.
