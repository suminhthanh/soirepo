# SoiRepo · Đánh giá tĩnh có bằng chứng cho AI Agent Skills, Repository & MCP

**SoiRepo** là hệ thống registry cộng đồng và đánh giá tĩnh độc lập (gắn chặt với từng commit SHA hoặc package digest) cho **AI Agent Skills** (`/skills` — SoiSkill), **Repository**, **MCP servers**, **Plugins**, **Pull Requests** và **Packages**, kèm tùy chọn xuất video 60 giây (**SoiRepo Shorts**, tắt mặc định).

> **Trạng thái hiện tại**: Repository đang ở chế độ **private**, hoàn thiện phần mã nguồn, kiểm thử, giả lập D1/Telegram/Storage và website Astro + Tailwind + Pagefind ở môi trường **local**. Toàn bộ hạ tầng live (scanner binaries/Docker, Cloudflare, Telegram Bot API, GitHub App, self-hosted JIT runners, upload media và phê duyệt pháp lý R1–R4) đang giữ ở trạng thái **deferred** cho tới khi có ủy quyền.

---

## Bắt đầu nhanh (Tiếng Việt)

### Yêu cầu môi trường
- Node.js `>= 22.23.4` (khuyến nghị Node 24 LTS) và `pnpm@12.23.0`
- `ffmpeg` / `ffprobe` (tùy chọn, dùng cho kiểm thử QA video cục bộ)

### Cài đặt & Kiểm thử cục bộ (không cần API key hay secret)
```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:all
pnpm build:site
pnpm verify:plan
pnpm demo:skill
pnpm smoke:render
pnpm smoke:publication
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

### Local Verification (Zero Secrets Required)
```bash
pnpm install --frozen-lockfile
pnpm verify:plan        # typecheck + all vitest suites + Astro/Tailwind/Pagefind site build
pnpm demo:skill         # offline fixture review in Vietnamese Markdown
pnpm smoke:engines      # checks presence of live scanner binaries (reports missing locally)
pnpm smoke:render       # offline deterministic video pipeline smoke check
pnpm smoke:publication  # local emulated storage putVerified + withdraw smoke check
```

---

## Kiến trúc & Tài liệu chính / Architecture & Docs

- **Kế hoạch & tiến độ**: [plan.md](./plan.md) · [docs/progress.md](./docs/progress.md) · [AGENTS.md](./AGENTS.md)
- **Kiến trúc & ADR**: [docs/adr/0001-workspace-and-contracts.md](./docs/adr/0001-workspace-and-contracts.md) · [docs/adr/0002-scanner-adapters-and-sandbox.md](./docs/adr/0002-scanner-adapters-and-sandbox.md) · [docs/adr/0003-phase04-profiles-integrations-and-phase05-media.md](./docs/adr/0003-phase04-profiles-integrations-and-phase05-media.md) · [docs/adr/0004-remaining-phase-boundaries.md](./docs/adr/0004-remaining-phase-boundaries.md) · [docs/adr/upstream.md](./docs/adr/upstream.md)
- **Vận hành, khôi phục & bảo mật**: [infra/ops/runbook.md](./infra/ops/runbook.md) · [infra/ops/deploy-restore-secrets.md](./infra/ops/deploy-restore-secrets.md) · [infra/runners/jit-lifecycle.md](./infra/runners/jit-lifecycle.md) · [infra/ops/self-hosted-fault-drill.md](./infra/ops/self-hosted-fault-drill.md) · [docs/metrics.md](./docs/metrics.md) · [docs/compatibility.md](./docs/compatibility.md)
- **Phương pháp & Chính sách (bản nháp chờ xác minh trước public beta)**: [REVIEW_METHODOLOGY.md](./REVIEW_METHODOLOGY.md) · [DISCLAIMER.md](./DISCLAIMER.md) · [CONTENT_POLICY.md](./CONTENT_POLICY.md) · [AI_DISCLOSURE.md](./AI_DISCLOSURE.md) · [PRIVACY.md](./PRIVACY.md) · [TERMS.md](./TERMS.md) · [TAKEDOWN.md](./TAKEDOWN.md) · [APPEALS.md](./APPEALS.md) · [SECURITY.md](./SECURITY.md)

## Giấy phép & Đóng góp / License & Contributing

- Mã nguồn SoiRepo dùng [Apache License 2.0](./LICENSE) (xem chi tiết phạm vi theo thư mục tại [COPYRIGHT.md](./COPYRIGHT.md), [LICENSES/](./LICENSES/), [NOTICE](./NOTICE), [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md), [TRADEMARK.md](./TRADEMARK.md)).
- Đóng góp mã tuân thủ [CONTRIBUTING.md](./CONTRIBUTING.md), [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) và DCO 1.1 (`git commit -s`). Không gửi token, dữ liệu chat hay mã nguồn riêng tư vào issue, PR hoặc log.
