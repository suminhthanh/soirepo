# SoiRepo Staging Verification Report (2026-12-27)

- **Environment**: `staging` (`https://soirepo.zerobin.cc`)
- **Repository**: `suminhthanh/soirepo` (**private**)
- **Operator**: Su Minh Thanh (`Vietnam`, `su@thanh.tech`)
- **Date (UTC)**: 2026-12-27

## Live Infrastructure Provisioned & Verified

| Component | Target / Identifier | Verification Outcome |
|---|---|---|
| Cloudflare D1 | `soirepo-db` (`79ade30c-69d8-4f82-a9b6-29c7ff224c23`, APAC) | `0001_initial.sql`, `0002_phase04_phase05.sql`, `0003_remaining_local_phases.sql` applied remotely (`✅`) |
| Cloudflare Queues | `soirepo-work-queue` + DLQ `soirepo-work-dlq` | Created and bound as producer + consumer (`max_retries: 2`) |
| Cloudflare R2 | `soirepo-media` (Standard) | Created and bound as `MEDIA_BUCKET` |
| Cloudflare Worker | `soirepo-gateway` (`https://soirepo-gateway.vnict.workers.dev`) | Deployed with 8 distinct secrets (never echoed), Cron `*/5 * * * *`; `GET /healthz` returned `200 OK` (`ok: true`, `secrets_present: true`, `errors: []`) |
| Cloudflare Pages | `soirepo-site` (`https://soirepo-site.pages.dev`, custom domain `https://soirepo.zerobin.cc`) | Deployed 62 files; custom domain validation/certificate `active`; root and `GET /api/v1/stats.json` returned `200 OK` |
| Telegram Bot | `@SoiRepoBot` | `getMe` `200 OK`; `setWebhook` `200 OK` pointing to `https://soirepo-gateway.vnict.workers.dev/hooks/telegram` with 256-bit `secret_token` |
| Live LLM Gateway | `https://api.zerobin.cc/v1/responses` (`gpt-6-luna`) | `200 OK` (`object: "response"`, `status: "completed"`) on redacted public fixture prompt |
| GitHub Repo Secrets | `suminhthanh/soirepo` | Uploaded 7 secrets (`AI_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `SOIREPO_APP_ID`, `SOIREPO_APP_INSTALLATION_ID`, `SOIREPO_APP_PRIVATE_KEY`, `SOIREPO_WEBHOOK_SECRET`) |
| OCI Scanner Sandbox | `soirepo-scan:local` (`python:3.12-slim@sha256:df5f432e...`) | Built with `SkillSpector v2.14.0` (`c41a67a6`) + `cisco-ai-skill-scanner 2.3.4`; verified under `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user 65532:65532` on `tests/fixtures/skills/docs-only` (`OCI_SANDBOX_SMOKE=PASS`) |
| Workflow Lint | `.github/workflows/*.yml` | `actionlint 1.7.12` passed with 0 errors |

## Residual Operational Follow-ups Before Public Beta
1. **Telegram Privacy Mode**: Enabled via `@BotFather`; the latest `getMe` reports `can_read_all_group_messages: false`.
2. **Custom Domain Routing**: **Completed 2026-12-27**. CNAME `soirepo.zerobin.cc` → `soirepo-site.pages.dev` is proxied and Pages custom-domain validation/certificate are `active`. Worker routes `/hooks/*`, `/status/*`, `/internal/*` are attached to `soirepo-gateway`.
3. **Self-hosted JIT Runner VM & 100-item Fault Drill**: Provision private repo `suminhthanh/soirepo-infra` and disposable JIT VM runner controller before enabling self-hosted CI mode.
4. **Video & Daily Gates**: Keep `VIDEO_ENABLED=false`, `DAILY_ENABLED=false`, `PUBLICATION_ENABLED=false` until 10-video pilot review and public beta sign-off.

## Release-preparation continuation

- The previously exposed Telegram BotFather token, AI Gateway key, and Cloudflare API token were rotated by the operator and replaced in local `.env`; the rotated Telegram and AI credentials were uploaded to the staging Worker without printing values.
- Gateway deployment `4fc56f22-1fc7-45b0-a3f8-5cefb81cc007` reports `staging`, `intake_enabled: true`, `secrets_present: true`, and all optional production features disabled.
- On-demand Telegram review jobs are dispatched from `soirepo-gateway` to GitHub Actions (`.github/workflows/telegram-review.yml`) using the pinned GHCR scanner image and isolated scratch directory.
- The first live skill submission surfaced a Cloudflare Workers `Illegal invocation` while resolving GitHub. The default transport now uses `globalThis.fetch.bind(globalThis)` in commit `3bdd6d4`; the deployed Worker version is `3329bfa3-04fe-4b5a-910a-ed73c895a55b`. Target resolution failed before admission, so the quota was unchanged.
- The submitted repository `vibecodeshare/claude-room-setup` was independently checked as public and contains no `SKILL.md`. The next E2E attempt uses `https://github.com/anthropics/skills/blob/main/skills/docx/SKILL.md`.
- Owner-approved GitHub CLI PAT was added to the ignored local `.env` and Worker secret `GITHUB_API_TOKEN` without printing its value. GitHub authenticated API checks returned `200`; the PAT is not copied into source or reports.
- A subsequent GitHub `403` was reproduced locally when the request had no `User-Agent`. Commit `dbac332` adds the explicit SoiRepo User-Agent and is deployed as Worker version `3f115f2f-8250-40a1-a584-4d07fa8708ba`. Full verification after this fix is **26 test files / 108 tests**.
- The first valid Telegram skill request exposed a D1 binding-count error in gateway admission. Commit `9160776` fixed the missing work timestamp binding. The same flow then created a lease, ran the external worker, persisted report `r_b90ccac1440ca67e`, refunded quota because scanner coverage was incomplete, and delivered the `work.ready` notification through the durable outbox.
- Commit `74f6976` fixed a Telegram retry `409` caused by hashing raw webhook bytes while admission hashed normalized JSON. The pending update was replayed safely, the subscription reached `delivered`, and the webhook was restored at `https://soirepo-gateway.vnict.workers.dev/hooks/telegram`.
