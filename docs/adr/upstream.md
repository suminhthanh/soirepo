# Upstream Dependency & License Verification Log

Last reviewed: 2026-12-27 (pinned commits and verified OCI base digest).

| Upstream | License (per upstream) | Usage in SoiRepo | Pin / Verification Status |
|---|---|---|---|
| `python:3.12-slim` | PSF / Debian | Base image for `containers/scan/Dockerfile` | Pinned `sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76` |
| `openclaw/clawscan` | MIT | Optional multi-engine orchestrator (`v0.4.0`, `SHA256SUMS` verified) | Pinned `v0.4.0` / `76a8225d89522e5e53d3d90161a3297277e51c3d` |
| `NVIDIA/SkillSpector` | Apache-2.0 | Required static scanner (`--no-llm`) | Pinned `c41a67a6e4a1832d0af964e4880f3f930863f602` (`v2.14.0`) |
| `cisco-ai-defense/skill-scanner` | Apache-2.0 | Required static/behavioral scanner (`--use-behavioral --format json`) | Pinned `8ca4e5a880ac2b284870ea0470a352650c274d2c` (`v2.3.5.dev2`) |
| `lumtekvn/lumreels` | MIT | Optional 60s video renderer (`VIDEO_ENABLED=false` by default) | Pinned `49ac3bd2c727b4bb687155f7fb7aa62d2a8656a3` (`v0.7.0`) |
| `ossf/scorecard` | Apache-2.0 | Repo governance signals (Phase 04) | Pinned `v5.7.0` (`scorecard_checksums.txt` verified) |
| `anchore/syft`, `anchore/grype`, `google/osv-scanner` | Apache-2.0 | SBOM & advisory matching (Phase 04) | Installed `syft 1.58.0`, `grype 0.124.0`, `osv-scanner 2.8.1` |
| `ajv` / `ajv-formats` | MIT | Runtime JSON Schema 2020-12 validation | Locked in `pnpm-lock.yaml` |
| `yaml` | ISC | Policy (`policies/skills-v1.yaml`) and workflow YAML parsing | Locked in `pnpm-lock.yaml` |
| `astro`, `tailwindcss`, `pagefind` | MIT | Static registry site & client-side search (`apps/site`) | Locked in `pnpm-lock.yaml` |
| `vitest` / `typescript` / `tsx` | MIT / Apache-2.0 | Local test runner and TypeScript toolchain | Locked in `pnpm-lock.yaml` |
