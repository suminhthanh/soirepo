# SoiRepo Privacy Notice

- **Effective Date**: 2026-12-27
- **Operator**: Su Minh Thanh
- **Jurisdiction**: Vietnam
- **Service Surface**: `https://soirepo.zerobin.cc` · `@SoiRepoBot`
- **Privacy & Data Deletion Contact**: `su@thanh.tech`

SoiRepo processes a GitHub locator, a pinned public commit, a selected scope,
and the minimum delivery reference needed to return a result. Telegram message
text is parsed locally for a URL and a bounded focus value. Raw chat text is not
sent to a model, stored in the registry, or used as training data.

## Data flow and sub-processors

The operational flow is: Telegram ingress → Cloudflare Workers / D1 / Queues
consent and quota ledger → GitHub public API fetch → isolated static OCI
scanning → redacted evidence AI review (`api.zerobin.cc`) → report validation →
optional delivery and Cloudflare Pages / R2 distribution. Private tenant data
stays on tenant-partitioned workers and does not enter public indexes, badges,
Daily, or analytics.

## Retention and user rights

Raw updates remain in memory where possible. Replay records (48h), nonces and
guest links (24h), delivery contact references (+24h after delivery or 72h on
failure), quota pseudonyms (up to 72h after the original UTC day), operational
logs (7 days), source scratch space (deleted immediately after attempt / 60m
watchdog), and staging objects (24h) are purged by independent jobs.

Users may revoke consent (`/revoke`) or request full deletion (`/delete` in DM
or via `su@thanh.tech`) at any time. `/delete` revokes consent, stops delivery,
cancels watches, purges encrypted contact material, and writes a restoration
tombstone to prevent re-activation on backup restore.
