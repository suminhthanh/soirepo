# ADR 0006 · Replacing Self-Hosted Runners (03.4) with GitHub-Hosted Actions + Cloudflare and Read-Only Reviewer Container

- **Date**: 2026-12-28
- **Status**: Accepted
- **Scope**: Phase 03 (`03.4` self-hosted runner replacement), Phase 01 (`01.4b–01.4c` isolated reviewer CLI container), Production deployment (`soirepo.zerobin.cc`, `@SoiRepoBot`)

## Context

`plan.md` originally specified `03.4` self-hosted JIT VM runners in a private infrastructure repository for running containerized static scans and isolated AI review workloads. Operating a dedicated VM controller, cloud network firewall, metadata-service blocker, and orphan-VM watchdog adds significant operational overhead and attack surface for a single-maintainer community service, while GitHub-hosted `ubuntu-24.04` runners + Cloudflare Workers/D1/Queues/Pages provide ephemeral, single-job VMs out of the box with zero persistent host state.

Similarly, running AI reviewer CLIs (`@openai/codex` and `@anthropic-ai/claude-code`) directly on a host or runner risks accidental tool/shell execution, local credential discovery, or workspace mutation when inspecting untrusted skill content.

## Decision

1. **No Self-Hosted Runners (`03.4` Superseded)**:
   - On-demand Telegram review workloads run on **ephemeral GitHub-hosted `ubuntu-24.04` runners** via `.github/workflows/telegram-review.yml` (`workflow_dispatch` triggered by the Cloudflare Worker gateway on admission or 5-minute cron reconciliation).
   - No `self-hosted` runner labels exist anywhere in `.github/workflows/*` (enforced by `tests/actions/actions.test.ts`).
   - No second Cloudflare stack is created; the single production Worker (`soirepo-gateway`, `APP_ENV=production`, `workers_dev=false`, `observability.enabled=true`) owns D1 (`soirepo-db`), Queues (`soirepo-work-queue` / `soirepo-work-dlq`), R2 (`soirepo-media`), and live custom routes on `soirepo.zerobin.cc` (`/healthz`, `/hooks/*`, `/internal/*`, `/status/*`, `/r/*`, `/api/v1/badges/*`, `/api/v1/reports/*`).
   - Static site builds and Cloudflare Pages deployments (`soirepo-site`) are closed-loop via `.github/workflows/site.yml`.
   - `VIDEO_ENABLED=false`, `DAILY_ENABLED=false`, and `PRIVATE_SCAN_ENABLED=false` remain disabled by default.

2. **Pinned, Isolated Static Scanner Container (`containers/scan/Dockerfile`)**:
   - Base image pinned by SHA-256 digest (`python:3.12-slim@sha256:df5f432e...`).
   - Upstream scanners pinned: NVIDIA `SkillSpector` (`@c41a67a6e4a1832d0af964e4880f3f930863f602`, `--no-llm`) and Cisco `cisco-ai-skill-scanner==2.3.4` (`--use-behavioral`).
   - Executed with `--rm --init --user 65532:65532 --read-only --network=none --cap-drop=ALL --security-opt=no-new-privileges --memory=2g --cpus=2 --pids-limit=64 --tmpfs /tmp:rw,noexec,nosuid,size=64m --mount type=bind,source=<attemptDir>,target=/workspace,readonly --pull=never`.
   - Pulled in CI exclusively by `@sha256:` digest (`ghcr.io/suminhthanh/soirepo-scan@sha256:...`) and verified against `vars.SCANNER_IMAGE_DIGEST`.

3. **Pinned, Read-Only AI Reviewer Container (`containers/review/Dockerfile` + `containers/review/run-review.mjs`)**:
   - Base image pinned by SHA-256 digest (`node:22-slim@sha256:3f85f6eb...`).
   - CLI packages pinned to exact versions: `@openai/codex@0.180.0` and `@anthropic-ai/claude-code@2.1.358`.
   - Pulled in CI exclusively by `@sha256:` digest (`ghcr.io/suminhthanh/soirepo-review@sha256:...`) and verified against `vars.REVIEWER_IMAGE_DIGEST`.
   - Executed as unprivileged `65532:65532` with `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, read-only `/workspace` mount, isolated ephemeral `/tmp` home, no GitHub/Telegram/Cloudflare secrets, and only the scoped `AI_API_KEY` + admin-configured `AI_GATEWAY_BASE_URL`. Note that unlike `soirepo-scan` (`--network=none`), `soirepo-review` requires outbound HTTPS to reach `AI_GATEWAY_BASE_URL`; production defaults to `AI_REVIEWER=openai_responses` (direct tool-free Responses API adapter) when CLI mode is not explicitly selected.
   - Claude Code CLI runs with `--bare --no-session-persistence --strict-mcp-config --tools Read,Glob,Grep --disallowedTools Bash,Edit,Write,WebFetch,WebSearch,NotebookEdit`; Codex CLI runs with `--sandbox read-only --ephemeral --web-search disabled --no-subagents --output-schema` (never `--dangerously-bypass-approvals-and-sandbox`) and strict `ReviewV1` schema + `evidence_id` citation validation in `apps/worker/src/production.ts`.
   - Any unrecognized scanner category, schema violation, or fabricated `evidence_id` fails closed (`INCOMPLETE`, `score: null`).

## Consequences & Rollback

- **Positive**: Zero persistent VM infrastructure to patch or clean up; every scan and AI review runs inside a disposable, unprivileged, digest-pinned container; full supply-chain pin from base OS image to CLI versions to GHCR `@sha256:` digests.
- **Trade-offs**: On-demand Telegram review latency includes GitHub Actions runner cold start (~15–30s) and is subject to GitHub Actions concurrency and quota limits (`concurrency.group: telegram-review-worker`, `DAILY_REVIEW_LIMIT=50`).
- **Fallback / Reversal**: Because `apps/worker` communicates strictly over authenticated `/internal/v1/{leases,jobs/:id/heartbeat,jobs/:id/result}` HTTP APIs, moving the worker off GitHub Actions to an external container host or VM requires zero schema or gateway changes—only updating `WORKER_ID_ALLOWLIST` and disabling the `workflow_dispatch` trigger.
