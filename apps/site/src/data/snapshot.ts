import fs from "node:fs";
import path from "node:path";
import { canonicalSerialize, sha256Hex, type PublicReportV1 } from "@soirepo/contracts";
import type { PublicQueueEntry, RegistryIndex, RegistryLatestPointer } from "@soirepo/registry";

export interface SiteSnapshotData {
  registryDir: string;
  index: RegistryIndex;
  queue: PublicQueueEntry[];
  reports: Map<string, PublicReportV1>;
  distinctRepositories: number;
  byKind: Record<string, number>;
  byVerdict: Record<string, number>;
  byEngine: Record<string, { ok: number; incomplete: number }>;
}

const SAFE_SEG_RE = /^[A-Za-z0-9._-]{1,128}$/;

function safeJoinContained(rootDir: string, ...segments: string[]): string | null {
  for (const seg of segments) {
    if (!SAFE_SEG_RE.test(seg) || seg === "." || seg === "..") return null;
  }
  const root = path.resolve(rootDir);
  const full = path.resolve(root, ...segments);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) return null;
  return full;
}

export function loadSiteSnapshot(registryDir?: string): SiteSnapshotData {
  const dir = path.resolve(registryDir ?? process.env.SOIREPO_REGISTRY_DIR ?? process.cwd());
  const indexPath = path.join(dir, "registry/index.json");
  const queuePath = path.join(dir, "registry/queue.json");

  const index: RegistryIndex = fs.existsSync(indexPath)
    ? (JSON.parse(fs.readFileSync(indexPath, "utf8")) as RegistryIndex)
    : {
        schema_version: "1.0",
        generated_at: new Date().toISOString(),
        suppression_version: "sup-v1",
        total_scopes: 0,
        recommended_scopes: [],
        scopes: []
      };

  const queue: PublicQueueEntry[] = fs.existsSync(queuePath)
    ? ((JSON.parse(fs.readFileSync(queuePath, "utf8")) as { items?: PublicQueueEntry[] }).items ?? [])
    : [];

  const reports = new Map<string, PublicReportV1>();
  const repos = new Set<string>();
  const byKind: Record<string, number> = { skill: 0, repository: 0, mcp: 0, plugin: 0, package: 0, pull_request: 0 };
  const byVerdict: Record<string, number> = {};
  const byEngine: Record<string, { ok: number; incomplete: number }> = {};

  for (const ptr of index.scopes) {
    repos.add(ptr.repository_id);
    const k = ptr.kind ?? "skill";
    byKind[k] = (byKind[k] ?? 0) + 1;
    byVerdict[ptr.verdict] = (byVerdict[ptr.verdict] ?? 0) + 1;

    const categoryDir =
      ptr.kind === "repository" || ptr.kind === "pull_request"
        ? "repos"
        : ptr.kind === "mcp" || ptr.kind === "plugin"
          ? "mcp"
          : ptr.kind === "package"
            ? "packages"
            : "skills";
    const versionOrShaDir =
      ptr.kind === "package" ? ptr.path.replace(/[^A-Za-z0-9._-]/g, "_") : ptr.commit;
    const repPath = safeJoinContained(
      dir,
      "registry",
      categoryDir,
      ptr.repository_id,
      ptr.scope_id,
      "reports",
      versionOrShaDir,
      `${ptr.report_id}.json`
    );
    if (repPath && fs.existsSync(repPath) && !fs.lstatSync(repPath).isSymbolicLink()) {
      const rep = JSON.parse(fs.readFileSync(repPath, "utf8")) as PublicReportV1;
      const computedDigest = `sha256:${sha256Hex(canonicalSerialize(rep))}`;
      if (
        rep.report_id !== ptr.report_id ||
        rep.target.scope_id !== ptr.scope_id ||
        (ptr.payload_digest && computedDigest !== ptr.payload_digest)
      ) {
        continue;
      }
      reports.set(rep.report_id, rep);
      for (const eng of rep.engines) {
        const entry = byEngine[eng.id] ?? { ok: 0, incomplete: 0 };
        if (eng.status === "ok") entry.ok++;
        else entry.incomplete++;
        byEngine[eng.id] = entry;
      }
    }
  }

  return {
    registryDir: dir,
    index,
    queue,
    reports,
    distinctRepositories: repos.size,
    byKind,
    byVerdict,
    byEngine
  };
}

