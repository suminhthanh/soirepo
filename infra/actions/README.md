# SoiRepo GitHub Actions Policy & Allowlist (`infra/actions`)

This directory records the versioned execution boundaries for GitHub Actions workflows on `suminhthanh/soirepo`:

1. **Zero on-demand service work in Actions**: `SERVICE_EXECUTOR=external` is permanent; Telegram requests, private scans, video renders, and SoiRepo Daily never execute in GitHub Actions.
2. **Default-closed permissions**: Every workflow declares top-level `permissions: {}` and grants minimal read-only permissions per job.
3. **Supply-chain pinning**: Every external action `uses:` is pinned to a reviewed 40-char commit SHA; `persist-credentials: false` is mandatory on every `actions/checkout`.
4. **DCO enforcement**: `pr-checks.yml` verifies `Signed-off-by:` trailers (DCO 1.1) on pull-request commits without executing untrusted fork hooks.
5. **Bounded batching**: `registry-batch.yml` caps batches at 24 items, `max-parallel: 4`, `fail-fast: false`, `timeout-minutes: 10`, reading only committed trusted manifests from `main`.
