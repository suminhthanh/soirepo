import fs from "node:fs";
import path from "node:path";
import {
  getTargetDisplayLabel,
  type Locale,
  type PublicReportV1,
  type RightsDecisionV1
} from "@soirepo/contracts";
import { canPublishReportForTarget } from "@soirepo/rights";

export type DailyCategory = "repos" | "skills" | "mcp" | "updates" | "new_notable";

export type SocialChannel =
  | "telegram"
  | "facebook_reels"
  | "tiktok"
  | "youtube_shorts"
  | "vibecode_community";

export interface DailyCandidate {
  domain_id: string;
  report: PublicReportV1;
  rights: RightsDecisionV1;
  stale: boolean;
  suppressed: boolean;
  under_appeal: boolean;
  is_update?: boolean;
  is_new_notable?: boolean;
  existing_video_url?: string | null;
}

export interface DailyItem {
  report_id: string;
  scope_id: string;
  label: string;
  verdict: PublicReportV1["verdict"];
  score: number | null;
  license_spdx: string;
  report_url: string;
  video_url: string | null;
}

export interface EditorialDraft {
  channel: SocialChannel;
  locale: Locale;
  text: string;
  ai_disclosure_included: true;
  requires_editor_confirmation: true;
  auto_posted: false;
  confirmations: {
    rights_confirmed: boolean;
    ai_label_confirmed: boolean;
    source_confirmed: boolean;
    destination_confirmed: boolean;
  };
}

export interface DailyDigest {
  utc_day: string;
  generated_at: string;
  ranking_criteria: string;
  anti_spam_dedup_applied: true;
  user_review_quota_used: 0;
  categories: Record<DailyCategory, { actual_count: number; max_items: 10; items: DailyItem[] }>;
  html: string;
  rss_xml: string;
  drafts: EditorialDraft[];
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 05.4a–05.4b & T22: SoiRepo Daily generator.
 * - DAILY_ENABLED=false by default on fresh install.
 * - Excludes private tenants, stale/suppressed/appealed/held/unapproved/fixture reports.
 * - Max 10 items per category, reports actual_count honestly, uses 0 user review quota.
 * - Strictly draft-only for social channels; never auto-posts or connects external accounts.
 */
export class SoiRepoDailyService {
  private readonly enabled: boolean;
  private readonly publicBaseUrl: string;

