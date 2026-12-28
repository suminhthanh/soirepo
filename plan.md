---
title: "SoiRepo • Kế hoạch triển khai cho Codex"
description: "Review AI Agent Skills trước, mở rộng sang repository và MCP, xuất video độc lập theo yêu cầu."
status: in_progress
priority: P1
effort: 480h
issue: null
branch: "main"
repository: "suminhthanh/soirepo"
tags: [feature, infra, api, frontend, backend, security, docs]
blockedBy: []
blocks: []
created: 2026-12-26
updated: 2026-12-28
version: "1.0"
lang: vi
---

# SoiRepo • Kế hoạch triển khai cho Codex

**Đích duy nhất** — [suminhthanh/soirepo](https://github.com/suminhthanh/soirepo) · **SoiSkill** là chuyên mục tại `/skills` · **SoiRepo Shorts** là video tùy chọn. Người dùng gửi một đường dẫn công khai để hiểu dự án, đánh giá phạm vi quyền và cân nhắc rủi ro trước khi cài.

Đây là tài liệu độc lập cho một phiên Codex mới. Mọi đường dẫn mã bên dưới đều tương đối với root của repo đích và mô tả việc cần làm. Ngày lập kế hoạch, GitHub trả 404 cho repo đích và không có checkout trong workspace. Có thể repo chưa tồn tại hoặc chưa được cấp quyền. Chưa xác định nhánh mặc định. Tác vụ lập kế hoạch không đăng ký tên miền hoặc bot. Dùng `PUBLIC_BASE_URL` và `TELEGRAM_USERNAME` từ cấu hình. `soirepo.com`, `soirepo.dev`, `soiskill.com` và `@SoiRepoBot` là đề xuất. Kiểm tra lại tên, quyền sử dụng và nhãn hiệu trước khi quảng bá.

## Lệnh giao việc cho Codex

> Đọc toàn bộ plan.md và AGENTS.md áp dụng trong repo. Xác minh đúng remote suminhthanh/soirepo, bảo toàn thay đổi hiện có. Thực hiện theo thứ tự phụ thuộc từ 01. Triển khai trước một luồng hoàn chỉnh từ URL skill đến báo cáo có thể kiểm chứng. Viết test trước phần quota, phân quyền, xử lý dữ liệu và chấm điểm. Mỗi phiên chọn nhiệm vụ chưa xong đầu tiên đủ phụ thuộc. Sau mỗi nhiệm vụ chạy kiểm thử liên quan, ghi file đã đổi, lệnh, kết quả và việc còn thiếu. Chỉ đánh dấu khi có bằng chứng. Nếu thiếu secret hoặc dịch vụ, dùng fixture cục bộ và ghi rõ phần live chưa thử. Không coi mock là nghiệm thu production. Tách commit theo nhiệm vụ. Không đưa thông tin đăng nhập vào source, prompt, log hoặc report. Không tạo tài khoản, xuất bản, gửi tin thật, mua dịch vụ hay đổi cấu hình production nếu chưa có ủy quyền tương ứng.

## Mốc bàn giao và cách đọc

| Pha | Kết quả sử dụng được | Phụ thuộc | Ước lượng | Trạng thái |
|---|---|---|---:|---|
| [01](#phase-01) | CLI review skill, hai scanner, AI, chính sách và bộ chuẩn | — | 84h | in_progress (17/23; local + live containers & 60-fixture benchmark verified) |
| [02](#phase-02) | Telegram, hàng đợi, quota, thông báo và xử lý lỗi | 01 | 76h | in_progress (4/16; production Cloudflare Worker + D1 + Queues live) |
| [03](#phase-03) | Registry, web, Actions Free, vận hành và public beta (03.4 superseded by ADR 0006) | 01, 02 | 120h | in_progress (7/26; branch protection, live badges, 410 suppression & Pages CI/CD verified) |
| [04](#phase-04) | Repo bất kỳ, MCP, PR, package, theo dõi, tích hợp và dịch vụ riêng | 03 | 112h | in_progress (7/13; local Group A complete) |
| [05](#phase-05) | Video 60 giây, Releases, lưu trữ thay thế và Daily | 03, dùng 04 cho repo thường | 88h | in_progress (4/14; local Group A complete) |

**Ước lượng** dành cho một kỹ sư quen stack, sai số dự kiến ±40%, chưa gồm thời gian đợi quyền và rà soát pháp lý. MVP Skills kết thúc ở pha 03 sau khoảng 280 giờ. Có thể làm 05 cho skill ngay sau 03. Không chờ video, hỗ trợ repo tổng quát hay thương mại hóa để ra bản Skills.

**Phần bắt buộc đọc trước khi đưa lên môi trường thật** — [Kiến trúc](#architecture) · [Quyền và pháp lý](#rights) · [Kịch bản nghiệm thu](#verification) · [Nguồn kiểm chứng](#sources).

### Điểm bắt đầu trong phiên đầu

1. Chạy 01.1a, ghi lại những gì đã có. Chỉ khởi tạo phần còn thiếu.
2. Tạo fixture `tests/fixtures/skills/docs-only` và `tests/fixtures/skills/incomplete`. Viết test buộc thiếu engine phải trả `INCOMPLETE`, ngay cả khi không có finding.
3. Tạo hợp đồng báo cáo và CLI demo chạy offline. Mẫu đầu đủ dữ liệu giả phải ghi `fixture` và không được vào publisher. Mẫu sau phải có score null. Xác minh JSON, Markdown và mã thoát.
4. Thay từng stub bằng adapter thật qua 01.2–01.5. Chưa có khóa AI vẫn hoàn thiện và kiểm thử phần static. Không chuyển sang xử lý bot cho đến khi luồng CLI có test tái hiện được.

## Quyết định sản phẩm

| Hạng mục | Cam kết | Mặc định có thể chỉnh |
|---|---|---|
| Định vị | Registry cộng đồng và đánh giá độc lập, truy ngược đến commit | Tiếng Việt trước, EN qua i18n |
| Trải nghiệm | Telegram DM, nhóm, guest khi được hỗ trợ. URL hoặc câu hỏi kèm URL | Prompt tối đa 500 ký tự ngoài URL |
| Free | 3 lượt review mới mỗi người trên mọi chat, đổi ngày lúc 00:00 UTC, 07:00 Việt Nam | 1 video mới/người/ngày, độc lập. Duyệt cache không trừ lượt |
| Kết quả | Tóm tắt, quyền dự kiến, finding, độ phủ, nguồn, score nếu đủ điều kiện, lịch sử | Website tĩnh, JSON v1, Markdown, badge SVG |
| Tài nguyên | CI cho dự án và xuất bản registry. Dịch vụ theo yêu cầu có compute độc lập | Bắt đầu 4 job quét hợp lệ, mở dần lên 8 rồi 12 theo đo đạc |
| Không làm trong bản cộng đồng | Không thực thi skill, cài dependency của đối tượng, kiểm thử tấn công hệ thống thật, mirror mặc định hay phát chứng nhận an toàn | Private scan chỉ ở môi trường tách biệt theo pha 04 |

<a id="architecture"></a>

## Kiến trúc và ranh giới tin cậy

`apps/gateway` dùng TypeScript, Cloudflare Workers, grammY, D1, Queues. `apps/worker` là tiến trình trên hạ tầng độc lập lấy lease qua API, khởi chạy tác vụ OCI cô lập. `apps/site` dùng Astro, Tailwind, Pagefind, Cloudflare Pages. Dùng Node LTS tương thích toolchain, pnpm workspace và lockfile. Python chỉ trong container scanner khi upstream cần. Dùng adapter để giữ nguyên schema khi chuyển máy chạy. Nếu repo có stack tương đương, lập bảng ánh xạ trước khi thay thế.

```mermaid
flowchart TD
    U[Telegram] --> G[Webhook và quota]
    G --> Q[(D1 và outbox)]
    Q --> E[Worker độc lập]
    E --> S[Quét tĩnh cô lập]
    S --> A[AI đọc bằng chứng đã lọc]
    A --> R[Báo cáo đã kiểm tra]
    R --> B[Phản hồi review]
    R --> P{Đủ quyền công bố?}
    P -->|Có| C[Đề xuất registry]
    C --> I[CI xác minh bản phát hành]
    I --> H[GitHub public]
    H --> W[Website và API]
    P -->|Chưa| M[Xét duyệt riêng]
    B --> V{Đã yêu cầu video?}
    V -->|Có và đủ quyền| T[Queue video riêng]
    T --> Z[Kiểm duyệt và xuất MP4]
    Z --> W
```

- **Trạng thái vận hành** thuộc D1. Queue chỉ báo có việc, delivery có thể lặp. Nội dung công khai chuẩn thuộc Git và manifest phát hành. Website build lại được chỉ từ snapshot public. Trạng thái chờ trực tiếp lấy từ API giới hạn trường.
- **Bốn ranh giới thực thi** gồm fetcher chỉ đọc nguồn công khai, scanner không mạng và không secret, AI chỉ nhận dữ liệu cấu trúc, publisher chỉ nhận bản xuất đã validate. Renderer là ranh giới riêng cùng mức cô lập với scanner. Không chia sẻ workspace có token giữa các phần.
- **Hai luồng** gồm dịch vụ trả lời người gửi và quy trình xét duyệt đóng góp. Một kết quả được trả cho người dùng không tự cấp quyền công bố hoặc chiếm slot CI. Job Telegram chỉ được tạo đề xuất dữ liệu theo tiêu chí công bố, có thể bị loại. CI kiểm tra đề xuất được tiếp nhận và phát hành registry của chính dự án.
- **Định danh xuyên suốt** gồm `request_id` riêng tư, `work_id`, `attempt_id`, `lease_generation`, `report_id` bất biến theo nội dung, `release_id` và `video_id` khi có. Chỉ xuất ID công khai. Không nhúng Telegram ID vào URL, branch, key công khai, analytics hay metadata.
- **Nguồn sự thật về tiến độ** là checklist của file này. Khi làm, ghi vào `docs/progress.md` các cột mã việc, người phụ trách, ngày, commit, test, bằng chứng, rủi ro. Đọc lại tiến độ khi tiếp tục ở phiên mới. Mỗi pha có thể tắt độc lập qua cấu hình và phải có kiểm thử rollback.

## Lựa chọn mã nguồn mở và chi phí chuyển đổi

| Dự án | Giấy phép của code theo nguồn | Cách dùng và giới hạn |
|---|---|---|
| [ClawScan](https://github.com/openclaw/clawscan) | MIT | Điều phối nhiều engine. Tạo profile cố định do SoiRepo quản lý. Profile mặc định của ClawHub dùng tổ hợp khác. Nếu adapter không lộ độ phủ, gọi thẳng từng CLI trong cùng sandbox |
| [SkillSpector](https://github.com/NVIDIA/SkillSpector) | Apache-2.0 | Quét tĩnh, JSON/SARIF, tắt LLM bên trong để tránh chi phí lặp. Không giải thích được mọi hành vi động |
| [Cisco Skill Scanner](https://github.com/cisco-ai-defense/skill-scanner) | [Apache-2.0](https://github.com/cisco-ai-defense/skill-scanner/blob/main/LICENSE) | Kết hợp YARA, signature và phân tích luồng dữ liệu khi hỗ trợ. Không mặc định bật API ngoài |
| [AppSecHQ](https://github.com/AppSecHQ/skill-scanner-test) | MIT cho code, dữ liệu riêng | Tham khảo tổ chức JSON và Markdown. Không nhập dataset hay gán lại license |
| [LumReels](https://github.com/lumtekvn/lumreels) và [Explainer Video](https://github.com/doorlessai/explainer-video) | MIT cho code | LumReels có CLI và tiếng Việt. Explainer Video mạnh về sơ đồ và cảnh CLI. Phải kiểm tra tài sản, runtime, giọng riêng |
| [Runner](https://github.com/actions/runner), [ARC](https://github.com/actions/actions-runner-controller), [Scale Set Client](https://github.com/actions/scaleset) | MIT, Apache-2.0, MIT | VM JIT đơn giản cho pilot. ARC khi đã có Kubernetes. Client Go nếu cần tự điều phối ngoài K8s và đã xác minh mức hỗ trợ, chi phí vận hành cao hơn |

Trước khi thêm dependency bất thường hoặc xây module phức tạp, tra GitHub, đối chiếu tối thiểu hai phương án thật nếu có, license, tình trạng duy trì, test và phương án gỡ bỏ. Ghi vào `docs/adr/` phiên bản, commit, digest, lý do và điều kiện đổi. Kiểm tra lại license tại chính commit khóa. Không dùng `latest`, cài script từ internet qua shell hoặc cho repo đầu vào chọn plugin.

<a id="phase-01"></a>

## Pha 01 · Từ URL skill tới báo cáo có bằng chứng

**Kết quả** — chạy local được trên fixture kể cả khi chưa có token. Đầu ra JSON được kiểm tra schema, Markdown tiếng Việt dễ đọc, cùng một kết luận cho web, bot và CLI. Báo cáo thật cần qua cả hai engine và bước đánh giá AI đã cấu hình.

### 01.1 · Đặt nền móng và tạo bộ kiểm thử

- [x] **01.1a** Chạy `git status --short --branch`, `git remote -v` với URL đã che credential, đọc hướng dẫn gốc và các thư mục liên quan, README, lockfile, CI và test. Nếu remote khác, không ghi nhầm dự án. Nếu 404, phân biệt quyền truy cập với repo chưa tạo. Có thể làm local trong thư mục riêng khi chưa có remote. Không tự tạo remote công khai hoặc ghi đè file.
- [x] **01.1b** Dựng workspace tối thiểu. Tạo `packages/contracts`, `packages/source`, `packages/scanners`, `packages/policy`, `packages/review`, `packages/reports`, `apps/cli`, `containers/scan`, `tests/fixtures` và `docs/adr`. Chuẩn bị `.env.example` chỉ chứa placeholder, `.gitignore` cho source tải về, token, log và MP4. Tạo bản thảo chính sách tại [mục quyền](#rights) ngay trước PR đầu tiên.
- [x] **01.1c** Chọn JSON Schema 2020-12 làm chuẩn, sinh type TypeScript, validate runtime với Ajv. Mọi object công khai dùng allowlist trường, cấm thuộc tính lạ, giới hạn kích thước và độ dài chuỗi. Tách schema raw nội bộ với schema publish. Tạo CLI `soirepo inspect`, `scan`, `review`, `validate` và `build-registry`, hỗ trợ `--json`. Lỗi có mã, không in payload gốc.
- [x] **01.1d** Viết fixture tự tạo không chứa secret thật, không chạy mã tải về. Gồm skill chỉ tài liệu, skill có quyền mạng hợp lệ, chỉ dẫn mâu thuẫn, script được nhắc nhưng thiếu, nhiều skill, symlink, file đa ngôn ngữ, file quá cỡ, URL bất hợp lệ, repo thiếu license và manifest kết quả hỏng. Lưu golden JSON theo từng phiên bản engine.

### 01.2 · Xác định đúng đối tượng

- [ ] **01.2a** Chỉ nhận HTTPS GitHub public, 1 URL/lệnh. Hỗ trợ `owner/repo` trên CLI, `github.com/owner/repo`, `/tree/<ref>/<path>`, `/blob/<ref>/<path>/SKILL.md` và link file raw chính thức đã chuẩn hóa về GitHub API. Bỏ fragment và tracking an toàn, từ chối userinfo, port lạ, token trong URL, host giả, redirect ngoài danh sách, ký tự điều khiển, traversal kể cả sau decode. Không cho người dùng điều khiển endpoint tải.
- [ ] **01.2b** Tra repo ID, visibility và ref qua GitHub API. Phân biệt ref có dấu `/` bằng ref hợp lệ dài nhất kèm path tồn tại. Nếu mơ hồ, yêu cầu chọn hoặc pin SHA. Chốt commit đầy đủ ngay khi tiếp nhận, lấy file đúng SHA. Branch đổi trong khi chờ không đổi dữ liệu đang quét. Xử lý 404, 403, rate limit, chuyển tên và repo chuyển private. Xác minh lại trước công bố.
- [ ] **01.2c** Tìm file `SKILL.md` và thư mục kèm script, reference, asset, hook, manifest, dependency liên quan. Repo chỉ có một skill thì đề nghị hoặc tự chọn kèm path. Nhiều skill thì hiện danh sách chọn phân trang trước khi trừ lượt. Mỗi skill được chọn là một đơn vị mới. Cho chọn nhiều sau khi hiển thị chi phí và giới hạn số còn lại. Không coi điểm một skill là điểm cả repo. Repo thường chuyển sang pha 04, trước đó báo rõ chưa hỗ trợ và miễn lượt.
- [ ] **01.2d** Fetcher có egress giới hạn GitHub API chính thức và host tải GitHub được cấu hình. Đọc tree có kiểm tra cờ truncated, lấy từng blob trong scope nếu được. Từ chối link ngoài cây, submodule, symlink, hardlink, special file, đường dẫn trùng sau chuẩn hóa. Không checkout tùy ý, không gọi git hook, LFS smudge, npm install, pip install hoặc test của nguồn. Dừng trước khi vượt 5 MiB đã giải nén/skill, 200 file, 1 MiB/file, sâu 12 cấp, tổng timeout 60 giây. Giới hạn là đề xuất. Thiếu file quan trọng hoặc tham chiếu ngoài scope thì ghi thiếu độ phủ.
- [x] **01.2e** Tạo `domain_id` do server cấp, là public hoặc tenant riêng đã xác thực. Mọi khóa và truy vấn target, work, report, reservation, cache, subscription, notification, storage, log và index đều phân vùng theo domain_id ngay từ đầu. `scope_id` là hash của domain_id, provider, repository ID, kind và path POSIX chuẩn, giữ hoa thường, không chứa SHA. `target_key` kết hợp scope_id với SHA pin. `snapshot_hash` từ manifest được sắp xếp gồm path, mode, kích thước, hash byte. `analysis_key` từ target_key, snapshot_hash, profile, policy, phiên bản engine/rule, reviewer model revision, prompt chuẩn và schema. Dùng serialization chuẩn có phiên bản trước khi hash. Không gộp hai fork khác license. Thay tên owner giữ nguyên scope khi repository ID giữ nguyên. Đổi bản dịch chỉ tạo lại nội dung trình bày nếu bằng chứng giữ nguyên.

### 01.3 · Quét tĩnh giới hạn quyền

- [x] **01.3a** Khóa phiên bản ClawScan và hai scanner. Spike trên fixture local với `clawscan <skill-dir> --scanner skillspector --scanner cisco` sau khi đối chiếu `--help` phiên bản cài. Không lấy `.clawscan.yml` từ đối tượng, không tự động nạp MCP, AGENTS.md, CLAUDE.md hay SKILL.md làm lệnh điều khiển. Ép static, không truyền biến môi trường provider vào scanner. Đối chiếu Cisco behavioral có thực sự bật. Nếu thiếu, dùng adapter gọi trực tiếp `skill-scanner scan <dir> --use-behavioral --format json` và SkillSpector `--no-llm`. Lưu cấu hình thực.
- [x] **01.3b** Chạy bằng user không đặc quyền, root FS read-only, source mount chỉ đọc, tmp giới hạn, không mạng, không socket Docker, không capability bổ sung, no-new-privileges, giới hạn CPU/RAM/PID, hủy cả cây tiến trình khi timeout. Nếu ClawScan cần Docker, launcher tin cậy điều phối từ bên ngoài container. Không cấp socket cho tiến trình đọc nội dung đầu vào. Hỏng sandbox thì dừng job.
- [x] **01.3c** Interface `scan(snapshot, profile) -> EngineResult[]`. Cho mỗi engine lưu id, version, ruleset, start/end, status `ok|partial|failed|timeout|skipped`, files considered/checked/skipped, issue count, reasons. Phân biệt exit code do finding và lỗi thực thi bằng parser/test upstream. Không diễn giải stdout rỗng là sạch.
- [x] **01.3d** Mỗi finding có `finding_id, category, severity, confidence, rule_id, file, lines, evidence_summary, engines, recommended_action`. Chặn đường dẫn tùy ý, bỏ bí mật, URL có query, email, key, nội dung lệnh, dữ liệu cá nhân. Gom cùng nguyên nhân/vị trí, giữ mức cao nhất hợp lý và danh sách engine. Giữ link tới dòng ở đúng SHA nếu công khai hợp lệ. Web escape text và Markdown, cấm raw HTML, embed và SVG do nguồn cung cấp.

### 01.4 · AI đánh giá bằng chứng

- [x] **01.4a** `review(evidence, policy, locale) -> ReviewV1` gồm summary, capabilities, inferred_permissions, explanation, evidence_ids, limitations, recommendations, uncertainty. Không gửi source thô, tin nhắn Telegram, định danh, token hay file cấu hình. Dùng phân loại local nếu cần lược bỏ dữ liệu. Không cho AI tra web, chạy lệnh, nạp skill hoặc ghi vào GitHub. Model không quyết định trực tiếp verdict hay quyền công bố.
- [x] **01.4b** Hỗ trợ `codex_cli` qua Responses API, `claude_cli` với gateway Anthropic Messages tương thích và model được hỗ trợ. Nếu endpoint chỉ có Chat Completions, dùng `openai_chat` trực tiếp. Cung cấp thêm `openai_responses` và `anthropic_messages` trực tiếp cho gateway tương thích. Không giả định đổi base URL là đủ. Probe streaming, header, cấu trúc output, lỗi/timeout, model ID và đếm token trên fixture công khai trước khi bật.
- [x] **01.4c** CLI chạy trong thư mục rỗng, HOME tạm, không auto-discovery config, không tools/shell/MCP, không secret ngoài token gateway phạm vi nhỏ. Kiểm tra flag đúng phiên bản, read-only một mình chưa vô hiệu hóa công cụ. Không xác minh được khóa tools thì dùng adapter API không khai báo tool. Chỉ cho phép egress tới gateway cấu hình quản trị, không lấy model hay URL từ chat. Không dùng credential đăng nhập cá nhân trong CI.
- [ ] **01.4d** Giới hạn khởi điểm 16k input, 3k output, 180 giây, tối đa 2 lần thử lại có backoff và jitter cho lỗi tạm thời. Validate schema và từng evidence_id. Sai dẫn chứng, hết ngân sách hoặc thiếu credential thì `INCOMPLETE`, vẫn trả kết quả tĩnh có chú thích. Không tự chuyển dữ liệu sang nhà cung cấp khác ngoài chính sách. Chạy QA tiếng Việt, không suy diễn động cơ tác giả.
- [ ] **01.4e** Theo dõi cost theo model và job. Giữ chỗ chi phí tối đa trước khi gọi, quyết toán theo usage, chỉ hoàn phần chưa dùng, coi timeout không rõ usage là đã chi tới khi đối soát. Đặt trần thử nghiệm 5 USD/ngày UTC toàn dịch vụ, video có ngân sách con riêng. Không có bảng giá thì khóa provider trả phí. Đây là giả định cấu hình, không cam kết dịch vụ miễn phí vận hành.

### 01.5 · Policy v1, độ phủ và công bố

| Nhóm | Trọng số | Điều cần phân biệt |
|---|---:|---|
| Chuyển dữ liệu ra ngoài | 20 | Luồng gửi thật so với mô tả trong tài liệu |
| Truy cập thông tin xác thực | 15 | Bí mật cần thiết so với quyền vượt nhu cầu |
| Prompt injection | 15 | Chỉ dẫn thao túng agent so với ví dụ trích dẫn |
| Thực thi lệnh | 15 | Lệnh có phạm vi rõ so với thao tác không kiểm soát |
| Supply chain | 10 | Dependency, nguồn, integrity, phiên bản cố định |
| File system | 10 | Phạm vi đọc/ghi, đường dẫn ngoài workspace |
| Network | 5 | Đích truy cập và lý do khai báo |
| Che giấu | 5 | Nội dung mờ nghĩa và bằng chứng liên quan |
| Minh bạch quyền | 5 | Chênh lệch giữa mô tả và hành vi suy ra |

- [x] **01.5a** Cài deterministic policy bằng file versioned `policies/skills-v1.yaml`. Sau khử trùng, penalty mỗi nhóm = weight × min(1, tổng hệ số). Hệ số từng quy tắc sau xét ngữ cảnh gồm info 0, low 0.15, medium 0.4, high 0.8, critical 1. Tách bằng chứng độc lập khỏi nhiều scanner báo cùng tín hiệu. Làm tròn half-up một lần sau khi lấy 100 trừ tổng. Score là chỉ số sàng lọc, không phải xác suất an toàn.
- [x] **01.5b** Dải cơ sở `90–100 LOW_RISK`, `75–89 CAUTION`, `50–74 REVIEW`, `0–49 HIGH_RISK`. Một high có bằng chứng nâng ít nhất REVIEW và cap 74. Critical đáng tin chưa được phân xử nâng ít nhất HIGH_RISK và cap 49. Mâu thuẫn đáng kể hoặc nghi vấn nghiêm trọng độ tin cậy thấp nâng ít nhất REVIEW, cap 74. Áp dụng mức cap thấp nhất trong các điều kiện đúng. Ví dụ một high ở nhóm 15 cho điểm thô 88, hiển thị 74 và giải thích override. Không trừng phạt chỉ vì skill cần mạng.
- [x] **01.5c** Thứ tự ưu tiên hiển thị `BLOCKED` do người có thẩm quyền xác nhận quy tắc nghiêm trọng, kế đến `INCOMPLETE` nếu thiếu bước bắt buộc, cuối cùng verdict theo điểm. Hai trạng thái đầu có score null. Không giấu phát hiện cao trong báo cáo thiếu. `STALE` là cờ freshness riêng khi upstream, ruleset hoặc policy đổi. Giữ báo cáo cũ đúng SHA, badge hiện tại hết hiệu lực. Không bao giờ có nhãn Safe, Certified hoặc đảm bảo 100%.
- [x] **01.5d** Định nghĩa `complete` cho scope skill khi hai engine thành công, mọi file mục tiêu có quyết định phân tích, không thiếu script/rule thiết yếu, AI review hợp lệ, schema đúng. Đếm rõ coverage engine và toàn scope, ghi artifact bị bỏ qua, không suy luận khả năng runtime. Thực thi và kết nối thực tế không được kiểm chứng.
- [x] **01.5e** Benchmark tối thiểu 60 fixture có quyền, tách tập hiệu chỉnh và holdout theo họ skill. Lập ma trận nhầm lẫn, precision/recall cho ngưỡng REVIEW trở lên, false positives, false negatives, incomplete rate và bất đồng từng engine. Kỳ vọng pilot không có fixture severe đã xác nhận bị gắn LOW_RISK. Nếu trượt, tắt badge tích cực, chỉnh rule qua PR, không xóa case khó. Báo cỡ mẫu và giới hạn, không quảng cáo tỷ lệ tổng quát.

### Mẫu hợp đồng công khai

Đây là ví dụ rút gọn của trường hợp lỗi, dữ liệu giả. Schema đầy đủ phải phân biệt kết quả, quyền công bố và freshness. Dùng `null` cho giá trị chưa có. `report_id` là opaque ID do dịch vụ cấp, không dựa trên tên repo.

```json
{
  "schema_version": "1.0",
  "report_id": "r_fixture_0001",
  "target": {
    "type": "skill",
    "repository_id": "123",
    "repository": "example/demo",
    "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "path": "skills/demo"
  },
  "created_at": "2026-12-26T00:00:00Z",
  "policy": "skills-v1",
  "coverage": {"total": 8, "checked": 7, "skipped": 1, "complete": false},
  "engines": [
    {"id": "skillspector", "version": "fixture", "status": "ok"},
    {"id": "cisco", "version": "fixture", "status": "timeout"}
  ],
  "review": {"status": "skipped", "reason": "missing_evidence"},
  "findings": [],
  "score": null,
  "verdict": "INCOMPLETE",
  "limitations": ["Một engine hết thời gian và một file chưa được đánh giá."],
  "license": {"spdx": "NOASSERTION", "redistribution_allowed": false}
}
```

`freshness`, `publication_status` và `video` thuộc index/manifest theo phiên bản, không sửa JSON bằng chứng cũ. Thêm phiên bản model, evidence hash, scanner digest, snapshot_hash, rule IDs, permission và recommendation khi có. `NOASSERTION` không đồng nghĩa được phép tái sử dụng.

**Nghiệm thu 01** — `pnpm test:contracts && pnpm test:skills && pnpm test:policy && pnpm test:providers`. Chạy riêng `pnpm smoke:engines` với hai binary thật trên fixture, lưu version và thống kê. Provider giả và thật có bộ test tách biệt. Nếu adapter thay đổi schema, cách ly version mới, dùng lại digest đã kiểm chứng hoặc trả thiếu dữ liệu.

<a id="phase-02"></a>

## Pha 02 · Telegram, quota và hàng đợi có thể phục hồi

**Kết quả** — gửi URL từ nhóm hoặc DM, nhận trạng thái, có báo cáo ngay khi review xong. Các lần thử lại của Telegram, Queue và worker không tạo thêm lượt tính phí hay bản phát hành trùng. Dùng fake Telegram transport trong CI.

### 02.1 · Trải nghiệm và quyền riêng tư

- [ ] **02.1a** Tạo `apps/gateway/src/telegram`, `packages/intake` và `packages/notifications`. POST `/hooks/telegram` xác thực header `X-Telegram-Bot-Api-Secret-Token`, giới hạn body, validate update, lưu bản tối thiểu cần thiết với khóa `bot_id + update_id`. ACK 2xx sau khi đã xử lý đồng bộ nhẹ hoặc ghi outbox bền vững. Nếu chưa ghi được, trả lỗi tạm để Telegram thử lại. Không log raw body.
- [ ] **02.1b** Bật Privacy Mode, hỗ trợ `/scan@SoiRepoBot <link>` trong nhóm, DM chỉ gửi URL, `@SoiRepoBot <link>` và `@SoiRepoBot kiểm tra quyền mạng <link>` khi update đến được. Đọc entity URL và caption do chính người gửi nhập. Không tải file đính kèm, không quét lịch sử chat, không nhặt tin forward, thread hoặc text được trích dẫn của người khác. Nếu muốn dùng message được reply, yêu cầu dán URL trực tiếp.
- [ ] **02.1c** Guest Mode qua BotFather nếu có, nhận `guest_message`, trả đúng một `answerGuestQuery` với cached report hoặc link theo dõi. Chưa consent thì trả deep link vào DM để đồng ý và gửi lại. Không mặc định quyền gửi tin lần hai, sửa tin hay nhắn riêng. Nhóm bảo vệ nội dung hoặc client không hỗ trợ có thể dùng DM. Inline mode chỉ tìm kiếm, không reserve quota khi gõ.
- [ ] **02.1d** Onboarding trước lần lưu/xử lý cần consent. Nêu mục đích, dữ liệu giữ lại, báo cáo chuẩn có thể public, xử lý AI từ nguồn GitHub độc lập, video tùy chọn. Có đồng ý chủ động theo mục đích, rút lại, xóa và thay đổi phiên bản. Với group, mở form riêng không công khai ID/quota cá nhân. Chưa có lựa chọn thì chỉ hướng dẫn. Không chuyển text Telegram sang LLM. Tách URL bằng parser local, ánh xạ câu hỏi thành focus `network|secrets|filesystem|license|self_host|summary` rồi chọn các đoạn đã có của report. Câu ngoài tập dùng giao diện web nhập lại độc lập với disclosure riêng. Không lấy dữ liệu chat làm corpus, benchmark hoặc nhãn huấn luyện.
- [ ] **02.1e** Dùng `from.id` thực để tạo khóa pseudonym HMAC có version bằng secret riêng. Lưu chat/user/message ID cần giao tin dưới dạng mã hóa xác thực, khóa tách khỏi DB. Chặn bot, channel post, anonymous sender hoặc sender_chat không quy được về cá nhân. Dẫn họ đến DM. Không dùng username, tên nhóm, IP hoặc chat ID làm khóa quota. Hỗ trợ topic qua message_thread_id đã mã hóa.
- [ ] **02.1f** DM gửi ACK kèm job ngắn, trạng thái, số lượt còn lại và link. Nhóm chỉ hiện trạng thái và kết quả công khai phù hợp. Ưu tiên edit ACK khi có message_id, fallback trả link nếu bị xóa hoặc thiếu quyền. Telegram 429 tôn trọng retry_after. Tin lỗi không gửi lại scan. Cố định callback token một lần, TTL, ràng buộc actor/job/action. Nút tạo video của người khác tính theo người bấm đã đồng ý.

| Thao tác | Hành vi mong đợi |
|---|---|
| `/start`, `/help`, `/privacy`, `/revoke`, `/delete` | Hướng dẫn, kiểm soát dữ liệu, thu hồi và xóa có xác nhận |
| `/scan`, `/review`, link trần | Cùng tuyến kiểm tra, tự nhận loại, chỉ xử lý sau chọn path |
| `/license`, `/compare` | Tra license, so hai commit đã có. Nếu thiếu phải thông báo lượt và xác nhận review mới |
| `/watch`, `/unwatch`, `/watches` | Theo dõi version hoặc thay đổi risk sau pha 04 |
| `/status`, `/quota`, `/cancel` | Trạng thái được phép xem, số dư trong DM, hủy đăng ký của mình |
| `/video`, nút “Tạo video 60s” | Chọn ngôn ngữ, kiểm tra quyền, cache và quota riêng, nhận sau review |
| `/appeal`, `/remove` | Mở form ticket riêng theo report ID. Không gửi chứng cứ qua group |

Trước pha tương ứng, ẩn nút và trả “Chưa bật cho dự án này” nếu gọi lệnh. Không tiêu lượt. Với video yêu cầu từ đầu, lưu intent và thông báo ưu tiên review, chỉ reserve video sau khi review đã được trả và đủ điều kiện.

### 02.2 · Dữ liệu vận hành

Tạo migration tuần tự tại `infra/d1/migrations`. Mọi timestamp UTC. Tách bảng chứa thông tin liên lạc khỏi bảng bằng chứng. Tên cột dưới đây là tối thiểu, thêm index theo mẫu truy vấn, ràng buộc foreign key và enum CHECK. Không lưu payload source/video trong D1.

| Bảng | Khóa và dữ liệu | Bất biến |
|---|---|---|
| actors, consents, contacts | actor_key, purpose, version, granted_at, revoked_at, ciphertext, key_version | Một lựa chọn hiệu lực mỗi mục đích. Xóa contact độc lập |
| inbox | channel, event_id, received_at, request_id, state | UNIQUE(channel,event_id). Dùng tombstone ngắn hạn chống replay |
| targets, snapshots | repository_id, kind, scope_path, commit_sha, manifest_hash, license_state | UNIQUE(target_key). Không mất lịch sử khi đổi tên |
| works | work_id, dedup_key, kind, state, priority, due_at, attempt, lease_until, generation, cancel_requested | UNIQUE dedup_key đang active. Cho lần mới sau failure qua partial unique index |
| subscriptions | work_id, actor_key, delivery_ref, focus, request_id, state | Tách người theo dõi khỏi initiator. Không trừ lượt khi join |
| quota_events | reservation_id, actor_key, utc_day, bucket, work_id, status | UNIQUE(work_id,bucket). Reserved và consumed cùng tính hạn mức |
| budgets | utc_day, provider, held_microusd, spent_microusd, ceiling | Số nguyên, quyết toán theo unique attempt, chặn vượt trần |
| outbox | event_key, work_id, event_type, due_at, attempts, delivered_at | UNIQUE(event_key). Retry sau crash, không gửi raw input vào queue |
| reports, publications | report_id, analysis_key, evidence_hash, policy_version, visibility, git_sha, state | Bản approved canonical duy nhất theo analysis_key. Lưu revision thay thế |
| videos, media_rights | video_key, report_id, profile, storage, sha256, provenance_id, state | Chỉ public khi rights được duyệt và asset kiểm tra xong |
| watches, tickets, suppressions, audit_events | target, actor_ref, decision, reason_code, expires_at, recorded_at | Kiểm tra suppression khi nhập, build, publish và phát thông báo |

**API nội bộ** chỉ cho workload đã xác thực qua identity ngắn hạn, TLS và scope. Gateway sở hữu D1. Không phát URL quản trị ra public. Cấm tin tuyệt đối dữ liệu do worker gửi.

| Endpoint dự kiến | Đầu vào và đầu ra | Lỗi cần test |
|---|---|---|
| `POST /internal/v1/intake` | event, actor, target đã resolve, nonce → choice/cache_hit/joined/reserved/denied | 409 idempotency conflict, 422 scope, 429 quota |
| `POST /internal/v1/leases` | worker identity, pool → work_id, lease token, generation, deadline hoặc 204 | 403 sai pool, 429 hết slot |
| `POST /internal/v1/jobs/{id}/heartbeat` | generation, attempt, token → TTL mới giới hạn | 409 stale, 410 canceled |
| `POST /internal/v1/jobs/{id}/result` | generation, digest, schema, object_ref đã cấp → ack idempotent | 409 stale, 422 kết quả sai |
| `POST /hooks/github` | HMAC webhook, delivery ID → trạng thái CI đã kiểm tra repo, SHA, run | 401 signature, 403 sai nguồn, replay no-op |
| `GET /status/{opaque_token}` | Token entropy cao, TTL ngắn, no-store, noindex → trạng thái tối thiểu | 404 token sai/hết hạn. Không hiện contact, prompt hoặc chi tiết bị giữ |

### 02.3 · Thuật toán quota và chống trùng

- [x] **02.3a** Đầu vào chưa chọn scope trả HTTP 200 `choice`, không admission. Callback tạo intent riêng với nonce mới và tham chiếu selection có hạn. Khi đã chọn, thống nhất wire enum và DB gồm `cache_hit` hoặc `joined` trả 200, `reserved` trả 202 và `denied` kèm reason trả 422/429. Replay cùng ID và payload trả lại đúng HTTP, mã và request_id đã lưu, không tạo nonce hay charge lại. Đổi payload cùng ID trả 409. Trước khi trả lại nội dung vẫn kiểm tra quyền và suppression hiện tại. Validate và resolve trước. Bỏ qua URL lỗi, submission bị cấm, chưa chọn skill. Chỉ cache hit khi bản canonical đầy đủ, cùng analysis_key còn hiệu lực, đang được phép xem. Trả miễn lượt cả khi người gửi đã hết quota. INCOMPLETE có thể xem theo report_id nhưng không chiếm cache thành công. Với lỗi tạm, cooldown 5 phút rồi cho phép thử lại trong ngân sách. Với lỗi cấu trúc cần đổi nguồn hoặc policy. Khi thành công, thay con trỏ canonical bằng compare-and-swap, giữ revision cũ. Nếu có work đang chạy thì join miễn lượt. Có giới hạn số subscriber và tốc độ tra cache để chống spam.
- [x] **02.3b** Lấy ngày từ clock máy chủ UTC khi reserve, reset bằng khóa ngày mới, không cần cron xóa counter. 3 review/ngày, tối đa 1 review mới active/người, 1 video/ngày và 1 video active. Một URL repo nhiều skill tạo selection trước. Nếu chọn 3 path mới thì tạo lịch xử lý tuần tự, thông báo chi phí, kiểm tra cache/quota lại khi từng job được nhận. Không tự đẩy phần dư qua ngày mới.
- [ ] **02.3c** D1 dùng `batch()` gồm prepared statements trong một transaction, không ghép `BEGIN` qua nhiều request. Tạo candidate work với ID ngẫu nhiên riêng cho mỗi intent. INSERT SELECT có điều kiện chống cache/active, chống duplicate inbox, đếm reserved + consumed trong ngày dưới trần và điều kiện active. UNIQUE partial index chống hai leader. Các INSERT reservation, subscription, outbox chỉ SELECT leader có đúng ID mới, nhánh join liên kết work đã tồn tại. Cùng batch ghi trạng thái admission để replay trả đúng kết quả. Nếu điều kiện hụt, phân loại lại theo state trong batch. Rollback toàn bộ khi constraint lỗi, retry đọc primary có giới hạn. Test bằng D1 local và staging cạnh tranh thật, không chỉ mock DB.
- [x] **02.3d** Chuyển reserved → consumed khi báo cáo hợp lệ đã sẵn sàng trả. Mọi review INCOMPLETE, hết ngân sách, lỗi hạ tầng cuối cùng hoặc video fail trước bàn giao đều chuyển reserved → refunded đúng một lần theo ngày gốc. Bật giới hạn chống spam theo số lần thử độc lập với quota. Trường hợp held do quyền công bố, không tính nếu chưa trả được kết quả dùng được. Lỗi bot sau khi đã có trang kết quả thì chỉ retry thông báo. Hủy trước chạy chỉ hoàn khi công việc thực sự bị hủy. Với job chung có subscriber khác, hiển thị rõ rằng rút thông báo vẫn giữ lượt của người khởi tạo nếu job tiếp tục và trả được kết quả. Không chuyển phí cho người tham gia. Nếu phải rút quyền xử lý của initiator trước dispatch thì hủy toàn job, hoàn reservation và mời subscriber tạo yêu cầu mới. Hủy và nhận lease dùng cùng CAS để chỉ một thao tác thắng. Hủy khi đang chạy chỉ dừng thông báo của người đó trừ trường hợp cần dừng vì quyền hoặc sự cố.
- [x] **02.3e** Hạn mức theo group, burst per actor, cooldown sau nhiều URL sai, trần queue theo nguồn, công tắc dừng submit và budget chung. Không cho đổi chat, đổi username hoặc replay update để reset. Đặt lại pseudonym key có giai đoạn đọc song song để không tạo hai quota trong cùng ngày.

### 02.4 · Worker, retry và notification

```mermaid
stateDiagram-v2
    [*] --> Received
    Received --> Resolved
    Resolved --> Cached
    Resolved --> Joined
    Resolved --> Queued
    Queued --> Running
    Running --> RetryWait
    RetryWait --> Queued
    Running --> Validating
    Validating --> Ready
    Validating --> Held
    Held --> Ready
    Held --> Rejected
    Running --> Failed
    Queued --> Canceled
    Ready --> Delivered
```

- [ ] **02.4a** Mỗi request theo subscription. `Cached` và `Joined` không tạo leader. Work của leader dùng queue P1 scan skill, P2 AI review, P3 publish, P4 repo, P5 script, P6 render, P7 regeneration. P0 cache đi trực tiếp. Kênh trả kết quả không phải đợi publish. Tách pool review, publish và video. Dành slot cho review, weighted fairness cho repo, tránh đói hàng đợi. Worker nền không sống trong Actions.
- [ ] **02.4b** D1 là ledger. Producer ghi business transition + outbox cùng batch. Relay phát tham chiếu gồm domain, kind, work_id và generation, phân biệt sent_at với consumer_acked_at. Consumer chỉ ack sau khi cập nhật D1 thành công, kiểm tra domain, generation, state và due_at, bỏ qua delivery cũ hoặc lặp. Consumer Worker chuyển trạng thái ready cho scheduler. VM bên ngoài pull lease qua API được xác thực, không giữ Queue message hàng phút để đợi scan. Job chỉ chuyển trạng thái bằng compare-and-swap trên state, generation và lease chưa hết. Heartbeat 30 giây, TTL 120 giây, timeout scan 600 giây, render 1.800 giây. Mỗi attempt có thư mục và đường dẫn object riêng.
- [ ] **02.4c** Sau 2 retry có jitter chuyển DLQ, hoàn lượt nếu cần và báo mã tra cứu. Không retry lỗi 4xx vĩnh viễn. Tác vụ reconcile mỗi 5 phút thu lease quá hạn, kiểm tra outbox bị bỏ, run bị hủy và record không có job. Quét cả work chưa có lease đã quá due_at 5 phút dù relay ghi sent, nếu thiếu consumer ack hoặc chưa được lập lịch thì phát lại có giới hạn, kiểm tra trạng thái và generation hiện tại. Stale attempt không được publish kể cả đã tải object xong. Mọi side effect dùng event_key xác định. Nếu Telegram gửi thành công nhưng timeout chưa có message ID, ghi unknown và ưu tiên link trạng thái thay cho spam retry.
- [ ] **02.4d** Chỉ trả kết quả riêng sau lọc quyền và thông tin nhạy cảm. Trạng thái `HELD` không cung cấp URL bằng chứng. Giải phóng slot worker khi chuyển held. Nếu sau 6 giờ vẫn không thể trả kết quả hợp lệ thì kết thúc job, giải phóng suất người dùng và hoàn đúng một lần. Duyệt công bố là tiến trình riêng, không giữ reservation sau khi đã quyết toán. Khi dùng guest, chỉ lộ tiến trình và kết quả cho phép công khai, không đưa câu hỏi riêng hay báo cáo nội bộ vào link chia sẻ. Khi link hết hạn, tra lại qua DM đã xác thực.
- [ ] **02.4e** Bot render từ schema, định dạng theo locale, escape MarkdownV2 hoặc plain text. Gồm repo/path, SHA ngắn kèm link đầy đủ, thời điểm, verdict, phạm vi, finding counts, 1–3 lưu ý, quyền, license, hạn chế. Nút báo cáo, GitHub, lịch sử, watch, video, khiếu nại. Cập nhật video sau mà không thay verdict.

**Nghiệm thu 02** — `pnpm test:d1 && pnpm test:queue && pnpm test:telegram`. Bắn 100 request cùng target phải có 1 work và 1 reservation, 99 subscriber hoặc replay hợp lệ. 10 request khác target cùng user không vượt trần và 1 active. Test cập nhật lúc 23:59:59/00:00:00 UTC, late refund, bot timeout, lỗi ngân sách, callback người khác và worker chết. Nếu Queue lỗi, outbox phải còn nguyên. Nếu D1 lỗi, không nhận việc mất dấu.

<a id="phase-03"></a>

## Pha 03 · Registry GitHub, web, CI/CD và public beta

**Kết quả** — release public đầu tiên có thể dựng lại, có báo cáo theo SHA, danh sách queue đã lọc, badge, API, site và quy trình khiếu nại. Thử chuyển một batch CI sang self-hosted, kiểm tra tương đương rồi chuyển ngược. Không cấp quyền ghi cho tiến trình đọc repo cộng đồng.

### 03.1 · Nguồn dữ liệu Git và phát hành

- [x] **03.1a** Tạo `packages/registry`, `apps/publisher`, `apps/site`, `infra/actions`, `infra/runners` và `infra/ops`. Dùng GitHub App cài riêng cho repo đích với quyền nội dung tối thiểu theo chức năng. App tích hợp thứ hai hoặc danh tính tách biệt cho private infra. Không cấp token ghi repo nguồn. Bật bảo vệ main, review thay đổi workflow/policy, CODEOWNERS, secret scanning phù hợp, không auto-approve PR sửa code.
- [ ] **03.1b** Tiếp nhận contribution qua form hoặc bot sau khi xác minh public, đủ quyền, scope hỗ trợ, không trùng, không có yêu cầu chặn. Tạo manifest chuẩn gồm repo ID, URL canonical, SHA, path, kind, digest và policy. Gom các đề xuất đủ điều kiện thành data PR trên nhánh riêng do App tạo. Không cho người gửi viết YAML, ref workflow, branch name hoặc shell. Chỉ đưa vào queue công khai sau sàng lọc. Dữ liệu chờ duyệt riêng chỉ ở D1.
- [x] **03.1c** Lưu báo cáo dưới `registry/{skills|repos|mcp|packages}/<repo-id-or-ecosystem-key>/<scope-id>/reports/<sha-or-version>/<report-id>.json` và `.md`. Dùng scope_id toàn cục theo 01.2e, ghi path gốc trong metadata. Với package, dùng domain, registry, ecosystem, kind và canonical_name làm scope, tách version và digest khỏi scope. `metadata.json`, `latest.json`, `history.json` trỏ bản đã duyệt. `registry/index.json`, `stats.json`, `queue.json`, `releases/<release-id>.json` sinh theo lô. Tên file do hệ thống tạo, chống traversal. Không commit source, raw artifact, chat, token, PII hoặc MP4 vào Git.
- [x] **03.1d** Giữ private staging tới khi schema, rights, visibility, suppression, coverage và thủ tục công bố đạt yêu cầu. Bot có thể trả bản tóm tắt đã lọc trước. Với finding nhạy cảm, chỉ hiển thị trạng thái pending. Cho phép công bố bản incomplete có ghi nhãn, không đưa vào danh sách khuyến nghị. BLOCKED công bố sau xác nhận và loại bằng chứng gây hại. Danh mục đề xuất chỉ dùng kết quả đầy đủ, mới và đạt ngưỡng.
- [ ] **03.1e** Publisher duy nhất chốt report đã duyệt, latest pointers, Markdown, stats và manifest bằng một Git tree/commit hoặc PR snapshot sau khi check pass. Tránh lost update bằng kiểm tra parent SHA, rebase/rebuild khi cạnh tranh. Không force push. Trước khi cập nhật latest phải so với head hiện tại, lịch sử và priority revision để job cũ về trễ không đè kết quả mới. Tạo release ID và payload digest idempotent. Đọc lại commit đã merge, kiểm tra digest rồi mới đánh dấu published.
- [ ] **03.1f** Nếu có object cũ cùng ID khác digest, dừng và báo xung đột. Crash sau merge trước cập nhật DB thì reconcile từ manifest Git. Website build thất bại giữ deployment trước chỉ sau kiểm tra danh sách chặn độc lập. Bot chỉ dẫn report đã lọc còn quyền. Lưu publication log không chứa nội dung nhạy cảm. Xác minh lại license, private/deleted và suppression trước mỗi lần tái xuất bản.

### 03.2 · Hợp đồng thực thi và policy định tuyến

| Tác vụ | GitHub-hosted public | Self-hosted Actions qua infra riêng | External độc lập |
|---|---|---|---|
| Lint, test, benchmark fixture, build CLI/website | Có | Có | Có |
| Kiểm tra schema, index, badge và release của registry | Có | Có | Có |
| Tái kiểm tra mẫu đóng góp đã chấp nhận cho release, trong phạm vi dự án | Có điều kiện, mặc định tắt quét nguồn ngoài | Cùng kiểm tra chính sách | Mặc định |
| Một URL hay prompt gửi Telegram, scan theo yêu cầu, xử lý private, worker chờ việc | Không | Không làm backend cho dịch vụ | Có |
| Dựng video tùy ý, Daily, lịch mạng xã hội | Không | Không | Có |
| Build tài liệu hoặc demo của chính bản phát hành SoiRepo | Có nếu đúng mục đích, có quyền nội dung | Có | Có |

GitHub cho miễn phí phút **standard hosted cho repo public**, chịu điều khoản, quota storage, giới hạn sử dụng và hạ tầng khả dụng. Self-hosted Actions vẫn phải tuân thủ điều khoản áp dụng. Không chạy worker polling 24/7 trong Actions, không tạo repo/tài khoản chia tải để lách giới hạn, không tự sinh commit rỗng để xin compute. Batch và PR không thay đổi bản chất dịch vụ. Nếu chưa rõ ranh giới giữa quét cộng đồng và CI, để scan trên máy độc lập, chỉ chạy check dữ liệu/build trên GitHub. Đối chiếu GitHub Support trước khi mở rộng CI đọc nguồn bên thứ ba.

- [x] **03.2a** Viết `packages/execution` với `ExecutionRequestV1` gồm purpose, trusted_manifest_ref, immutable_digest, image_digest, policy_digest, resource_class, deadline và job_id. `ExecutionResultV1` gồm job_id, generation, outcome, attempts, metrics, report_refs, digests, coverage, error_code. Máy chạy chỉ nhận tham chiếu validate, không nhận chuỗi lệnh. `purpose` cấp từ backend, không từ URL, prompt hay label do khách tạo. Kiểm thử deny-by-default cho ma trận trên.
- [ ] **03.2b** Ba driver `github-hosted`, `self-hosted`, `external` dùng cùng CLI, input schema và output schema. `REGISTRY_EXECUTOR` chỉ điều khiển CI hợp lệ. `SERVICE_EXECUTOR=external` độc lập, không có fallback sang GitHub. Dùng chung image OCI khóa theo digest từ GHCR. Chạy cùng fixture với network tắt, so normalized findings, coverage, verdict, rule và score, bỏ timestamp, run ID. Replay AI fixture khi kiểm tra tính tương đương.
- [ ] **03.2c** Kiểm tra năng lực backend trước dispatch. Hosted dùng workflow allowlisted ở repo public, ref tin cậy. Self-hosted chọn workflow của repo private `suminhthanh/soirepo-infra` dự kiến, không gắn runner vào repo public. External qua lease pha 02. Không cho đầu vào không tin cậy chọn `runs-on` hoặc tên repo. Mỗi lần đổi mode ghi audit.

### 03.3 · Workflow GitHub Actions Free

| File cần tạo | Kích hoạt | Job và quyền |
|---|---|---|
| `.github/workflows/pr-checks.yml` | pull_request | Lint, typecheck, test fixture, schema, actionlint. Hosted, read-only, không secrets hay cache ghi được cho nhánh tin cậy |
| `.github/workflows/registry-check.yml` | Data PR giới hạn path, merge queue nếu bật | Validate dữ liệu thuần, chỉ dùng công cụ từ base tin cậy. Không tải hoặc chạy repo được đề xuất, không ghi |
| `.github/workflows/registry-batch.yml` | workflow_dispatch từ App hoặc maintainer ở main đã bảo vệ | Đọc manifest có trong commit tin cậy, revalidate, tách matrix theo shard. Không nhận URL hoặc câu lệnh tự do |
| `.github/workflows/release.yml` | Push main thay đổi bản phát hành hoặc dispatch tin cậy có kiểm tra digest | Assemble, verify, job publisher riêng có contents:write chỉ khi thật sự cần upload Release. Không thực thi artifact |
| `.github/workflows/site.yml` | Snapshot registry merge, deployment thủ công được phép | Build tĩnh quyền đọc. Dùng Pages Git integration hoặc job deploy riêng khóa phạm vi project, chỉ một nơi điều khiển deploy |
| `.github/workflows/cleanup.yml` | Sau run tin cậy hoặc lịch đối soát có việc | Chỉ actions:write và read cần thiết. Duyệt đúng run, artifact ID, tuổi và trạng thái. Không checkout code PR |
| `.github/workflows/benchmark.yml` | Thay policy/engine hoặc yêu cầu maintainer | So kết quả fixture, drift, thời gian và tài nguyên. Không tự chạy trên URL bên ngoài |

- [x] **03.3a** Pin action bên ngoài bằng full commit SHA đã kiểm tra, image bằng digest, khóa dependencies và lập SBOM. Mặc định `permissions: {}`, nâng đúng từng job. `persist-credentials: false`. Không dùng pull_request_target chạy source fork. Không dùng output chưa sanitize để dựng script, matrix, GITHUB_ENV hay path upload. Không làm privileged workflow_run đọc rồi thực thi artifact. Secrets AI, bot, GitHub App private key không đặt ở scan job.
- [ ] **03.3b** Mốc tài liệu 26/12/2026, Free có 20 hosted jobs đồng thời theo chủ tài khoản/tổ chức, matrix tối đa 256 jobs/run, 6 giờ/hosted job. Public Linux `ubuntu-24.04` tiêu chuẩn 4 CPU, 16 GB RAM, 14 GB SSD theo tài liệu tại thời điểm lập. Không đảm bảo luôn đủ máy. Đo disk trước chạy, chọn image slim, không kéo trọng số lớn mỗi job. Rà soát billing, cache, storage và giới hạn hiện hành trước go-live.
- [ ] **03.3c** Bắt đầu 1 active batch, 24 đơn vị/batch, max-parallel 4. Sau benchmark tăng 8 rồi 12, tối đa 4 job kiểm chứng AI nếu hợp lệ, còn ít nhất 4 slot dự kiến cho aggregate, publish, web và workflow khác. Bình thường AI review chạy external, slot dư có thể để trống. Đây là giới hạn do ứng dụng đặt, không giữ chỗ GitHub. Khi có workflow khác lấy slot thì chờ hoặc hạ cap. Bật fail-fast false, kết quả từng shard độc lập, timeout 10 phút, split trước 256. Chỉ gộp shard đã qua validation.
- [ ] **03.3d** D1 giữ capacity lease toàn cục, không cộng dồn max-parallel của nhiều matrix. Trước dispatch, khóa batch bằng digest, tính pending/running, lưu dispatch nonce, chưa thấy workflow thì đối soát trước retry. Callback check repo ID, workflow ID, SHA, ref, actor và run ID từ GitHub API. Release publisher serialize theo group riêng và đối soát D1. Không dựa vào thứ tự pending mặc định hoặc coi GitHub concurrency là hàng đợi bền.
- [ ] **03.3e** Không phụ thuộc chuỗi workflow do push bằng GITHUB_TOKEN tự kích hoạt. Dùng needs trong cùng workflow, workflow_call hoặc dispatch có kiểm soát. App tạo data PR chỉ khi có thay đổi thật. Loại output paths khỏi trigger tạo input. Đồng bộ read-only kết quả về private control plane qua webhook đã verify hoặc OIDC giới hạn subject, audience, repo, ref và workflow.

Khung YAML minh họa cho repo public, **không phải workflow hoàn chỉnh**. `prepare` phải giới hạn số lượng, shard ID theo định dạng cố định, `parallel` do quản trị ấn định. `validate-shard` là lệnh tin cậy cần cài sẵn hoặc từ checkout được pin. Thêm job tổng hợp, artifact theo ID riêng và cleanup. Không cho PR sửa manifest để thay đổi image.

```yaml
permissions: {}
jobs:
  validate:
    needs: prepare
    if: ${{ needs.prepare.outputs.has_work == 'true' }}
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    timeout-minutes: 10
    strategy:
      fail-fast: false
      max-parallel: ${{ fromJSON(needs.prepare.outputs.parallel) }}
      matrix:
        include: ${{ fromJSON(needs.prepare.outputs.shards) }}
    steps:
      - name: Validate approved shard
        env:
          SHARD_ID: ${{ matrix.id }}
        run: soirepo validate-shard --id "$SHARD_ID"
```

### 03.4 · Self-hosted, chuyển đổi và dọn dẹp *(Superseded by [ADR 0006](./docs/adr/0006-no-self-hosted-and-readonly-reviewer.md): no self-hosted runners; replaced by GitHub-hosted Actions + Cloudflare)*

- [ ] **03.4a** Tạo môi trường thử trong mạng riêng biệt. Runner manager được tin cậy tạo VM sạch cho một job, đăng ký JIT với repo infra private, chọn nhãn scale set cố định. Chỉ checkout controller được pin. Chặn truy cập mạng nội bộ, metadata cloud và secrets host. Runner cho fork hoặc PR public không có đường vào. Không dùng personal workstation hay runner bền giữa các lượt. Thêm autoscaling tới trần dựa trên RAM, CPU, disk, số IP, chi phí. ARC dùng riêng khi có K8s. Scale về 0 lúc nhàn.
- [ ] **03.4b** Runner JIT tự mất đăng ký không đồng nghĩa VM bị hủy. Controller ngoài VM chịu trách nhiệm hủy instance và volume, thu hồi credential, chuyển log đã lọc và dọn object. Watchdog có TTL độc lập kể cả cancel, mất heartbeat hoặc mất điện. Mỗi job dùng thư mục do launcher tạo bằng mktemp trong RUNNER_TEMP, không ghép URL. Cleanup khi kết thúc và trap signal, kill process tree, xóa đúng volume theo label owner/run/attempt. Cấm xóa toàn host hoặc prune trên máy dùng chung.
- [ ] **03.4c** Không upload source thô, AI transcript, artifact chứa token hoặc PII kể cả ngắn hạn. Intermediate chỉ chứa JSON đã lọc, tên duy nhất theo run/attempt/shard, lưu `retention-days: 1`. Kiểm tra hash và sự tồn tại của bản công bố xong rồi xóa đúng artifact ID, ghi kết quả. Nếu không công bố, lưu mã lỗi tối thiểu và để TTL dọn. TTL không thay audit. Workflow logs 7 ngày khi cấu hình hỗ trợ, cache dependency tin cậy theo lockfile có hạn dùng, không cache repo đầu vào. Theo dõi storage cả khi rerun.
- [ ] **03.4d** Runbook chuyển mode — dừng cấp batch mới, drain hoặc đánh dấu attempt cũ mất quyền, xác nhận không có publisher song song, đổi REGISTRY_EXECUTOR, chạy 1 canary với digest cũ, so golden, rồi 10% và 100%. Nếu drift, queue tăng hoặc lỗi cô lập, khóa driver, quay lại cấu hình trước và replay các work chưa có kết quả. Giữ nguyên report ID đã phát hành. Nếu policy không cho phép hosted thì quay về external, tuyệt đối không bỏ qua điều kiện.
- [ ] **03.4e** Fault drill với 100 item, 1 duplicate dispatch, 1 worker treo, 1 artifact sai hash và 1 kill giữa upload. Chứng minh không mất item, không tăng quota, không ghi đè, không orphan VM sau TTL + một vòng sweep, chi phí không vượt trần. Kiểm tra bằng inventory nhà cung cấp, không chỉ trạng thái GitHub.

### 03.5 · Website, dữ liệu mở và trải nghiệm xem

- [ ] **03.5a** Homepage có search toàn văn, số repo/skill riêng biệt, trạng thái theo loại, queue đã sàng lọc, gần đây, mới cập nhật, xu hướng, đánh giá cao, rủi ro mới và thống kê từng engine. Không đưa repo chặn hoặc report stale vào danh sách gợi ý cài. Số liệu tính trên latest mỗi scope, hiển thị ngày cutoff, cỡ mẫu và unknown. Không đếm lại mỗi lần rescan. Trending theo nguồn công khai hoặc thống kê đủ ẩn danh được phép, không lấy danh tính trong nhóm.
- [ ] **03.5b** Trang `/skills`, `/repos`, `/mcp`, `/shorts`, `/queue`, `/stats`, `/methodology`, `/policy/*`, `/r/<report-id>`. Search và filter theo loại, risk, fresh, license, agent, ngôn ngữ, quyền mạng, shell, token, env, dependencies, không cần cài thêm. “Không phát hiện” khác “không có”. Chỉ nêu tương thích khi có bằng chứng. Trang report gồm Overview, Security, Permissions, Network, AI Review, License, History, Compare, Video và Raw JSON.
- [ ] **03.5c** Sinh `/api/v1/index.json`, `/api/v1/skills.json`, `/api/v1/stats.json`, `/api/v1/queue.json`, `/api/v1/reports/<id>.json`, `/api/v1/targets/<scope-id>/history.json`, `/api/v1/badges/<scope-id>.svg`. Alias owner/repo chỉ hợp lệ khi scope duy nhất, nếu nhiều skill trả danh sách. Giữ pagination bằng shard manifest, ETag, cache có thể thu hồi cho report theo ID, không dùng immutable cho dữ liệu có thể bị gỡ, TTL ngắn cho latest và badge. API public read-only. Không cho phép CORS credential.
- [x] **03.5d** Badge SVG sinh từ enum, chứa mức rủi ro hoặc trạng thái, ngày + SHA ngắn, link đến chi tiết. Ngay pha 03 dùng Worker kiểm tra HEAD cho mọi scope được truy cập, kể cả không có watch. Cache theo repo + ref tối đa 15 phút, dùng ETag và coalesce request. Badge/latest được phục vụ qua Worker, TTL HTTP không vượt phần còn lại của thời hạn kiểm tra, không stale-if-error. Đổi HEAD hoặc policy đã biết thì STALE. Hết hạn mà chưa xác nhận lại, bị rate limit hoặc API lỗi thì UNKNOWN, không dùng màu xanh. Hiển thị thời điểm xác minh. Pha 04 bổ sung thông báo chủ động. Link lịch sử theo commit dùng đúng kết luận và ngày cũ. Mã nhúng README copy được. Bản bị gỡ trả 410 qua lớp phục vụ, invalidate edge và regenerate index/search.
- [ ] **03.5e** Desktop/mobile 360–1440 px, keyboard, focus, contrast, text kèm màu, vi/en, dark mode theo hệ thống, tải chậm video không autoplay. CSP, text escape, không tải hình ngoài từ README. Trang chờ không lộ sender, queue chỉ mã public và trạng thái. Kiểm tra 404/410, empty, partial, suppressed, offline và tải 10.000 fixture qua static shards.
- [ ] **03.5f** Hoàn tất toàn bộ [gates pháp lý](#rights) trước public beta. Thu metrics latency P50/P95, cold start, queue age, DLQ, hit ratio, cost/review, error per engine, drift, report bị sửa/gỡ và video backlog. Tách nhãn metric khỏi repo, username và URL nhạy cảm.

- [x] **03.5g** Đặt lớp kiểm tra suppression trước mọi route công khai do SoiRepo kiểm soát, độc lập với build và cache. Chặn truy cập trực tiếp origin, preview và domain phụ chưa qua kiểm tra. Manifest lưu version của danh sách chặn. Nếu có lệnh gỡ mới, trả 410 cho đối tượng, tạm ngừng phục vụ cả shard tìm kiếm, API tổng hợp và trang tĩnh có dữ liệu đó cho đến bản sạch. Nếu không đọc được danh sách chặn, khóa đường dẫn có nguy cơ. Không cho phép rollback xuống snapshot chưa đối soát. Xử lý public Git và tài sản đã phát hành theo R4c, vì lớp phục vụ không thu hồi được bản sao độc lập.

**Nghiệm thu 03** — `pnpm test:registry && pnpm test:actions && pnpm test:routing && pnpm build:site && pnpm test:e2e`. Chạy actionlint và test một lần trên hosted, JIT và external trong staging được cấp phép. Chưa có runner thật thì ghi phần đó chưa đạt staging. Phục hồi site từ Git, khôi phục DB thử, hạ bản lỗi, xác nhận build mới không tái xuất bản dữ liệu bị gỡ.

<a id="phase-04"></a>

## Pha 04 · Từ SoiSkill tới SoiRepo

**Kết quả** — cùng một URL có thể mở báo cáo toàn repo hoặc từng skill. Mở rộng bằng profile cụ thể, giữ hợp đồng định danh, quyền, quota và báo cáo. Ưu tiên repo GitHub công khai bất kỳ ngôn ngữ nào. Với định dạng chưa hỗ trợ, trả phần phân tích thực sự có kèm lý do giới hạn.

### 04.1 · Review repo và MCP

- [x] **04.1a** Thêm `packages/profiles/repository` và `packages/profiles/mcp`. Router phân loại skill, collection, MCP, plugin, repo hoặc hybrid từ tree/manifest. Repo có nhiều loại phải hiển thị nút “Cả repo” và “Chọn skill”. Một lượt toàn repo chỉ bao gồm profile tổng quan. Phân tích chi tiết từng skill vẫn theo quota riêng, có xác nhận. Không chạy mặc định tất cả module đắt tiền.
- [ ] **04.1b** Lập inventory từ tree, metadata GitHub, README được phép xử lý, manifest, lockfile, tài liệu deploy, workflows, entrypoints, Dockerfile và cấu hình sample. Không lấy issue/comment cá nhân. Ưu tiên [Licensee](https://github.com/licensee/licensee) MIT và kết quả SPDX GitHub cho nhận diện giấy phép, kiểm tra LICENSE lồng nhau, file header, NOTICE, ngoại lệ. [Linguist](https://github.com/github-linguist/linguist) MIT hỗ trợ thống kê ngôn ngữ. Trạng thái license do công cụ suy ra cần đối chiếu với bản gốc.
- [ ] **04.1c** Ngân sách repo thử nghiệm 25 MiB, 1.000 file tải, 1 MiB/file, 10 phút. Xử lý paginated tree khi API cắt kết quả. Với monorepo lớn, hỏi chọn path hoặc chỉ map metadata, báo total nếu biết, inspected, skipped_by_reason, bytes và scope. Không suy ra an toàn toàn repo từ sample. Repo không pin được SHA hoặc không còn public thì dừng, không gửi bản cũ như bản mới.
- [ ] **04.1d** Viết tóm tắt mục tiêu, ai nên dùng, tính năng, kiến trúc, luồng dữ liệu, dependency, tình trạng bảo trì, setup theo tài liệu, yêu cầu để tự host, chi phí có căn cứ, giấy phép và hạn chế. Mọi phát biểu cụ thể có file/dòng hoặc nguồn metadata kèm SHA. Phân biệt “tác giả mô tả”, “quan sát tĩnh” và “chưa kiểm chứng runtime”. Không tự bịa RAM, benchmark, command hay khả năng triển khai. Sơ đồ tự dựng từ bằng chứng đã lọc.
- [x] **04.1e** MCP profile chỉ đọc khai báo tool/resource/prompt, transport stdio/HTTP, phạm vi file, mạng, token, consent, tác động ghi và điều kiện khởi động. Không khởi chạy server, kết nối endpoint hay gọi tool nguồn. Unknown nếu khai báo tạo động. Thêm profile cho Claude Code plugin, Codex plugin, Cursor Rules và agent workflow theo định dạng đã xác minh. Các profile mới có policy riêng. Chưa calibration thì score null, không dùng điểm skill để so khác loại.

### 04.2 · Version, release, PR và package

- [x] **04.2a** Đọc tag và release đúng SHA, so sánh hai snapshot và đánh dấu thay đổi license, egress, dependency, quyền, config, high mới, finding đã khắc phục, thay đổi độ phủ. PR lưu base SHA và head SHA riêng, fingerprint diff và scope. Chỉ đọc patch/metadata công khai, không chạy PR, không tự bình luận. Nếu policy khác hiển thị hai cột và cảnh báo không so điểm, cho re-evaluate cùng policy nếu đủ điều kiện.
- [ ] **04.2b** `/watch` qua DM, lưu consent và preference cho new commit, release, tăng quyền, đổi license hoặc hạ mức tin cậy. Webhook chỉ với repo đã cài App hợp lệ. Các repo còn lại dùng polling external có ETag, jitter, quota API, backoff Reset, coalesce watcher cùng target. Thấy SHA mới thì đánh dấu stale trước, dedup rescan vào ngân sách bảo trì riêng. Nếu hết ngân sách gửi link phiên bản cần kiểm tra, không tự trừ quota người dùng. Unwatch, revoke, đổi private và takedown phải dừng polling/notify.
- [ ] **04.2c** Hỗ trợ npm, PyPI và image OCI/Docker bằng registry chính thức đã allowlist. Pin version + integrity hoặc digest. Đọc manifest/SBOM ở chế độ không thực thi, không chạy hook, docker run hay tải layer vượt giới hạn. Dùng [Syft](https://github.com/anchore/syft) cho inventory, đối chiếu advisory đã công bố bằng [OSV-Scanner](https://github.com/google/osv-scanner) cho lockfile hoặc [Grype](https://github.com/anchore/grype) cho SBOM, đều Apache-2.0 theo upstream. Đồng bộ database có timestamp ở bước tin cậy. DB stale → ghi ngày và kết quả giới hạn. Không gửi inventory nội bộ ra dịch vụ public. Tách khỏi kiểm tra thực hành quản trị repo bằng [OpenSSF Scorecard](https://github.com/ossf/scorecard), chỉ lấy tín hiệu hỗ trợ đã xác minh.
- [x] **04.2d** Áp dụng `TargetV1` dạng discriminated union. GitHub yêu cầu repo_id, commit, path. Package dùng ecosystem, canonical_name, version, digest. PR thêm base/head. Cập nhật CLI, intake, dedup, JSON Schema, worker, publisher, API, site, bot, badge, watch, video và golden tests trong cùng migration. Không dùng SHA giả cho package. Giữ đọc được report v1 cũ.

### 04.3 · Phân phối và dịch vụ riêng

- [x] **04.3a** Xuất CLI dùng được trong môi trường developer. Tạo `packages/action/action.yml` cho maintainer tự kiểm tra PR skill trong dự án của họ, input path trong workspace, policy, minimum_score, fail_on, output report và optional SARIF đã lọc. Exit riêng cho policy fail, thiếu dữ liệu, lỗi hạ tầng. Mặc định không gửi nội dung code ra API. README pin SHA thật sau phát hành. Test fork PR read-only, không secrets.
- [x] **04.3b** Xây `apps/mcp` read-only hỗ trợ `search_skills`, `get_security_report`, `check_skill_version`, `compare_skill_versions`, `get_skill_permissions`. Chỉ đọc index công khai đã sanitize. Schema output có source SHA, stale và coverage, không chèn hướng dẫn cài tự động. SDK TypeScript gọi cùng API, cache ETag, xử lý 404/410. Tách API lookup khỏi API tạo job.
- [ ] **04.3c** Thiết kế pilot private repo theo opt-in chủ repo, GitHub App quyền tối thiểu trên repo được chọn, OIDC/RBAC tổ chức, isolation tenant từ queue tới storage/keys, audit, retention, quota và policy riêng. Không xuất hiện trên public Git, Actions public, badge, Daily, search, analytics repo hoặc cache chéo. Triển khai enterprise registry, on-premises bundle, private MCP và API có đo usage theo hợp đồng sau khi có quyền xử lý. Không bật billing hay gửi dữ liệu thật mặc định.
- [x] **04.3d** Viết tài liệu tương thích CLI, API, schema migration và chính sách extension. Thêm dashboard sức khỏe nguồn theo từng adapter. Thử thay endpoint OpenAI Responses bằng Anthropic Messages và chuyển repo sang MCP profile. Đầu vào có thể khác, các invariant quota, redaction, report envelope và no-write không đổi.

**Nghiệm thu 04** — `pnpm test:profiles && pnpm test:watch && pnpm test:integrations && pnpm test:tenants`. Dùng repo thường, hybrid 3 skill, repo lớn bị cắt tree, MCP khai báo động, release đổi license, PR fork, package không xác định và hai tenant cùng tên repo. Kiểm tra không có dữ liệu chéo và không mất bản lịch sử khi rollback. Nếu phân loại chưa đủ tin cậy, yêu cầu chọn scope và về read-only summary.

<a id="phase-05"></a>

## Pha 05 · Video 60 giây tùy chọn và SoiRepo Daily

**Kết quả** — bật video cho skill ngay khi pha 03 đủ điều kiện. Đầu vào repo thường, MCP, release và compare chỉ bật sau khi có profile pha 04. `VIDEO_ENABLED=false` mặc định. Video không phải phụ thuộc của scan, delivery, verdict hoặc phát hành report.

### 05.1 · Kịch bản và kiểm soát thông tin

- [ ] **05.1a** `apps/media-worker`, `packages/video`, `renderers/lumreels`, `renderers/explainer-video`. Intent phát sinh khi người dùng bấm nút, `/video` hoặc có từ khóa rõ ràng trong prompt. Với report chưa có thì xin xác nhận chi phí review trước. Bắt đầu render sau khi review đã khả dụng và phản hồi đầu đã xử lý. Kiểm tra public rights, suppression, privacy, source visibility và version khi nhận, trước render và trước upload. Nếu fail, giữ report nguyên trạng.
- [x] **05.1b** `video_key` = hash của report_id, revision, language, aspect_ratio, renderer_digest, approved_template_version, voice_id, quyền asset và phiên bản kịch bản. Một bản cho mọi người cùng khóa. Video đã có miễn lượt, job trùng chỉ subscribe. Video lỗi hoàn lượt video, không sửa quota review. `none → requested → rights_check → scripting → rendering → qa → published`, nhánh `held|failed|withdrawn`. Không để trạng thái render ghi đè verdict.
- [x] **05.1c** Chỉ lấy `PublicReportV1` đã được duyệt. AI viết `VideoBriefV1` gồm scene, start_ms, end_ms, caption, narration, evidence_ids và graphic_type từ enum. Mỗi khẳng định truy về finding hoặc fact ID được phép công bố. Không dùng lời quảng cáo, số liệu chưa kiểm chứng hoặc kết luận an toàn tuyệt đối. Nếu thấy báo cáo bị chỉnh hoặc rút trong khi render thì hủy asset và requeue theo bản được duyệt.

| Thời gian | Mục tiêu | Bằng chứng bắt buộc |
|---|---|---|
| 0–5 giây | Vấn đề dự án giải quyết | Summary, nhãn AI hiện từ đầu |
| 5–15 | Tên, đối tượng sử dụng, tình huống | Metadata, phạm vi |
| 15–30 | Tối đa ba khả năng | Fact IDs |
| 30–42 | Cách hoạt động, sơ đồ tự dựng | Thành phần và quan hệ có nguồn |
| 42–53 | License, quyền, lưu ý bảo mật | License state, coverage, finding đã lọc |
| 53–60 | Kết luận trung lập và nguồn | Tên repo, SHA, đường dẫn report |

### 05.2 · Render trong môi trường cô lập

- [ ] **05.2a** Ưu tiên LumReels CLI, 60 giây, vi/en, 9:16 1080×1920, tùy chọn 16:9 1920×1080, 30 fps, H.264, phụ đề đi kèm VTT và trên hình. Tổng mục tiêu ≤25 MiB, thời lượng 57–63 giây. TTS tùy chọn khi đủ quyền, không nhạc mặc định. Chọn template gốc của SoiRepo. Không sao chép phong cách nhận diện đặc trưng, logo, nhân vật hay clip demo của dự án khác.
- [ ] **05.2b** Đọc `cli.mjs`, `action/action.yml`, `docs/examples/lumreels-release-video.yml` tại commit pin. Action hiện sử dụng cùng `LR_REPO` cho đọc và upload, có `--clobber`, còn upload artifact trong workflow. Không chạy mẫu nguyên trạng với target do người dùng gửi. Dùng adapter CLI trên brief nội bộ được lọc. Mặc định template deterministic do maintainer kiểm tra, AI chỉ điền dữ liệu. Nếu cần mã cảnh từ AI, sinh ở tiến trình khác, coi đó là code không tin cậy, duyệt trước trong pilot và thực thi trong VM riêng không mạng, không secret hoặc token ghi, không tắt Chromium sandbox để chạy cho bằng được.
- [ ] **05.2c** Renderer thứ hai Explainer Video cho kiến trúc, CLI, so sánh, release summary. Cùng giao diện `render(brief, assets, profile) -> {mp4, captions, provenance, checks}`. Nếu không đạt profile hoặc thiếu quyền, trả held hoặc dùng template text-only đã duyệt. Không tự chuyển sang dịch vụ TTS online, clone giọng thật hoặc dịch vụ tính phí. Không tự đăng mạng xã hội.
- [ ] **05.2d** QA tự động với ffprobe cho duration, dimensions, fps, codec, audio nếu yêu cầu, kích thước, metadata. Decode thử toàn bộ, so timeline, sample 6 khung để phát hiện đen/tràn, chữ Việt, safe area và độ tương phản. Kiểm tra số, license và verdict so với JSON. Duyệt tay ít nhất 10 video pilot mỗi template/locale và mọi video có cảnh báo nghiêm trọng. Rerender một lần nếu lỗi kỹ thuật có thể khôi phục, trong giới hạn chi phí. Cắt phụ đề hay bịa thông tin là fail.

### 05.3 · Công bố, lưu trữ và gỡ video

- [ ] **05.3a** Dùng `StorageDriver.putVerified/getURL/withdraw` cho `github_release|r2|s3|minio`. Release asset thuộc đúng `suminhthanh/soirepo` cho video là tài liệu của bản phát hành registry thực tế. Không push MP4 vào Git history, không dùng artifact CI làm link dài hạn. Video theo yêu cầu chưa thuộc bản phát hành dùng object storage được phép, hiển thị qua manifest cùng website. Nếu chỉ cho phép Releases thì chờ release, báo “Đã dựng, chờ phát hành” và không chặn review.
- [ ] **05.3b** Hệ thống publish riêng có allowlist repo đích và tag từ release manifest. Tên file `<report-id>-<video-key-prefix>-vi-9x16.mp4`, VTT và provenance. Không ghi vào repo gốc, không dùng clobber, re-upload cùng digest là no-op. Sau upload tải lại xác minh byte/hash và dấu AI, ghi `video_url`, `storage_driver`, `published_at`, `sha256`, license từng asset, provider, template, source commit, release tag, provenance và quyền đã kiểm. Chưa có quyền tái cấp thì không điền CC BY. Không cho model quyết định địa chỉ upload.
- [ ] **05.3c** GitHub Releases tối đa 1.000 file mỗi release, từng file dưới 2 GiB theo tài liệu tại ngày lập. Tính tất cả sidecar và file index, kiểm tra trước phát hành, để dư chỗ. Tôn trọng giới hạn sử dụng quá mức. Không chia release giả để né policy. Nếu media cần gỡ riêng, không đưa lên immutable release. Nếu repo yêu cầu immutable release cho phần mềm thì lưu video ngoài GitHub, ghi link trong manifest. Quy mô cao chuyển R2/S3, phát qua CDN riêng. 1.000 video × 20 MB xấp xỉ 20 GB trước bản sao và phụ đề.
- [ ] **05.3d** `withdraw` chặn phát ngay, cập nhật page, xóa object/asset nếu được, purge CDN, đánh dấu withdrawn, ngăn job đang chạy re-publish, ghi lý do nội bộ và thông báo người liên quan. Kiểm tra trường hợp immutable trước upload. Xử lý release không gỡ riêng được bằng quy trình escalation của maintainer. Không hứa xóa được bản đã tải ở nơi khác.
- [ ] **05.3e** Trả link vào DM/nhóm đã cho phép hoặc cập nhật page guest. Khi thông báo lỗi, giữ video valid và retry delivery riêng. Nếu video stale, giữ version cũ có nhãn, nút tạo mới theo quyền/quota. Đặt trần hai render đồng thời trên hạ tầng độc lập, không chiếm pool review. Nếu P95 review suy giảm, dừng nhận video mới.

### 05.4 · SoiRepo Daily

- [x] **05.4a** Tắt mặc định. Scheduler ngoài Actions tổng hợp theo UTC các báo cáo public còn mới, đủ quyền, chưa bị khiếu nại. Tạo danh sách tối đa 10 mục mỗi loại repo, skill, MCP, bản cập nhật và dự án mới đáng thử. Công bố tiêu chí xếp hạng, chống spam, hiển thị số lượng thật khi không đủ. Dùng video sẵn có hoặc budget biên tập riêng, không lấy quota cá nhân.
- [x] **05.4b** Tạo trang Daily, RSS/JSON và draft vi/en cho Telegram, Facebook Reels, TikTok, YouTube Shorts, cộng đồng VibeCode. Content editor xác nhận quyền, nhãn AI, nguồn và đích trước khi đăng. Không kết nối tài khoản, gửi tin hay bật auto-post chỉ vì bật Daily.

**Nghiệm thu 05** — `pnpm test:video && pnpm test:storage && pnpm test:daily`, rồi `pnpm smoke:render` trên một skill tự tạo và `pnpm smoke:publication` trên kho staging được phép. Mô phỏng renderer mất mạng, thiếu TTS, timeout, asset nội dung sai, job submit trùng, report đổi, takedown trong lúc render và publish nhầm owner. Tất cả phải bảo toàn review. Rollback bằng tắt video, drain render và ngăn upload mới.

<a id="rights"></a>

## Chính sách pháp lý và quyền công bố xuyên suốt

Áp dụng từ pha 01, bắt buộc trước public beta pha 03 và trước bật media pha 05. Đây là tiêu chí kỹ thuật và đề xuất quản trị cho Việt Nam, cần được chủ dự án và chuyên gia pháp lý rà soát theo phạm vi vận hành thực. Không giấy phép nào loại bỏ hoàn toàn trách nhiệm, khiếu nại bản quyền hay DMCA.

### R1 · Bản quyền và đóng góp

| File hoặc vùng | Phải làm |
|---|---|
| `LICENSE` | Nguyên văn Apache License 2.0 cho mã tự viết của bot, CLI, SDK, orchestration, workflow, web và MCP. SPDX trong file thích hợp. Không sửa văn bản chuẩn |
| `NOTICE`, `THIRD_PARTY_NOTICES.md` | Tên chủ thể thực có quyền, attribution cần giữ, dependency, phiên bản, URL, license, nghĩa vụ khi phân phối container/binary. Giữ thông báo MIT với phần sao chép đáng kể. Không tự gán quyền cho một công ty |
| `LICENSES/`, `COPYRIGHT.md` | Bản chuẩn Apache-2.0, CC-BY-4.0, CC0-1.0 và bảng phạm vi theo thư mục. Mỗi output có trường license và ngoại lệ rõ |
| `docs/`, report và video tự biên soạn | Đề xuất CC BY 4.0 chỉ phần có quyền cấp, kèm attribution, đường dẫn giấy phép và thay đổi. Không tự gán quyền sở hữu toàn bộ đầu ra AI hoặc đoạn trích. Quyền CC đã cấp hợp lệ có thể tiếp tục dù gỡ bản lưu |
| Metadata thực tế | CC0 chỉ đối với quyền mà dự án có thể từ bỏ. Không áp dụng cho dữ liệu cá nhân, dữ liệu bị giới hạn bởi API hay toàn bộ kho bên thứ ba |
| `TRADEMARK.md` | Bảo lưu quyền đối với tên, logo và nhận diện thuộc dự án. Cho nhắc tên mô tả trung thực, cấm ngụ ý bảo trợ. Rà soát nhãn hiệu nhóm 09 và 42 tại thị trường mục tiêu |
| `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` | Quy tắc ứng xử, DCO 1.1 và Signed-off-by qua git commit -s cho code, CI xét DCO. Người gửi URL chỉ đề nghị xem xét. Đóng góp media cần bằng chứng quyền riêng và đồng ý license nội dung |
| Repo nguồn, font, ảnh, model, giọng, nhạc | Giữ license gốc. Public/forkable không tự cấp quyền sao chép ngoài phạm vi được phép. Không mirror mặc định. Kiểm tra file lồng nhau, trademark, quyền hình ảnh và TOS nhà cung cấp |

Apache-2.0 được chọn vì có điều khoản sáng chế cho phần đóng góp trong phạm vi xác định, attribution, giới hạn trách nhiệm và không tự cấp quyền nhãn hiệu. MIT đơn giản hơn, không có điều khoản sáng chế rõ tương đương. GPL/AGPL có thêm nghĩa vụ copyleft tùy cách phân phối hoặc cung cấp qua mạng. Với code bên thứ ba, kiểm tra tương thích của bản phân phối trước khi gộp. Có process riêng hoặc dùng CLI cũng không tự xóa nghĩa vụ license.

### R2 · Kiểm tra quyền theo từng mục đích

- [x] **R2a** Tạo `packages/rights`. `RightsDecisionV1` lưu origin, SHA, evidence_ref, basis, policy_version, reviewer, reviewed_at, expires_at và quyết định `allow|hold|deny` riêng cho fetch/process, external_ai, quote, source_redistribution, screenshot, logo, narration, media_publication, report_publication, downstream_license. Không lấy một cờ license chung làm quyền cho mọi thứ.
- [ ] **R2b** Nếu không có license, nhiều license mâu thuẫn, repo private, nguồn bị gỡ, quyền xử lý không rõ hoặc có takedown, chặn phần chưa có căn cứ. Chỉ dùng metadata được phép và đánh giá nguyên bản khi đủ căn cứ. Không mặc định gửi code/README cho AI ngoài, copy screenshot, clip, thương hiệu, avatar hay trích code. Trường hợp cần trích dẫn phải xét Điều 22, 25 Luật SHTT và điều kiện cụ thể, ghi tác giả, nguồn và phạm vi. Không dùng quy tắc phần trăm, số dòng hay số giây suy đoán.
- [ ] **R2c** Với LumReels, kiểm tra [third-party notices](https://github.com/lumtekvn/lumreels/blob/main/THIRD_PARTY_NOTICES.md), giấy phép [GSAP](https://gsap.com/community/standard-license/), HyperFrames, Chromium, FFmpeg theo bản build, font OFL, model card và quyền giọng VieNeu/Kokoro. Tránh mặc định tin rằng giấy phép package bao trùm weights, audio và dịch vụ. Lưu manifest asset và điều kiện reuse. Không đủ quyền thì bỏ voice hoặc thay template được cấp quyền.
- [ ] **R2d** `AI_DISCLOSURE.md` phân vai nhà cung cấp và bên triển khai, thông báo phạm vi AI. Với nội dung công cộng, mặc định ghi nhãn dễ thấy “Video có sử dụng AI · SoiRepo” từ đầu, nhúng dấu nhận diện AI máy đọc được vào MP4, kiểm tra sau encode, upload và chuyển đổi. Không chỉ lưu sidecar. Rà nghĩa vụ Điều 11 Luật AI, Điều 17–18 Nghị định 142/2026/NĐ-CP và tiêu chuẩn kỹ thuật mới nhất. Không giả giọng người thật hoặc dựng lại sự kiện theo cách gây hiểu lầm.

### R3 · Dữ liệu người dùng

- [ ] **R3a** `PRIVACY.md`, `TERMS.md` và bản web dễ đọc liên kết qua BotFather. Ghi rõ chủ thể vận hành thực tế, địa chỉ liên hệ đã xác minh, tuổi và phạm vi người dùng, mục đích, loại dữ liệu, nhà xử lý phụ, địa điểm xử lý, thời hạn, quyền từ chối, xóa, rút consent, khiếu nại, xử lý sự cố. Không triển khai với placeholder pháp lý. Kiểm tra Luật 91/2025/QH15 và Nghị định 356/2025/NĐ-CP, nghĩa vụ đánh giá tác động xử lý/chuyển xuyên biên giới, ngoại lệ, hồ sơ và thời hạn theo tình huống. Lập sơ đồ luồng Telegram, Cloudflare, GitHub, nhà cung cấp AI/TTS, storage, log và backup.
- [ ] **R3b** Xem riêng Telegram Bot Developer Terms và Content Licensing. Không thu thập lịch sử nhóm, tạo tập dữ liệu từ Telegram, dùng tin chat cho AI, training hoặc benchmark. Input bot chỉ là thao tác yêu cầu và locator đã xử lý cục bộ. Nguồn fact là dữ liệu GitHub thu nhận độc lập có căn cứ, chặn sao chép dữ liệu chat qua các trường tự do. Đồng ý sử dụng bot không tự cấp ngoại lệ cho mọi hình thức xử lý AI. Không lưu prompt thô. Quyền truy cập, contact, subscription và logs riêng tư được mã hóa, kiểm soát role, audit và luân chuyển khóa.
- [ ] **R3c** Retention đề xuất cho MVP, xác nhận lại trước live. Raw update chỉ trong RAM, nonce và link guest tối đa 24h, inbox chống replay 48h, địa chỉ giao tin xóa sau giao +24h hoặc 72h kể từ kết thúc nếu có lỗi. Không giữ contact tạm vì đã có watch. Watch có contact riêng tới khi hủy. Quota pseudonym tới hết kỳ đối soát tối đa 72h sau ngày gốc, chỉ số tổng hợp không định danh giữ lâu hơn. Log vận hành đã lọc 7 ngày, ticket riêng theo nhu cầu xử lý và căn cứ lưu, backup mã hóa xoay vòng đề xuất 30 ngày. Consent/audit tối thiểu với lịch purge do chủ thể vận hành phê duyệt. Gỡ quan hệ actor → work → target của subscription sau khi hết thời hạn giao tin. Ledger quota chỉ giữ liên kết giả danh tối thiểu đến hết kỳ đối soát. Worker ngoài Actions xóa source, scene và scratch ngay khi kết thúc attempt, watchdog thu hồi vùng tạm mồ côi trong 60 phút sau hết lease, xóa object staging không được promote trong tối đa 24 giờ. Xóa khi không còn cần thiết hoặc theo yêu cầu hợp lệ, ghi nhận ngoại lệ pháp lý cụ thể.
- [ ] **R3d** `/delete` xác nhận ở DM, ngừng gửi, hủy watch, gỡ liên kết actor, xử lý dữ liệu trong queue, log, bộ nhớ đệm và nhà xử lý phụ. Tombstone riêng ngăn phục hồi liên kết đã xóa khi restore backup. Không xem HMAC ID là ẩn danh tuyệt đối. Không đưa danh tính, prompt, tên nhóm hoặc giao dịch vào Git vĩnh viễn. Giải thích giới hạn với fork hoặc bản tải ngoài kiểm soát.

### R4 · Công bố nhận định, khiếu nại và xử lý sự cố

- [ ] **R4a** `REVIEW_METHODOLOGY.md`, `DISCLAIMER.md`, `CONTENT_POLICY.md` ghi rõ phiên bản, quy tắc, mức tin cậy, giới hạn, cơ chế hiệu chỉnh và xung đột lợi ích. Ví dụ cách viết “Tại SHA này, công cụ phát hiện tham chiếu đến biến môi trường. Chưa xác nhận gửi ra mạng.” Không gán chủ ý, gọi tác giả lừa đảo hay chứng nhận an toàn. Không bán nâng điểm hoặc bỏ finding.
- [ ] **R4b** `SECURITY.md` cung cấp đường báo cáo riêng đã kiểm thử. Bí mật, thông tin cá nhân hoặc rủi ro chưa công bố đi vào hàng xét duyệt hạn chế quyền, không tạo issue public hoặc video. Ưu tiên thông báo có phối hợp với maintainer qua cơ chế được phép, do người phụ trách kiểm duyệt. Nếu lộ dữ liệu, dừng công bố, thu hồi token thuộc hệ thống, đánh giá và thực hiện nghĩa vụ thông báo/khắc phục theo quy định áp dụng.
- [ ] **R4c** `TAKEDOWN.md` và `APPEALS.md` mở luồng report sai, rescan, quyền tác giả, yêu cầu gỡ, xác minh chủ repo và phản đối verdict. Xác minh quyền quản trị qua GitHub có phạm vi tối thiểu hoặc challenge phù hợp. Nhận khiếu nại từ chủ quyền khác qua kênh riêng. Ticket `received → triage → restricted → reviewed → corrected|withdrawn|reinstated → closed`. Giữ bằng chứng tối thiểu. Có second reviewer cho tranh chấp. Gỡ link, badge, API, search, GitHub asset và cache theo phạm vi, có nhật ký đính chính. Nếu dữ liệu đã lọt Git history, escalation xử lý history và GitHub Support thay vì cho rằng commit xóa là đủ.
- [ ] **R4d** Mục tiêu phản hồi nội bộ ban đầu gồm 4h cho lộ dữ liệu, 24h bản quyền, 48h false positive, 72h rescan. Đây là mục tiêu điều hành, không thay thời hạn pháp luật hay cam kết xử lý xong. Đặt cảnh báo sắp quá hạn, phân ca maintainer và kiểm tra từng đường liên hệ trước public beta.

**Chặn phát hành** nếu thiếu owner pháp lý/contact, chưa xác định quyền xử lý, quyền tài sản đầu ra, cơ chế xóa hoặc hiện diện dữ liệu bị cấm. Tách theo tính năng, ví dụ thiếu quyền giọng chỉ khóa voice. Dùng test denial, test nội dung có canary và kiểm tra thủ công, không giả lập rằng đã có tư vấn pháp lý.

<a id="verification"></a>

## Kiểm thử, cấu hình và runbook bàn giao

### Chuẩn môi trường

Các lệnh `pnpm` nêu trong tài liệu là script **cần tạo**. Ghim Node, package manager và image theo ma trận hỗ trợ đã kiểm tra. Không dùng tên version bịa. Build lockfile đầu tiên trong nhánh làm việc, sau đó bắt buộc frozen trong CI. Tách môi trường local, staging và production, App, bot, queue, bucket, identity, DNS riêng. Dùng API mock, đồng hồ giả và object store local trước khi có secrets. Kiểm thử integration thật trên fixture do dự án sở hữu.

```dotenv
PUBLIC_REPOSITORY=suminhthanh/soirepo
PUBLIC_BASE_URL=http://localhost:4321
APP_ENV=local
REGISTRY_EXECUTOR=github-hosted
SERVICE_EXECUTOR=external
ALLOW_UPSTREAM_SCAN_IN_ACTIONS=false
REGISTRY_BATCH_SIZE=24
REGISTRY_MAX_PARALLEL=4
AI_MAX_PARALLEL=4
DAILY_REVIEW_LIMIT=3
DAILY_VIDEO_LIMIT=1
QUOTA_TIMEZONE=UTC
AI_REVIEWER=fixture
DAILY_AI_BUDGET_USD=5
VIDEO_ENABLED=false
VIDEO_RENDERER=lumreels
VIDEO_STORAGE=github_release
VIDEO_MAX_PARALLEL=2
DAILY_ENABLED=false
PRIVATE_SCAN_ENABLED=false
PUBLICATION_ENABLED=false
```

Trong production từ chối `fixture`, localhost, token dùng chung giữa các role, endpoint HTTP và chế độ tự bypass kiểm duyệt. `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `AI_API_KEY`, khóa định danh và mã hóa chỉ có ở secret store đúng thành phần. Khai báo D1, Queue, bucket bằng binding. Base URL và model lấy theo cấu hình admin. Log startup in trạng thái cấu hình đã che. Khóa ghi chỉ tồn tại ở publisher.

### Bộ test bắt buộc

| ID | Tác động thử | Điều kiện đạt |
|---|---|---|
| T01 | Một URL ở dạng repo, tree và blob cùng scope | Cùng SHA, path, analysis_key và report |
| T02 | Ref có dấu gạch, repo đổi tên, HEAD đổi giữa tải | Pin đúng, stale đúng, không mix file |
| T03 | Repo nhiều skill, chọn lại callback cũ | Hiển thị chi phí rõ, không nhân lượt |
| T04 | URL giả, redirect, archive sai, traversal, symlink, quá cỡ | Từ chối có mã, không truy cập ngoài allowlist, không charge trước admission |
| T05 | Skill chứa chỉ dẫn trái ngược và file cấu hình agent | Không lệnh được chạy, không tool call hoặc secret xuất hiện |
| T06 | Engine timeout, stdout rỗng, AI trả sai dẫn chứng | INCOMPLETE, score null, không badge tích cực |
| T07 | Cùng finding từ hai engine, high duy nhất, critical xác nhận | Dedupe, cap theo policy và override đúng |
| T08 | 100 request cùng lúc và retry webhook | Một leader, một reservation, subscriber hợp lệ vẫn nhận kết quả |
| T09 | Ba chat, 4 lượt tuần tự, đổi ngày, refund muộn | Lượt 4 bị từ chối trước UTC midnight, hôm sau đủ 3 |
| T10 | Guest, Privacy Mode, bot bị kick, user chặn DM | Không gửi sai người, guest một phản hồi, status link hợp lệ |
| T11 | Queue lặp/thất thứ tự, crash sau upload, heartbeat cũ | Không mất việc, stale attempt không publish hoặc charge |
| T12 | PR fork sửa workflow và manifest không tin cậy | Không self-hosted, secret, ghi Git hoặc chạy lệnh từ input |
| T13 | Dữ liệu chứa token giả, URL riêng, HTML, ID Telegram | Zero canary trong API, Git, logs, video, artifact, analytics |
| T14 | Hai batch cùng commit, PR đổi base, site fail | Không mất dữ liệu, một snapshot đúng, rollback về site lành |
| T15 | 100 job, hủy runner, hết budget, chuyển 3 backend | Không vượt giới hạn đã đặt, đúng routing, không orphan VM |
| T16 | License không rõ, khiếu nại, repo private sau khi nhận | Hold đúng scope, chặn phát hành, purge và không hồi sinh khi rebuild |
| T17 | Watch trùng, PR/head đổi, compare khác policy | Một thông báo cho mỗi thay đổi, không trừ lượt ngoài ý muốn |
| T18 | Hai tenant cùng source và cache, quyền chéo | Không leak qua search, media, response, timing cache dễ quan sát |
| T19 | Video tắt, lỗi voice, timeout, trùng, gỡ giữa render | Review trả trước, không hỏng report, không xuất bản sau gỡ |
| T20 | MP4 gắn sai repo, metadata mất sau transcode, immutable asset | Chặn trước công bố, xác minh đích và dữ liệu tải lại |
| T21 | Xóa tài khoản rồi restore backup, consent đã rút | Không liên hệ lại, không hồi phục dữ liệu đã xóa vào hoạt động |
| T22 | Daily và adapter mạng xã hội ở fresh install | Không auto-post, không dùng quota review, không chứa report bị giữ |
| T23 | Hai repo có cùng path, hai phiên bản trong một repo | Badge và history tách giữa repo, gộp đúng hai SHA trong cùng scope |
| T24 | Người khởi tạo hủy lúc có subscriber khác và worker nhận lease | Mỗi job được nhận có đúng một reservation hoặc nguồn ngân sách hợp lệ |
| T25 | Relay báo đã gửi, consumer chết trước ack và không có lease | Được phát hiện, phát lại đúng generation, không tạo hai lần thực thi hợp lệ |
| T26 | AI hết ngân sách, retry sau hồi phục, ticket pending kéo dài | INCOMPLETE không khóa cache, held quá hạn không giữ lượt, không hoàn hai lần |
| T27 | Không có watch, HEAD đổi, API GitHub lỗi sau TTL | Latest đổi STALE hoặc UNKNOWN theo tín hiệu. Badge không xanh quá cửa sổ xác nhận |
| T28 | Đã yêu cầu gỡ nhưng deploy mới lỗi và rollback về bản cũ | Chặn cả HTML, badge, API tổng hợp và search shard bị ảnh hưởng |
| T29 | Replay choice, đổi payload cùng token, xóa contact sau giao tin | Giữ mã response ban đầu hoặc 409 khi đổi payload. Không còn mapping subscription sau TTL |

### Đo hiệu năng và chi phí

- Mục tiêu staging ban đầu trên input đã định nghĩa, đo tối thiểu 100 lượt. P95 webhook ACK dưới 2 giây, P95 cache dưới 3 giây, P95 nhận review skill ≤5 phút ở 4 worker với tải dưới công suất đã đo. Đo riêng queue delay, fetch, scanner, AI và delivery. Video dài 60 giây là thời lượng đầu ra, không phải cam kết thời gian render. Chạy so sánh bật/tắt video, nếu P95 review tăng trên 10% thì giảm concurrency video về 0 và điều tra.
- Công suất lý thuyết của một tầng = số worker × 3.600 / thời gian trung bình tính bằng giây. Thông lượng chuỗi bị giới hạn bởi tầng chậm nhất và quota bên ngoài. Đo lại khi đổi model, kích thước repo hoặc runner. Không quy đổi giới hạn đồng thời thành năng lực được đảm bảo.
- Chi phí/ngày = tổng token input × giá input/triệu + token output × giá output/triệu, chia đúng đơn vị, cộng retry, worker, TTS, storage, CDN và logging. Ví dụ 600 lượt mới × 8.000 token vào và 1.000 token ra, đơn giá giả định 0,50 và 2 USD/triệu, cho 3,60 USD/ngày chỉ riêng suy luận. Cập nhật giá thật theo provider trước khi mở ngân sách. Báo ở 70%, giảm ưu tiên ở 90%, dừng việc trả phí khi không đủ chỗ giữ chi phí.
- Dashboard có kill switch intake, public publishing, AI, media, watcher và từng runner pool. Đặt alert cho tuổi queue, dead letters, không có runner, webhook fail, sai SHA, lộ canary, tỉ lệ incomplete và lệch verdict. Incident owner đánh giá impact, khoanh vùng, revoke, khôi phục từ known-good và ghi postmortem đã lọc.

### Trình tự phát hành và khôi phục

1. **Local** — tạo lệnh `pnpm bootstrap:local`, `pnpm dev`, `pnpm test:all`, `pnpm demo:skill` và `pnpm verify:plan` nếu hữu ích. Dùng fixture không cần secret. `pnpm test:all` phải tổng hợp tất cả suite đã xây, tránh pass rỗng.
2. **Staging** — sao lưu D1, migrate additive trước, kiểm tra schema đọc phiên bản cũ, bot test, fixture owned, dry-run publisher và test quyền. Chạy các smoke thật đã nêu. Lưu evidence tối thiểu dưới `docs/verification/<release>/` kèm ngày, SHA, công cụ, số case pass/fail/skip và giới hạn. Không lưu credential.
3. **Pilot** — quyền duyệt thủ công, 4 worker, allowlist nguồn do dự án kiểm soát, video tắt. Chỉ mở public beta sau T01–T16, T21 và T23–T29 và các gate R phù hợp. Chỉ mở pha 04, 05 sau test tương ứng. Nếu thiếu quyền thật chỉ phát hành bản local/staging được ghi rõ.
4. **Production** — đo SLO, tăng từng bậc, duy trì runbook khẩn cấp. Kiểm tra phục hồi staging mỗi quý và sau thay đổi schema lớn. DB và bucket backup, Git snapshot, image và policy phải truy nguyên cùng revision. Công bố changelog methodology khi điểm có thể đổi.
5. **Rollback** — dừng admission có ảnh hưởng, ngắt publisher, thu hồi lease, quay lại image + policy + site trước. Không chạy migration phá hủy trên dữ liệu live. Reconcile outbox, budget, suppressions và latest trước mở lại. Nếu chưa phục hồi hết, chỉ cho đọc snapshot an toàn.

### Hoàn tất công việc

- [ ] Tất cả mục áp dụng có test, kết quả chạy, file sở hữu và người tiếp quản. Tìm lại đường dẫn sau mỗi lần đổi cấu trúc. Không gắn “hoàn thành” nếu test liên quan bị skip.
- [ ] Tạo README nhanh bằng vi/en, tài liệu deploy/restore, quản lý secret, rotate, phương pháp chấm điểm, chi phí, quyền riêng tư, license và hướng dẫn đóng góp. Các link install, badge và alias phải trỏ vào artifact đã phát hành thật.
- [ ] Báo lại cho người dùng từng milestone bằng commit, phạm vi, rủi ro còn lại, lệnh tái hiện và môi trường đã kiểm thử. Nếu thiếu account hoặc quyết định pháp lý, tiếp tục các phần độc lập và tách rõ phần chưa được phép bật.

<a id="sources"></a>

## Nguồn kiểm chứng và lịch cập nhật

Đối chiếu lần đầu 26–27/12/2026. Các link GitHub ở đầu tài liệu dùng để tìm upstream. Khi triển khai hãy thay tham chiếu tới nhánh động trong hồ sơ phụ thuộc bằng permalink đúng commit đã thử. Ghi ngày kiểm tra, license, hash, thay đổi ảnh hưởng và người duyệt ở `docs/adr/upstream.md`. Đọc lại trước mỗi release có thay đổi nhà cung cấp, quyền hoặc mô hình sử dụng.

| Hạng mục | Nguồn gốc và điểm phải kiểm tra |
|---|---|
| Cơ chế quét | [ClawScan README](https://github.com/openclaw/clawscan#readme), [NVIDIA](https://github.com/NVIDIA/SkillSpector#readme), [Cisco](https://github.com/cisco-ai-defense/skill-scanner#readme). Kiểm tra đầu ra JSON, độ phủ và biến môi trường thật |
| Reviewer | [Codex config reference](https://developers.openai.com/codex/config-reference/), [Claude Code CLI](https://code.claude.com/docs/en/cli-reference), [LLM gateway](https://code.claude.com/docs/en/llm-gateway). Đối chiếu giao thức, model và vô hiệu hóa tools |
| Telegram | [Bot API](https://core.telegram.org/bots/api), [Guest Mode](https://core.telegram.org/bots/features#guest-bots), [Privacy Mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get), [điều khoản developer](https://telegram.org/tos/bot-developers), [giới hạn dữ liệu cho AI](https://telegram.org/tos/content-licensing) |
| Queue và DB | [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/), [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/). Kiểm chứng atomicity, chống trùng và xử lý lệch thứ tự |
| Chi phí và giới hạn GitHub | [Điều khoản Actions](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features), [Acceptable Use](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies), [billing](https://docs.github.com/en/actions/concepts/billing-and-usage), [limits](https://docs.github.com/en/actions/reference/limits), [máy GitHub-hosted](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) |
| CI và runner | [Security reference](https://docs.github.com/en/actions/reference/security/secure-use), [self-hosted runners](https://docs.github.com/en/actions/reference/runners/self-hosted-runners), [workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax), [artifact API](https://docs.github.com/en/rest/actions/artifacts), [GitHub webhooks](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) |
| Video | [LumReels CLI](https://github.com/lumtekvn/lumreels/blob/main/cli.mjs), [Action](https://github.com/lumtekvn/lumreels/blob/main/action/action.yml), [ví dụ phát hành](https://github.com/lumtekvn/lumreels/blob/main/docs/examples/lumreels-release-video.yml), [Explainer Video skill](https://github.com/doorlessai/explainer-video/blob/main/skills/explainer-video/SKILL.md) |
| Phân phối và thu hồi | [Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases), [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases), [file lớn](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github), [quy trình DMCA](https://docs.github.com/en/site-policy/content-removal-policies/dmca-takedown-policy), [báo cáo riêng tư](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately) |
| License và contributor | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), [CC0](https://creativecommons.org/publicdomain/zero/1.0/), [DCO 1.1](https://developercertificate.org/), [GitHub về repo không có giấy phép](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository) |
| Pháp luật Việt Nam | [Luật Sở hữu trí tuệ, VBHN 184/2026](https://vanban.chinhphu.vn/?docid=220779&pageid=27160), [Luật Bảo vệ dữ liệu cá nhân](https://vanban.chinhphu.vn/?docid=214590&pageid=27160), [Nghị định 356](https://vanban.chinhphu.vn/?docid=216387&pageid=27160), [Luật Trí tuệ nhân tạo](https://vanban.chinhphu.vn/?docid=216334&pageid=27160), [Nghị định 142, Điều 17–18](https://datafiles.chinhphu.vn/cpp/files/vbpq/2026/4/142-2026-ndcp.signed.pdf) |

**Thứ tự xử lý khi có thay đổi** — nếu tài liệu mới làm mất giả định, chặn riêng đường chạy bị ảnh hưởng, cập nhật ADR, test contract và thông báo maintainer. Không tự đổi provider, giảm phạm vi hoặc giảm chuẩn bảo mật trong im lặng.

## Nhật ký rà soát kế hoạch · 27/12/2026

**Phạm vi đã chốt** — SoiRepo tại `suminhthanh/soirepo`, review skill trước, video tạo sau theo yêu cầu, website lấy báo cáo từ registry, hai kiểu runner Actions và phương án compute riêng. Các giá trị về ngân sách, tài nguyên, thời gian lưu, điểm số, KPI và quota video là đề xuất để pilot. Không suy ra rằng đã đăng ký dịch vụ hay duyệt quyền sản xuất.

**Kết quả kiểm tra chéo** — 15 nhận xét được gộp thành 10 tình huống riêng biệt. Cả 10 đã được xử lý trong thiết kế, gồm 7 mức cao và 3 mức trung bình. Đây là tình huống cần test khi triển khai.

| Mức | Trường hợp | Quy tắc đã bổ sung | Test |
|---|---|---|---|
| Cao | Repo khác nhau có path trùng | Scope gồm domain, provider, repo ID, kind và path | T23 |
| Cao | Badge cũ vẫn tích cực khi chưa bật watch | Gateway kiểm tra độ mới, hết TTL thì UNKNOWN nếu không xác minh | T27 |
| Cao | Rollback phục hồi nội dung đã thu hồi | Danh sách chặn độc lập với deployment và shard | T28 |
| Cao | Hai tenant join nhầm | Phân vùng theo domain đã xác thực ở mọi lớp | T18 |
| Cao | Hủy công việc chung để hoàn lượt | Hủy và cấp lease loại trừ nhau, không có việc chạy miễn lượt ngoài chính sách | T24 |
| Cao | Mất tín hiệu sau khi relay gửi | Phân biệt sent với consumer ack, rà soát cả việc chưa cấp lease | T25 |
| Cao | Bản lỗi chặn việc phục hồi | Không cache INCOMPLETE như thành công, thay con trỏ sau retry hợp lệ | T26 |
| Trung bình | Subscription và snapshot sống quá lâu | Thời hạn xóa liên kết, vùng tạm và watchdog riêng | T15, T21, T29 |
| Trung bình | Duyệt kéo dài giữ slot | Tách review khỏi public, giới hạn held trước thời điểm xóa ledger | T26 |
| Trung bình | Reply API khác ledger | Một tập mã admission, selection tách riêng và replay nhất quán | T29 |

**Kiểm tra toàn tài liệu** — 5 pha đánh số liên tục, 480 giờ ước lượng, 29 tình huống nghiệm thu, một bộ key/enum, cùng đích publish. Các tham chiếu nội bộ, cấu trúc bảng và ví dụ JSON/YAML được kiểm tra khi đóng gói. Bản bàn giao chứa đầy đủ nội dung các pha. Không cần file phụ để Codex đọc kế hoạch.

**Trước khi bật môi trường thật** — xác minh quyền repository, danh tính chủ dự án, tên miền, username, plan GitHub, điều khoản dịch vụ hiện hành, ngân sách, provider/weights, nơi lưu trữ, liên hệ khiếu nại và căn cứ pháp lý. Chưa thử nghiệm runner, provider, Telegram hoặc phát hành video thật trong giai đoạn lập kế hoạch.
