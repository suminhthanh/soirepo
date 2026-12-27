# ADR 0002: Static Scanner Adapters and Fail-Closed Sandbox

- **Status**: Accepted
- **Date**: 2026-12-27

## Context
Target skills and repositories are untrusted input. Running scanner tools with host network access, provider API keys, or auto-discovered agent configs (`.clawscan.yml`, `AGENTS.md`, `CLAUDE.md`, `SKILL.md`) risks prompt injection, secret exfiltration, or arbitrary code execution.

## Decision
1. Use NVIDIA SkillSpector (`--no-llm`) and Cisco Skill Scanner (`--use-behavioral --format json`) as required static engines, optionally orchestrated via ClawScan with a SoiRepo-managed profile.
2. Execute live scanners exclusively inside a disposable, unprivileged (`65532:65532`), read-only rootfs, `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, bounded tmpfs/CPU/RAM/PIDs OCI container pinned by `sha256` digest, with zero Docker socket mounts and stripped provider environment variables.
3. Fail closed if sandbox isolation cannot be established or if any required engine times out, errors, or returns empty stdout -> verdict `INCOMPLETE`, `score: null`.
4. Provide deterministic offline fixture adapters (`version: "fixture"`) for local development and CI tests, strictly blocked from publication.

## Fallback
If ClawScan hides per-engine coverage metadata, invoke SkillSpector and Cisco Skill Scanner CLIs directly inside the same sandbox container via `@soirepo/scanners`.
