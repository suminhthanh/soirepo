# ADR 0004: Remaining phase boundaries and live-validation gates

- Status Accepted for local implementation
- Date 2026-12-27

## Decision

External transports are injected behind small interfaces. Local tests use
owned fixtures, deterministic emulators, or a fake transport. A live provider,
scanner, runner, Telegram endpoint, storage bucket, or renderer is only enabled
after its endpoint, credential scope, image or binary digest, and redaction
probe are recorded in `docs/progress.md`.

GitHub source snapshots are pinned to a full commit before tree or blob fetch.
Engine execution requires a pinned OCI digest and a no-network sandbox. AI
review receives the redacted evidence bundle only. Registry publication and
media storage perform rights, suppression, provenance, digest, and idempotency
checks before any write.

## Alternatives considered

Direct calls from the gateway were rejected because they would mix admission,
network access, and provider failure handling. Unpinned `latest` images and
source-selected commands were rejected because they weaken reproducibility and
allow untrusted input to change execution.

## Reversal

An adapter can be disabled by configuration and replaced with the fixture
transport without changing `PublicReportV1`, `TargetV1`, `ExecutionRequestV1`,
`VideoBriefV1`, or `StorageDriver` contracts.