  constructor(options: { dailyEnabled?: boolean; publicBaseUrl?: string } = {}) {
    this.enabled = options.dailyEnabled === true;
    this.publicBaseUrl = (options.publicBaseUrl ?? "https://soirepo.dev").replace(/\/$/, "");
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  generateDaily(params: {
    utcDay: string;
    candidates: DailyCandidate[];
    now?: Date;
  }): { ok: boolean; reason?: string; digest?: DailyDigest } {
    if (!this.enabled) {
      return { ok: false, reason: "DAILY_ENABLED_IS_FALSE" };
    }

    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const seenScopes = new Set<string>();
    const eligible: DailyCandidate[] = [];

    for (const c of params.candidates) {
      if (c.domain_id !== "public") continue; // never leak private tenants
      if (c.report.fixture) continue;
      if (c.stale || c.suppressed || c.under_appeal) continue;
      if (!canPublishReportForTarget(c.rights, c.report.target, now).allowed) continue;
      if (!c.report.coverage.complete) continue;
      if (c.report.verdict === "BLOCKED" || c.report.verdict === "INCOMPLETE") continue;

      const scopeKey = c.report.target.scope_id ?? c.report.report_id;
      if (seenScopes.has(scopeKey)) continue; // anti-spam dedup: max 1 entry per scope/day
      seenScopes.add(scopeKey);
      eligible.push(c);
    }

    // Transparent deterministic ranking: higher score first, then newest created_at
    eligible.sort((a, b) => {
      const sa = a.report.score ?? -1;
      const sb = b.report.score ?? -1;
      if (sb !== sa) return sb - sa;
      return b.report.created_at.localeCompare(a.report.created_at);
    });

    const toItem = (c: DailyCandidate): DailyItem => ({
      report_id: c.report.report_id,
      scope_id: c.report.target.scope_id ?? c.report.report_id,
      label: getTargetDisplayLabel(c.report.target),
      verdict: c.report.verdict,
      score: c.report.score,
      license_spdx: c.report.license.spdx,
      report_url: `${this.publicBaseUrl}/r/${c.report.report_id}`,
      video_url: c.existing_video_url ?? null
    });

    const buckets: Record<DailyCategory, DailyItem[]> = {
      repos: [],
      skills: [],
      mcp: [],
      updates: [],
      new_notable: []
    };

    for (const c of eligible) {
      const item = toItem(c);
      if (c.report.target.type === "skill" && buckets.skills.length < 10) buckets.skills.push(item);
      if ((c.report.target.type === "repository" || c.report.target.type === "pull_request") && buckets.repos.length < 10) {
        buckets.repos.push(item);
      }
      if ((c.report.target.type === "mcp" || c.report.target.type === "plugin") && buckets.mcp.length < 10) {
        buckets.mcp.push(item);
      }
      if (c.is_update && buckets.updates.length < 10) buckets.updates.push(item);
      if (c.is_new_notable && buckets.new_notable.length < 10) buckets.new_notable.push(item);
    }

    const categories: DailyDigest["categories"] = {
      repos: { actual_count: buckets.repos.length, max_items: 10, items: buckets.repos },
      skills: { actual_count: buckets.skills.length, max_items: 10, items: buckets.skills },
      mcp: { actual_count: buckets.mcp.length, max_items: 10, items: buckets.mcp },
      updates: { actual_count: buckets.updates.length, max_items: 10, items: buckets.updates },
      new_notable: { actual_count: buckets.new_notable.length, max_items: 10, items: buckets.new_notable }
    };

    const allItems = [...buckets.skills, ...buckets.repos, ...buckets.mcp].slice(0, 10);
    const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"/><title>SoiRepo Daily · ${escapeXml(params.utcDay)}</title></head><body><h1>SoiRepo Daily (${escapeXml(params.utcDay)})</h1><p>Skills: ${buckets.skills.length} · Repos: ${buckets.repos.length} · MCP: ${buckets.mcp.length}</p><ul>${allItems.map((i) => `<li><a href="${escapeXml(i.report_url)}">${escapeXml(i.label)}</a> — ${escapeXml(i.verdict)}</li>`).join("")}</ul></body></html>`;

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>SoiRepo Daily ${escapeXml(params.utcDay)}</title><link>${escapeXml(this.publicBaseUrl)}/daily/${escapeXml(params.utcDay)}</link><description>Public evidence-backed daily digest</description>${allItems.map((i) => `<item><title>${escapeXml(i.label)} (${escapeXml(i.verdict)})</title><link>${escapeXml(i.report_url)}</link><guid>${escapeXml(i.report_id)}</guid></item>`).join("")}</channel></rss>`;

    const channels: SocialChannel[] = [
      "telegram",
      "facebook_reels",
      "tiktok",
      "youtube_shorts",
      "vibecode_community"
    ];
    const drafts: EditorialDraft[] = [];
    for (const channel of channels) {
      for (const locale of ["vi", "en"] as const) {
        const prefix = locale === "vi" ? "[BẢN NHÁP · Có sử dụng AI · SoiRepo]" : "[DRAFT · AI-assisted · SoiRepo]";
        const body =
          locale === "vi"
            ? `${prefix} SoiRepo Daily ${params.utcDay}: ${buckets.skills.length} skills, ${buckets.repos.length} repos, ${buckets.mcp.length} MCP đã kiểm tra tĩnh.`
            : `${prefix} SoiRepo Daily ${params.utcDay}: ${buckets.skills.length} skills, ${buckets.repos.length} repos, ${buckets.mcp.length} MCP statically reviewed.`;
        drafts.push({
          channel,
          locale,
          text: body,
          ai_disclosure_included: true,
          requires_editor_confirmation: true,
          auto_posted: false,
          confirmations: {
            rights_confirmed: false,
            ai_label_confirmed: false,
            source_confirmed: false,
            destination_confirmed: false
          }
        });
      }
    }

    return {
      ok: true,
      digest: {
        utc_day: params.utcDay,
        generated_at: nowIso,
        ranking_criteria:
          "Public, fresh, complete, rights-approved, non-suppressed, non-appealed reports; deduplicated by scope_id; sorted by score desc then created_at desc.",
        anti_spam_dedup_applied: true,
        user_review_quota_used: 0,
        categories,
        html,
        rss_xml: rssXml,
        drafts
      }
    };
  }
}

export function canPublishDraftManually(draft: EditorialDraft): { allowed: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!draft.confirmations.rights_confirmed) missing.push("rights_confirmed");
  if (!draft.confirmations.ai_label_confirmed) missing.push("ai_label_confirmed");
  if (!draft.confirmations.source_confirmed) missing.push("source_confirmed");
  if (!draft.confirmations.destination_confirmed) missing.push("destination_confirmed");
  return { allowed: missing.length === 0, missing };
}

const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidUtcDay(utcDay: string): boolean {
  if (!UTC_DAY_RE.test(utcDay)) return false;
  const parsed = new Date(`${utcDay}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === utcDay;
}

function writeFileAtomic(dest: string, content: string): void {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, dest);
}

/**
 * 05.4a: Standalone external UTC scheduler for SoiRepo Daily (runs outside GitHub Actions).
 * - Disabled by default (DAILY_ENABLED=false).
 * - Validates strict YYYY-MM-DD UTC dates and enforces outDir path containment.
 * - Deduplicates execution persistently per UTC day across restarts and writes files atomically.
 */
export class DailyExternalScheduler {
  private readonly completedDays = new Set<string>();
  private readonly rootDir: string;

