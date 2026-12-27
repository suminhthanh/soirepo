# Takedown Process

- **Effective Date**: 2026-12-27
- **Operator**: Su Minh Thanh (`Vietnam`)
- **Takedown & Copyright Contact**: `su@thanh.tech`

Requests move through `received`, `triage`, `restricted`, `reviewed`,
`corrected`, `withdrawn`, `reinstated`, and `closed`. A request may restrict a
report, scope, repository, video, search shard, badge, API response, or release
asset while review is pending.

The suppression list is versioned and checked before every public route. A
suppressed resource returns `410 Gone`. Aggregates and search builds with an
older suppression version are blocked. Immutable external copies require
maintainer and provider escalation, because deletion from the SoiRepo origin
cannot remove copies already downloaded elsewhere.
