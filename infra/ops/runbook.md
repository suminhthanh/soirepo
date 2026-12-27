# SoiRepo Operations & Emergency Kill-Switch Runbook (03.5f–03.5g)

## Kill Switches
- `INTAKE_ENABLED`: stops new submissions while preserving read-only status/cache lookups.
- `PUBLICATION_ENABLED`: stops registry publisher writes.
- `AI_REVIEWER`: defaults to `fixture` locally; production rejects `fixture` and localhost.
- `VIDEO_ENABLED`: `false` by default; independent of review delivery.
- `ALLOW_UPSTREAM_SCAN_IN_ACTIONS`: `false` by default.

## Suppression & Takedown Enforcement (03.5g)
- Suppression list is served independently of static site builds and CDN caches.
- Adding a suppression increments `suppression_version`, immediately returning `410 Gone` for targeted reports/scopes and failing closed (`503`) on stale search shards / aggregate APIs until a clean rebuild completes.
- Rollback to an older static snapshot with a stale `suppression_version` is blocked by `SuppressionEdgeGuard`.