  constructor(
    private readonly service: SoiRepoDailyService,
    outDir: string
  ) {
    this.rootDir = path.resolve(outDir);
  }

  runForUtcDay(params: {
    utcDay: string;
    candidates: DailyCandidate[];
    now?: Date;
  }): { ok: boolean; skipped?: boolean; reason?: string; files?: string[] } {
    if (!this.service.isEnabled()) {
      return { ok: false, reason: "DAILY_ENABLED_IS_FALSE" };
    }
    if (!isValidUtcDay(params.utcDay)) {
      return { ok: false, reason: "INVALID_UTC_DAY_FORMAT" };
    }
    const dailyRoot = path.resolve(this.rootDir, "daily");
    const dayDir = path.resolve(dailyRoot, params.utcDay);
    if (dayDir === dailyRoot || !dayDir.startsWith(`${dailyRoot}${path.sep}`)) {
      return { ok: false, reason: "DAILY_PATH_CONTAINMENT_VIOLATION" };
    }
    const jsonPath = path.join(dayDir, "digest.json");
    if (this.completedDays.has(params.utcDay) || fs.existsSync(jsonPath)) {
      this.completedDays.add(params.utcDay);
      return { ok: true, skipped: true, reason: "ALREADY_GENERATED_FOR_UTC_DAY" };
    }
    const res = this.service.generateDaily(params);
    if (!res.ok || !res.digest) {
      return { ok: false, reason: res.reason ?? "DAILY_GENERATION_FAILED" };
    }
    fs.mkdirSync(dayDir, { recursive: true });
    const htmlPath = path.join(dayDir, "index.html");
    const rssPath = path.join(dayDir, "feed.xml");
    const draftsPath = path.join(dayDir, "drafts.json");
    writeFileAtomic(htmlPath, res.digest.html + "\n");
    writeFileAtomic(rssPath, res.digest.rss_xml + "\n");
    writeFileAtomic(draftsPath, JSON.stringify(res.digest.drafts, null, 2) + "\n");
    // Write digest.json last as durable completion marker
    writeFileAtomic(jsonPath, JSON.stringify(res.digest, null, 2) + "\n");
    this.completedDays.add(params.utcDay);
    return { ok: true, files: [htmlPath, rssPath, jsonPath, draftsPath] };
  }
}