export const POLICY_PAGES: Array<{ slug: string; titleVi: string; titleEn: string; docFile?: string; summaryVi: string }> = [
  { slug: "skills-v1", titleVi: "Chính sách chấm điểm Skills v1", titleEn: "Skills v1 Policy", docFile: "policies/skills-v1.yaml", summaryVi: "Trọng số 9 nhóm rủi ro, ngưỡng verdict và cơ chế cap điểm." },
  { slug: "rights-v1", titleVi: "Chính sách quyền công bố (R2)", titleEn: "Publication Rights Policy", docFile: "REVIEW_METHODOLOGY.md", summaryVi: "Đánh giá độc lập theo từng mục đích, không mặc định tái phân phối mã nguồn." },
  { slug: "publication-v1", titleVi: "Quy trình xuất bản & Gỡ bỏ", titleEn: "Publication & Suppression Policy", docFile: "TAKEDOWN.md", summaryVi: "Bất biến theo commit SHA, trả 410 và chặn rollback khi có lệnh gỡ." },
  { slug: "privacy", titleVi: "Quyền riêng tư (Bản nháp)", titleEn: "Privacy Notice (Draft)", docFile: "PRIVACY.md", summaryVi: "Dữ liệu tối thiểu, không gửi tin nhắn chat cho LLM, hỗ trợ /delete." },
  { slug: "terms", titleVi: "Điều khoản sử dụng (Bản nháp)", titleEn: "Terms of Use (Draft)", docFile: "TERMS.md", summaryVi: "Phạm vi kiểm tra tĩnh, không cấp chứng nhận an toàn tuyệt đối." },
  { slug: "ai-disclosure", titleVi: "Công bố sử dụng AI", titleEn: "AI Disclosure", docFile: "AI_DISCLOSURE.md", summaryVi: "Phạm vi mô hình đọc bằng chứng đã lọc và nhãn nhận diện AI cho video." },
  { slug: "takedown", titleVi: "Yêu cầu gỡ bỏ (Takedown)", titleEn: "Takedown Process", docFile: "TAKEDOWN.md", summaryVi: "Tiếp nhận, hạn chế hiển thị, xác minh quyền và thu hồi." },
  { slug: "appeals", titleVi: "Khiếu nại & Đính chính", titleEn: "Appeals & Corrections", docFile: "APPEALS.md", summaryVi: "Phản đối verdict, rescan và cơ chế người rà soát thứ hai." },
  { slug: "content-policy", titleVi: "Chính sách nội dung", titleEn: "Content Policy", docFile: "CONTENT_POLICY.md", summaryVi: "Trung lập, gắn dẫn chứng theo SHA, không quy chụp chủ ý tác giả." },
  { slug: "disclaimer", titleVi: "Tuyên bố giới hạn", titleEn: "Disclaimer", docFile: "DISCLAIMER.md", summaryVi: "Không phát hiện tĩnh khác với không có hành vi rủi ro khi chạy thật." }
];

export function loadPolicyContent(slug: string, rootDir = process.cwd()): string {
  const entry = POLICY_PAGES.find((p) => p.slug === slug);
  if (!entry?.docFile) return "Chính sách được khóa phiên bản cùng snapshot registry.";
  const full = path.resolve(rootDir, entry.docFile);
  if (!fs.existsSync(full)) return entry.summaryVi;
  return fs.readFileSync(full, "utf8");
}

export function getScopeHistoryForSite(
  ptr: RegistryLatestPointer,
  registryDir: string,
  suppressed?: { reports?: Set<string>; scopes?: Set<string>; repos?: Set<string> }
): RegistryLatestPointer[] {
  const categoryDir =
    ptr.kind === "repository" || ptr.kind === "pull_request"
      ? "repos"
      : ptr.kind === "mcp" || ptr.kind === "plugin"
        ? "mcp"
        : ptr.kind === "package"
          ? "packages"
          : "skills";
  const histPath = safeJoinContained(registryDir, "registry", categoryDir, ptr.repository_id, ptr.scope_id, "history.json");
  if (!histPath || !fs.existsSync(histPath) || fs.lstatSync(histPath).isSymbolicLink()) return [ptr];
  const entries = JSON.parse(fs.readFileSync(histPath, "utf8")) as RegistryLatestPointer[];
  return entries.filter(
    (h) =>
      !suppressed?.reports?.has(h.report_id) &&
      !suppressed?.scopes?.has(h.scope_id) &&
      !suppressed?.repos?.has(h.repository)
  );
}
