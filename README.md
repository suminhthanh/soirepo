# SoiRepo · Đánh giá tĩnh có bằng chứng cho AI Agent Skills, Repository & MCP

**SoiRepo** là hệ thống registry cộng đồng và đánh giá tĩnh độc lập (gắn chặt với từng commit SHA hoặc package digest) cho **AI Agent Skills** (`/skills` — SoiSkill), **Repository**, **MCP servers**, **Plugins**, **Pull Requests** và **Packages**, kèm tùy chọn xuất video 60 giây (**SoiRepo Shorts**, tắt mặc định).

- **Website & API công khai**: [https://soirepo.zerobin.cc](https://soirepo.zerobin.cc) · Health: [`/healthz`](https://soirepo.zerobin.cc/healthz)
- **Telegram Bot**: [@SoiRepoBot](https://t.me/SoiRepoBot)
- **Repository**: [suminhthanh/soirepo](https://github.com/suminhthanh/soirepo)

> **Trạng thái hiện tại (Production Skills MVP)**:
> - **Cloudflare Production (`APP_ENV=production`)**: Worker `soirepo-gateway` (`workers_dev=false`, `observability=true`), D1 `soirepo-db`, Queues `soirepo-work-queue`/`soirepo-work-dlq`, R2 `soirepo-media`, và Cloudflare Pages `soirepo-site` đang hoạt động tại `https://soirepo.zerobin.cc` với các route `/healthz`, `/hooks/*`, `/internal/*`, `/status/*`, `/r/*`, `/api/v1/badges/*` (kiểm tra HEAD GitHub trực tiếp), và `/api/v1/reports/*` (bảo vệ chặn 410 fail-closed qua D1 `suppressions`).
> - **Scan & AI Review cô lập**: Chạy qua GitHub-hosted Actions (`.github/workflows/telegram-review.yml`, không dùng self-hosted runners — xem [ADR 0006](./docs/adr/0006-no-self-hosted-and-readonly-reviewer.md)) với hai container GHCR khóa theo `@sha256:` digest (`soirepo-scan` không mạng/read-only và `soirepo-review` read-only với phiên bản CLI đã ghim).
> - **Cờ tính năng an toàn**: `VIDEO_ENABLED=false`, `DAILY_ENABLED=false`, `PRIVATE_SCAN_ENABLED=false`, `DAILY_REVIEW_LIMIT=50`, `DAILY_AI_BUDGET_USD=0`.

---

## Bắt đầu nhanh (Tiếng Việt)

### Yêu cầu môi trường
- Node.js `>= 22.0.0` (khuyến nghị Node 24 LTS) và `pnpm@12.23.0`
- `actionlint` (kiểm tra workflow CI), `docker` (chạy scanner container / benchmark 60 fixture), `ffmpeg` / `ffprobe` (kiểm thử QA video cục bộ)

### Cài đặt & Kiểm thử cục bộ (không cần API key hay secret)
```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:all
pnpm build:site
pnpm verify:plan
actionlint
pnpm demo:skill
pnpm smoke:render
pnpm smoke:publication
```

### Benchmark 60 fixture bằng container scanner thật
```bash
pnpm benchmark:engines
```

### Lệnh CLI offline mẫu
```bash
pnpm exec tsx apps/cli/src/index.ts inspect tests/fixtures/skills/docs-only
pnpm exec tsx apps/cli/src/index.ts review tests/fixtures/skills/docs-only --fixture --format markdown
pnpm exec tsx apps/cli/src/index.ts review tests/fixtures/skills/docs-only --kind repository --fixture --json
pnpm exec tsx apps/cli/src/index.ts validate tests/fixtures/golden/fixture-v1/docs-only.golden.json --json
```

---

## Quickstart (English)

**SoiRepo** provides independent, evidence-backed static reviews pinned to immutable commit SHAs or package digests for AI Agent Skills, repositories, MCP servers, plugins, PRs, and packages. Untrusted target repositories are **never executed** (no hooks, build steps, dependency installs, or live MCP calls).

### Production Architecture
- **Edge & Control Plane**: Cloudflare Workers (`soirepo-gateway`, `APP_ENV=production`, `workers_dev=false`, `observability=true`), D1 (`soirepo-db`), Queues (`soirepo-work-queue` + DLQ), and Cloudflare Pages (`soirepo-site`) serving `https://soirepo.zerobin.cc`.
- **Live Badge & Suppression Edge Guard**: `/api/v1/badges/<scope-id>.svg` performs live GitHub HEAD verification (15-minute bounded TTL, `STALE` on HEAD/policy drift, `UNKNOWN` on API error/rate-limit, never `stale-if-error` or green on error); `/r/*`, `/api/v1/reports/*`, and `/api/v1/badges/*` enforce fail-closed `410 Gone` / `503` suppression checks against D1 `suppressions`.
- **Disposable Execution (No Self-Hosted Runners)**: On-demand Telegram scans run via `.github/workflows/telegram-review.yml` on GitHub-hosted `ubuntu-24.04` runners using digest-pinned GHCR images (`soirepo-scan` with `--network=none --read-only --cap-drop=ALL --user 65532:65532` and `soirepo-review` with pinned `@openai/codex` + `@anthropic-ai/claude-code` CLIs).
- **Closed-Loop CI/CD**: `pr-checks.yml` enforces DCO trailers, `actionlint`, `typecheck`, full Vitest suite, and `build:site`; `site.yml` builds and deploys `apps/site/dist` to Cloudflare Pages on `main`; `release.yml` verifies registry payload digests and creates immutable GitHub Releases on dispatch.

### Local Verification (Zero Secrets Required)
```bash
pnpm install --frozen-lockfile
pnpm verify:plan        # typecheck + all vitest suites + Astro/Tailwind/Pagefind site build
actionlint              # lint all .github/workflows/*.yml
pnpm demo:skill         # offline fixture review in Vietnamese Markdown
pnpm benchmark:engines  # run real 60-fixture containerized scanner benchmark (requires Docker)
pnpm smoke:render       # offline deterministic video pipeline smoke check
pnpm smoke:publication  # local emulated storage putVerified + withdraw smoke check
```

---

## Kiến trúc & Tài liệu chính / Architecture & Docs

- **Kế hoạch & tiến độ**: [plan.md](./plan.md) · [docs/progress.md](./docs/progress.md) · [AGENTS.md](./AGENTS.md)
- **Kiến trúc & ADR**:
  - [ADR 0001 — Workspace & Contracts](./docs/adr/0001-workspace-and-contracts.md)
  - [ADR 0002 — Scanner Adapters & Sandbox](./docs/adr/0002-scanner-adapters-and-sandbox.md)
  - [ADR 0003 — Phase 04 Profiles, Integrations & Phase 05 Media](./docs/adr/0003-phase04-profiles-integrations-and-phase05-media.md)
  - [ADR 0004 — Remaining Phase Boundaries](./docs/adr/0004-remaining-phase-boundaries.md)
  - [ADR 0005 — Cloudflare Worker Runtime](./docs/adr/0005-cloudflare-worker-runtime.md)
  - [ADR 0006 — No Self-Hosted Runners & Read-Only Reviewer Container](./docs/adr/0006-no-self-hosted-and-readonly-reviewer.md)
  - [Upstream Dependencies & Pins](./docs/adr/upstream.md)
- **Kiểm chứng & Benchmark**: [docs/verification/staging-2026-12-27/report.md](./docs/verification/staging-2026-12-27/report.md) · [docs/verification/benchmark-60-2026-12-28/report.md](./docs/verification/benchmark-60-2026-12-28/report.md)
- **Vận hành, khôi phục & bảo mật**: [infra/ops/runbook.md](./infra/ops/runbook.md) · [infra/ops/deploy-restore-secrets.md](./infra/ops/deploy-restore-secrets.md) · [docs/metrics.md](./docs/metrics.md) · [docs/compatibility.md](./docs/compatibility.md)
- **Phương pháp & Chính sách**: [REVIEW_METHODOLOGY.md](./REVIEW_METHODOLOGY.md) · [DISCLAIMER.md](./DISCLAIMER.md) · [CONTENT_POLICY.md](./CONTENT_POLICY.md) · [AI_DISCLOSURE.md](./AI_DISCLOSURE.md) · [PRIVACY.md](./PRIVACY.md) · [TERMS.md](./TERMS.md) · [TAKEDOWN.md](./TAKEDOWN.md) · [APPEALS.md](./APPEALS.md) · [SECURITY.md](./SECURITY.md)

## Giấy phép & Đóng góp / License & Contributing

- Mã nguồn SoiRepo dùng [Apache License 2.0](./LICENSE) (xem chi tiết phạm vi theo thư mục tại [COPYRIGHT.md](./COPYRIGHT.md), [LICENSES/](./LICENSES/), [NOTICE](./NOTICE), [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md), [TRADEMARK.md](./TRADEMARK.md)).
- Đóng góp mã tuân thủ [CONTRIBUTING.md](./CONTRIBUTING.md), [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) và DCO 1.1 (`git commit -s`). Không gửi token, dữ liệu chat hay mã nguồn riêng tư vào issue, PR hoặc log.
