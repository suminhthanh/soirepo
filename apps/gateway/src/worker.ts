import crypto from "node:crypto";
import { canonicalSerialize, sha256Hex, type PublicReportV1 } from "../../../packages/contracts/src/types.js";
import { validatePublicReportForWorker } from "../../../packages/contracts/src/worker.js";
import { parseTelegramMessage } from "./telegram/index.js";
import { resolveGitHubSkillTarget, type RuntimeGitHubTarget } from "./github-runtime.js";
import { validateRuntimeConfig, type RuntimeEnvLike } from "./config-guard.js";

interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}
interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>;
}
interface WorkerEnv extends RuntimeEnvLike {
  DB: D1DatabaseLike;
  WORK_QUEUE?: { send(body: unknown): Promise<void> };
  GITHUB_API_TOKEN?: string;
  SCANNER_IMAGE_DIGEST?: string;
  CONTACT_ENCRYPTION_KEY?: string;
  WORKER_ID_ALLOWLIST?: string;
}

const MAX_BODY_BYTES = 256 * 1024;
const BADGE_HEAD_TTL_MS = 15 * 60 * 1000;
const CURRENT_SKILL_POLICY = "skills-v1";
const BADGE_COLORS: Record<string, string> = {
  LOW_RISK: "#15803d",
  CAUTION: "#ca8a04",
  REVIEW: "#ea580c",
  HIGH_RISK: "#dc2626",
  BLOCKED: "#991b1b",
  INCOMPLETE: "#6b7280",
  STALE: "#d97706",
  UNKNOWN: "#6b7280"
};

interface CachedHeadCheck {
  status: "ok" | "error" | "rate_limited";
  headCommit?: string;
  etag?: string;
  checkedAtMs: number;
}
const badgeHeadCache = new Map<string, CachedHeadCheck>();
const badgeHeadInFlight = new Map<string, Promise<CachedHeadCheck>>();

export function resetBadgeHeadCacheForTests(): void {
  badgeHeadCache.clear();
  badgeHeadInFlight.clear();
}

function renderBadgeSvg(label: string, color: string): string {
  const safeLabel = escapeHtml(label);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="24" role="img" aria-label="${safeLabel}"><rect width="360" height="24" rx="4" fill="${color}"/><text x="10" y="16" fill="#ffffff" font-family="monospace" font-size="11">${safeLabel}</text></svg>`;
}

async function checkSuppression(
  env: WorkerEnv,
  params: { reportId?: string; scopeId?: string; repository?: string; nowIso?: string }
): Promise<{ status: 200 } | { status: 410; reason_code: string } | { status: 503; error: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const clauses: string[] = [];
  const binds: unknown[] = [nowIso];
  if (params.reportId) {
    clauses.push("(target_type = 'report' AND target_value = ?)");
    binds.push(params.reportId);
  }
  if (params.scopeId) {
    clauses.push("(target_type = 'scope' AND target_value = ?)");
    binds.push(params.scopeId);
  }
  if (params.repository) {
    clauses.push("(target_type = 'repository' AND target_value = ?)");
    binds.push(params.repository);
  }
  if (clauses.length === 0) return { status: 200 };
  try {
    const row = await env.DB.prepare(
      `SELECT reason_code FROM suppressions WHERE domain_id = 'public' AND active = 1 AND (expires_at IS NULL OR expires_at > ?) AND (${clauses.join(" OR ")}) LIMIT 1`
    ).bind(...binds).first<{ reason_code: string }>();
    if (row) return { status: 410, reason_code: row.reason_code || "SUPPRESSED" };
    return { status: 200 };
  } catch {
    return { status: 503, error: "SUPPRESSION_LIST_UNAVAILABLE" };
  }
}

async function fetchGitHubHeadForBadge(env: WorkerEnv, repository: string, nowMs: number): Promise<CachedHeadCheck> {
  const cached = badgeHeadCache.get(repository);
  if (cached && nowMs - cached.checkedAtMs < BADGE_HEAD_TTL_MS && cached.status === "ok") {
    return cached;
  }
  const existingInFlight = badgeHeadInFlight.get(repository);
  if (existingInFlight) return existingInFlight;

  const task = (async (): Promise<CachedHeadCheck> => {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "SoiRepo/1.0 (+https://soirepo.zerobin.cc)",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    if (env.GITHUB_API_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_API_TOKEN}`;
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    try {
      const response = await fetch(`https://api.github.com/repos/${repository}/commits?per_page=1`, { headers });
      if (response.status === 304 && cached?.headCommit) {
        const refreshed: CachedHeadCheck = { status: "ok", headCommit: cached.headCommit, etag: cached.etag, checkedAtMs: nowMs };
        badgeHeadCache.set(repository, refreshed);
        return refreshed;
      }
      if (response.status === 403 || response.status === 429) {
        return { status: "rate_limited", checkedAtMs: nowMs };
      }
      if (!response.ok) {
        return { status: "error", checkedAtMs: nowMs };
      }
      const data = await response.json().catch(() => null) as Array<{ sha?: string }> | null;
      const headCommit = Array.isArray(data) && typeof data[0]?.sha === "string" && /^[a-f0-9]{40}$/i.test(data[0].sha) ? data[0].sha.toLowerCase() : undefined;
      if (!headCommit) return { status: "error", checkedAtMs: nowMs };
      const etag = response.headers.get("etag") ?? undefined;
      const result: CachedHeadCheck = { status: "ok", headCommit, ...(etag ? { etag } : {}), checkedAtMs: nowMs };
      badgeHeadCache.set(repository, result);
      return result;
    } catch {
      return { status: "error", checkedAtMs: nowMs };
    } finally {
      badgeHeadInFlight.delete(repository);
    }
  })();
  badgeHeadInFlight.set(repository, task);
  return task;
}

async function handleLiveBadge(env: WorkerEnv, scopeId: string, request?: Request): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(scopeId)) {
    return new Response(renderBadgeSvg("SoiSkill: UNKNOWN", BADGE_COLORS.UNKNOWN!), {
      status: 200,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-SoiRepo-Badge-Status": "UNKNOWN" }
    });
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const preSup = await checkSuppression(env, { scopeId, nowIso });
  if (preSup.status === 503) return jsonResponse(503, { error: preSup.error }, { "Cache-Control": "no-store" });
  if (preSup.status === 410) {
    return new Response(renderBadgeSvg("SoiSkill: WITHDRAWN", "#991b1b"), {
      status: 410,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store", "X-SoiRepo-Suppressed": "true", "X-Content-Type-Options": "nosniff" }
    });
  }
  const row = await env.DB.prepare(
    "SELECT report_json FROM reports WHERE domain_id = 'public' AND scope_id = ? AND visibility = 'public' AND is_complete = 1 AND is_canonical = 1 ORDER BY created_at DESC LIMIT 1"
  ).bind(scopeId).first<{ report_json: string }>();
  const parsed = row ? parseObject(row.report_json) : null;
  const check = validatePublicReportForWorker(parsed);
  if (!check.valid || !check.report || check.report.fixture) {
    return new Response(renderBadgeSvg("SoiSkill: UNKNOWN · no-report", BADGE_COLORS.UNKNOWN!), {
      status: 200,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-SoiRepo-Badge-Status": "UNKNOWN" }
    });
  }
  const report = check.report;
  const repository = "repository" in report.target ? report.target.repository : undefined;
  const postSup = await checkSuppression(env, { reportId: report.report_id, scopeId, repository, nowIso });
  if (postSup.status === 503) return jsonResponse(503, { error: postSup.error }, { "Cache-Control": "no-store" });
  if (postSup.status === 410) {
    return new Response(renderBadgeSvg("SoiSkill: WITHDRAWN", "#991b1b"), {
      status: 410,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store", "X-SoiRepo-Suppressed": "true", "X-Content-Type-Options": "nosniff" }
    });
  }
  const commit = "commit" in report.target && typeof report.target.commit === "string" ? report.target.commit : "";
  const shortSha = commit ? commit.slice(0, 7) : "unknown";
  const dateStr = report.created_at.slice(0, 10);
  const headCheck = repository ? await fetchGitHubHeadForBadge(env, repository, nowMs) : { status: "error" as const, checkedAtMs: nowMs };
  const remainingSec = Math.max(0, Math.floor((BADGE_HEAD_TTL_MS - (nowMs - headCheck.checkedAtMs)) / 1000));

  const expectedPolicy = report.target.type === "repository" ? "repository-v1" : CURRENT_SKILL_POLICY;
  let effectiveStatus: string = report.verdict;
  if (!report.coverage.complete) {
    effectiveStatus = report.verdict === "BLOCKED" ? "BLOCKED" : "INCOMPLETE";
  } else if (headCheck.status !== "ok" || remainingSec === 0) {
    effectiveStatus = "UNKNOWN";
  } else if (report.policy !== expectedPolicy || (headCheck.headCommit && commit && headCheck.headCommit !== commit.toLowerCase())) {
    effectiveStatus = "STALE";
  }

  const color = BADGE_COLORS[effectiveStatus] ?? "#6b7280";
  const verifiedAt = new Date(headCheck.checkedAtMs).toISOString();
  const label = `SoiSkill: ${effectiveStatus} · ${shortSha} · ${dateStr}`;
  const svg = renderBadgeSvg(label, color);
  const etag = `"${sha256Hex(svg).slice(0, 24)}"`;
  const cacheControl = effectiveStatus === "UNKNOWN" || remainingSec === 0
    ? "no-store"
    : `public, max-age=${Math.min(remainingSec, 900)}, must-revalidate`;

  const responseHeaders: Record<string, string> = {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": cacheControl,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    "X-SoiRepo-Badge-Status": effectiveStatus,
    "X-SoiRepo-Verified-At": verifiedAt
  };
  if (request && request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: responseHeaders });
  }
  return new Response(svg, { status: 200, headers: responseHeaders });
}

async function handleGitHubWebhook(env: WorkerEnv, request: Request): Promise<Response> {
  const body = await readBoundedText(request);
  if (!body.ok) return jsonResponse(413, { error: "PAYLOAD_TOO_LARGE" });
  const expected = `sha256=${hmacSha256Hex(env.GITHUB_WEBHOOK_SECRET!, body.text)}`;
  if (!timingSafeEqualStr(request.headers.get("x-hub-signature-256"), expected)) {
    return jsonResponse(401, { error: "INVALID_GITHUB_SIGNATURE" });
  }
  const deliveryId = request.headers.get("x-github-delivery")?.trim() ?? "";
  const eventName = request.headers.get("x-github-event")?.trim() ?? "";
  if (!deliveryId || !/^[A-Za-z0-9._-]{4,128}$/.test(deliveryId) || !eventName || !/^[a-z0-9_.-]{1,64}$/i.test(eventName)) {
    return jsonResponse(400, { error: "INVALID_GITHUB_WEBHOOK_HEADERS" });
  }
  const payload = parseObject(body.text);
  if (!payload) return jsonResponse(400, { error: "INVALID_GITHUB_WEBHOOK_JSON" });

  const now = new Date();
  const nowIso = now.toISOString();
  const payloadHash = sha256Hex(JSON.stringify(payload));
  const existing = await env.DB.prepare(
    "SELECT payload_hash, request_id FROM inbox WHERE domain_id = 'public' AND channel = 'github' AND event_id = ?"
  ).bind(deliveryId).first<{ payload_hash: string; request_id: string }>();
  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      return jsonResponse(409, { error: "IDEMPOTENCY_PAYLOAD_CONFLICT" });
    }
    return jsonResponse(200, { ok: true, deduped: true, delivery_id: deliveryId, event: eventName });
  }

  const repoObj = payload.repository && typeof payload.repository === "object" ? payload.repository as Record<string, unknown> : null;
  const repoFullName = typeof repoObj?.full_name === "string" ? repoObj.full_name : undefined;
  const action = typeof payload.action === "string" ? payload.action : undefined;
  const senderObj = payload.sender && typeof payload.sender === "object" ? payload.sender as Record<string, unknown> : null;
  const actorRef = repoFullName ?? (typeof senderObj?.login === "string" ? senderObj.login : "github");
  const requestId = `gh_${sha256Hex(deliveryId).slice(0, 20)}`;
  const auditId = `aud_gh_${sha256Hex(deliveryId).slice(0, 20)}`;
  const responseBody = { ok: true, delivery_id: deliveryId, event: eventName, ...(action ? { action } : {}) };

  const statements: D1PreparedStatementLike[] = [
    env.DB.prepare(
      "INSERT OR IGNORE INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at) VALUES ('public', 'github', ?, ?, ?, ?, 200, 'cache_hit', ?, ?)"
    ).bind(deliveryId, payloadHash, nowIso, requestId, JSON.stringify(responseBody), new Date(now.getTime() + 48 * 3600 * 1000).toISOString()),
    env.DB.prepare(
      "INSERT OR IGNORE INTO audit_events (audit_id, domain_id, actor_ref, action, decision, reason_code, recorded_at) VALUES (?, 'public', ?, ?, ?, ?, ?)"
    ).bind(auditId, actorRef, `github.webhook.${eventName}`, action ?? "received", deliveryId, nowIso)
  ];

  // If a tracked repository becomes private or is deleted, suppress it immediately in D1
  if (eventName === "repository" && repoFullName && (action === "privatized" || action === "deleted" || repoObj?.private === true)) {
    const supId = `sup_gh_${sha256Hex(`${repoFullName}:${deliveryId}`).slice(0, 16)}`;
    statements.push(
      env.DB.prepare(
        "INSERT OR IGNORE INTO suppressions (suppression_id, domain_id, target_type, target_value, reason_code, active, recorded_at, expires_at) VALUES (?, 'public', 'repository', ?, ?, 1, ?, NULL)"
      ).bind(supId, repoFullName, action === "deleted" ? "REPO_DELETED" : "REPO_PRIVATIZED", nowIso)
    );
  }

  // Record verified release workflow_run audit trail only (never advance publications.state without manifest digest reconciliation)
  if (eventName === "workflow_run" && repoFullName === (env.PUBLIC_REPOSITORY ?? "suminhthanh/soirepo")) {
    const runObj = payload.workflow_run && typeof payload.workflow_run === "object" ? payload.workflow_run as Record<string, unknown> : null;
    const conclusion = typeof runObj?.conclusion === "string" ? runObj.conclusion : undefined;
    const headBranch = typeof runObj?.head_branch === "string" ? runObj.head_branch : undefined;
    const wfPath = typeof runObj?.path === "string" ? runObj.path : undefined;
    const runId = typeof runObj?.id === "number" && Number.isSafeInteger(runObj.id) ? runObj.id : undefined;
    if (action === "completed" && headBranch === "main" && wfPath === ".github/workflows/release.yml" && runId !== undefined) {
      const wfAuditId = `aud_wf_${sha256Hex(`${deliveryId}:${runId}`).slice(0, 20)}`;
      statements.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO audit_events (audit_id, domain_id, actor_ref, action, decision, reason_code, recorded_at) VALUES (?, 'public', ?, 'github.release_workflow_completed', ?, ?, ?)"
        ).bind(wfAuditId, repoFullName, conclusion ?? "unknown", `run:${runId}`, nowIso)
      );
    }
  }

  await env.DB.batch(statements);
  return jsonResponse(200, responseBody);
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function renderPublicReportHtml(report: PublicReportV1): string {
  const targetLabel = "repository" in report.target
    ? `${report.target.repository}${report.target.path && report.target.path !== "." ? ` · ${report.target.path}` : ""}`
    : report.target.type;
  const targetRef = "commit" in report.target && typeof report.target.commit === "string"
    ? report.target.commit
    : "package_digest" in report.target && typeof report.target.package_digest === "string"
      ? report.target.package_digest
      : "unknown";
  const findingsHtml = report.findings.length === 0
    ? `<p class="muted">Không phát hiện tín hiệu tĩnh bất thường (không đồng nghĩa an toàn tuyệt đối).</p>`
    : `<ul>${report.findings.map((f) => `<li><div class="mono">[${escapeHtml(f.severity.toUpperCase())}/${escapeHtml(f.category)}] ${escapeHtml(f.rule_id)} · ${escapeHtml(f.file)}</div><div>${escapeHtml(f.evidence_summary)}</div><div class="muted">${escapeHtml(f.recommended_action)}</div></li>`).join("")}</ul>`;
  const enginesHtml = report.engines.map((e) => `<li><span class="mono">${escapeHtml(e.id)} ${escapeHtml(e.version)}</span> · status: <strong>${escapeHtml(e.status)}</strong> · checked: ${e.files_checked}/${e.files_considered} · issues: ${e.issue_count}</li>`).join("");
  const limitationsHtml = report.limitations.length === 0 && (!report.review.limitations || report.review.limitations.length === 0)
    ? `<p class="muted">Không có giới hạn bổ sung ngoài phạm vi phân tích tĩnh.</p>`
    : `<ul>${[...report.limitations, ...(report.review.limitations ?? [])].map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  const recsHtml = (report.review.recommendations ?? []).length === 0
    ? ""
    : `<section><h2>Khuyến nghị</h2><ul>${(report.review.recommendations ?? []).map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul></section>`;
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>SoiRepo · ${escapeHtml(targetLabel)} · ${escapeHtml(report.report_id)}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; max-width: 880px; margin: 2rem auto; padding: 0 1rem; color: #0f172a; background: #f8fafc; line-height: 1.55; }
  header, section { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
  h1 { font-size: 1.4rem; margin: 0 0 0.4rem; }
  h2 { font-size: 1.05rem; margin: 0 0 0.5rem; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; }
  .muted { color: #475569; font-size: 0.9rem; }
  .badge { display: inline-block; padding: 0.15rem 0.55rem; border-radius: 999px; background: #e2e8f0; font-weight: 600; font-size: 0.8rem; }
  ul { padding-left: 1.2rem; margin: 0.25rem 0; }
  li { margin-bottom: 0.45rem; }
  pre { background: #0f172a; color: #e2e8f0; padding: 0.9rem; border-radius: 8px; overflow-x: auto; font-size: 0.78rem; }
</style>
</head>
<body>
  <header>
    <h1>${escapeHtml(targetLabel)}</h1>
    <div class="mono muted">Report: ${escapeHtml(report.report_id)} · Commit: ${escapeHtml(targetRef)} · Policy: ${escapeHtml(report.policy)}</div>
    <p><span class="badge">${escapeHtml(report.verdict)}</span> · Score: <strong>${report.score === null ? "N/A" : `${report.score}/100`}</strong> · Độ phủ: ${report.coverage.checked}/${report.coverage.total}</p>
  </header>
  <section>
    <h2>Tóm tắt AI (${escapeHtml(report.review.status)}${report.review.model_revision ? ` · ${escapeHtml(report.review.model_revision)}` : ""})</h2>
    <p>${escapeHtml(report.review.summary ?? "Chưa có tóm tắt AI.")}</p>
    ${report.review.explanation ? `<p class="muted">${escapeHtml(report.review.explanation)}</p>` : ""}
  </section>
  <section>
    <h2>Phát hiện tĩnh (${report.findings.length})</h2>
    ${findingsHtml}
  </section>
  <section>
    <h2>Engines</h2>
    <ul>${enginesHtml}</ul>
  </section>
  <section>
    <h2>Giới hạn &amp; Giấy phép</h2>
    <p class="mono">SPDX: ${escapeHtml(report.license.spdx)} · Redistribution allowed: ${String(report.license.redistribution_allowed)}</p>
    ${limitationsHtml}
  </section>
  ${recsHtml}
  <section>
    <h2>Raw JSON</h2>
    <pre>${escapeHtml(JSON.stringify(report, null, 2))}</pre>
  </section>
</body>
</html>`;
}
function timingSafeEqualStr(a: string | null | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function hmacSha256Hex(secret: string, value: string): string { return crypto.createHmac("sha256", secret).update(value).digest("hex"); }
function encryptDeliveryRef(plaintext: string, keyMaterial: string): { contact_id: string; ciphertext: string } {
  const key = crypto.createHash("sha256").update(keyMaterial).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { contact_id: `cnt_${crypto.randomBytes(8).toString("hex")}`, ciphertext: `${iv.toString("hex")}.${tag.toString("hex")}.${ciphertext.toString("hex")}` };
}
function decryptDeliveryRef(ciphertext: string, keyMaterial: string): Record<string, unknown> | null {
  const [ivHex, tagHex, dataHex] = ciphertext.split(".");
  if (!ivHex || !tagHex || !dataHex || !/^[a-f0-9]+$/.test(ivHex + tagHex + dataHex)) return null;
  try {
    const key = crypto.createHash("sha256").update(keyMaterial).digest();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
    return parseObject(plaintext);
  } catch {
    return null;
  }
}
function actorKey(rawUserId: number, secret: string): string { return `v1_${hmacSha256Hex(secret, `v1:${rawUserId}`).slice(0, 32)}`; }
function parseObject(text: string): Record<string, unknown> | null {
  try { const value = JSON.parse(text) as unknown; return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
}
function boundedTtlSeconds(raw: unknown, fallback = 120, max = 300): number {
  const value = Number(raw ?? fallback);
  return Number.isFinite(value) ? Math.max(30, Math.min(max, Math.trunc(value))) : fallback;
}
async function readBoundedText(request: Request): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) return { ok: false };
  const reader = request.body?.getReader(); if (!reader) return { ok: true, text: "" };
  const chunks: Uint8Array[] = []; let total = 0;
  while (true) { const next = await reader.read(); if (next.done) break; total += next.value.byteLength; if (total > MAX_BODY_BYTES) return { ok: false }; chunks.push(next.value); }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}
async function triggerReviewWorkflow(env: WorkerEnv, workId?: string): Promise<boolean> {
  if (!env.GITHUB_API_TOKEN || !env.PUBLIC_REPOSITORY) return false;
  const repo = env.PUBLIC_REPOSITORY.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return false;
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/telegram-review.yml/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_API_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "SoiRepo/1.0 (+https://soirepo.zerobin.cc)",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      body: JSON.stringify({
        ref: "main",
        ...(workId ? { inputs: { work_id: workId } } : {})
      })
    });
    return response.status === 204 || response.ok;
  } catch {
    return false;
  }
}

async function sendTelegramReply(env: WorkerEnv, chatId: number | string, text: string, threadId?: number, replyMarkup?: Record<string, unknown>): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  const payload: Record<string, unknown> = { chat_id: chatId, text, disable_web_page_preview: true };
  if (typeof threadId === "number") payload.message_thread_id = threadId;
  if (replyMarkup) payload.reply_markup = replyMarkup;
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    return response.ok && body?.ok !== false;
  } catch {
    return false;
  }
}
async function answerTelegramCallback(env: WorkerEnv, callbackQueryId: string, text?: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId, ...(text ? { text } : {}) })
    });
  } catch {
    // ignore callback ack errors
  }
}
function makeResponse(params: { http_status: number; outcome: "cache_hit" | "joined" | "reserved" | "denied"; request_id: string; work_id?: string; report_id?: string; reason?: string }): Record<string, unknown> { return { ...params }; }
async function updateInbox(env: WorkerEnv, eventId: string, payloadHash: string, response: Record<string, unknown>, now: Date): Promise<void> {
  const outcome = ["cache_hit", "joined", "reserved", "denied"].includes(String(response.outcome)) ? String(response.outcome) : "denied";
  await env.DB.prepare("UPDATE inbox SET http_status = ?, outcome = ?, response_json = ?, expires_at = ? WHERE domain_id = 'public' AND channel = 'telegram' AND event_id = ? AND payload_hash = ?")
    .bind(Number(response.http_status ?? 500), outcome, JSON.stringify(response), new Date(now.getTime() + 48 * 3600 * 1000).toISOString(), eventId, payloadHash).run();
}
async function ensureConsent(env: WorkerEnv, actor: string, now: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO actors (domain_id, actor_key, key_version, created_at) VALUES ('public', ?, 'v1', ?)").bind(actor, now),
    env.DB.prepare("INSERT INTO consents (domain_id, actor_key, purpose, version, granted_at, revoked_at) VALUES ('public', ?, 'review', '1.0', ?, NULL) ON CONFLICT(domain_id, actor_key, purpose) DO UPDATE SET version = excluded.version, granted_at = excluded.granted_at, revoked_at = NULL").bind(actor, now)
  ]);
}
async function hasConsent(env: WorkerEnv, actor: string): Promise<boolean> {
  const tombstone = await env.DB.prepare("SELECT 1 AS present FROM deletion_tombstones WHERE domain_id = 'public' AND actor_key = ?").bind(actor).first();
  if (tombstone) return false;
  return Boolean(await env.DB.prepare("SELECT 1 AS present FROM consents WHERE domain_id = 'public' AND actor_key = ? AND purpose = 'review' AND revoked_at IS NULL").bind(actor).first());
}

async function admitResolvedTarget(env: WorkerEnv, params: { eventId: string; payloadHash: string; actor: string; target: RuntimeGitHubTarget; focus: string; deliveryRef: string; now: Date; chatId: number; messageId: number; threadId?: number }): Promise<Record<string, unknown>> {
  const nowIso = params.now.toISOString(); const day = nowIso.slice(0, 10);
  const targetKind = params.target.target_kind === "repository" ? "repository" : "skill";
  const scannerDigest = env.SCANNER_IMAGE_DIGEST ?? "unknown";
  const analysisKey = crypto.createHash("sha256").update(`analysis-v1:${canonicalSerialize({
    domain_id: "public",
    target_key: params.target.target_key,
    snapshot_hash: params.target.snapshot_hash,
    license_spdx: params.target.license_spdx,
    profile: targetKind,
    policy_id: targetKind === "repository" ? "repository-v1" : "skills-v1",
    policy_version: targetKind === "repository" ? "1.0.0" : "1.0",
    engine_versions: targetKind === "repository"
      ? { "repo-inventory": "1.0.0:static" }
      : { skillspector: `2.14.0:static-no-llm:${scannerDigest}`, cisco: `2.3.4:default-behavioral:${scannerDigest}` },
    reviewer_model_revision: env.AI_MODEL ?? "unknown",
    prompt_version: "prompt-v1",
    schema_version: "1.0"
  })}`).digest("hex");
  const dedupKey = crypto.createHash("sha256").update(`dedup-v1:${canonicalSerialize({ domain_id: "public", analysis_key: analysisKey })}`).digest("hex");
  const payloadHash = params.payloadHash;
  const requestId = `req_${crypto.randomBytes(12).toString("hex")}`; const workId = `work_${crypto.randomBytes(12).toString("hex")}`;
  const subId = `sub_${crypto.randomBytes(12).toString("hex")}`; const reservationId = `res_${crypto.randomBytes(12).toString("hex")}`; const eventKey = `evt_${crypto.randomBytes(12).toString("hex")}`;
  const existing = await env.DB.prepare("SELECT payload_hash, response_json FROM inbox WHERE domain_id = 'public' AND channel = 'telegram' AND event_id = ?").bind(params.eventId).first<{ payload_hash: string; response_json: string }>();
  if (existing) { if (existing.payload_hash !== payloadHash) return makeResponse({ http_status: 409, outcome: "denied", request_id: requestId, reason: "IDEMPOTENCY_PAYLOAD_CONFLICT" }); try { return { ...(JSON.parse(existing.response_json) as Record<string, unknown>), replayed: true }; } catch { return makeResponse({ http_status: 409, outcome: "denied", request_id: requestId, reason: "IDEMPOTENCY_RECORD_CORRUPT" }); } }
  const cached = await env.DB.prepare("SELECT report_id FROM reports WHERE domain_id = 'public' AND analysis_key = ? AND is_canonical = 1 AND is_complete = 1 AND visibility = 'public' LIMIT 1").bind(analysisKey).first<{ report_id: string }>();
  if (cached) {
    const response = makeResponse({ http_status: 200, outcome: "cache_hit", request_id: requestId, report_id: cached.report_id });
    await env.DB.prepare("INSERT OR IGNORE INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at) VALUES ('public', 'telegram', ?, ?, ?, ?, 200, 'cache_hit', ?, ?)").bind(params.eventId, payloadHash, nowIso, requestId, JSON.stringify(response), new Date(params.now.getTime() + 48 * 3600 * 1000).toISOString()).run();
    return response;
  }
  const active = await env.DB.prepare("SELECT work_id FROM works WHERE domain_id = 'public' AND dedup_key = ? AND state IN ('queued', 'running', 'retry_wait', 'validating') LIMIT 1").bind(dedupKey).first<{ work_id: string }>();
  if (active) {
    const response = makeResponse({ http_status: 200, outcome: "joined", request_id: requestId, work_id: active.work_id });
    const contact = env.CONTACT_ENCRYPTION_KEY
      ? encryptDeliveryRef(JSON.stringify({ chat_id: params.chatId, message_id: params.messageId, ...(params.threadId === undefined ? {} : { message_thread_id: params.threadId }) }), env.CONTACT_ENCRYPTION_KEY)
      : null;
    await env.DB.batch([
      ...(contact ? [env.DB.prepare("INSERT OR IGNORE INTO contacts (contact_id, domain_id, actor_key, channel, ciphertext, key_version, created_at, expires_at, purged_at) VALUES (?, 'public', ?, 'telegram', ?, 'k1', ?, ?, NULL)").bind(contact.contact_id, params.actor, contact.ciphertext, nowIso, new Date(params.now.getTime() + 24 * 3600 * 1000).toISOString())] : []),
      env.DB.prepare("INSERT OR IGNORE INTO subscriptions (subscription_id, domain_id, work_id, actor_key, is_initiator, delivery_ref, focus, request_id, state, created_at) VALUES (?, 'public', ?, ?, 0, ?, ?, ?, 'active', ?)").bind(subId, active.work_id, params.actor, contact?.contact_id ?? null, params.focus, requestId, nowIso),
      env.DB.prepare("INSERT OR IGNORE INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at) VALUES ('public', 'telegram', ?, ?, ?, ?, 200, 'joined', ?, ?)").bind(params.eventId, payloadHash, nowIso, requestId, JSON.stringify(response), new Date(params.now.getTime() + 48 * 3600 * 1000).toISOString())
    ]); return response;
  }
  const quota = await env.DB.prepare("SELECT COUNT(*) AS count FROM quota_events WHERE domain_id = 'public' AND actor_key = ? AND utc_day = ? AND bucket = 'review' AND status IN ('reserved', 'consumed')").bind(params.actor, day).first<{ count: number }>();
  const activeActor = await env.DB.prepare("SELECT COUNT(*) AS count FROM works WHERE domain_id = 'public' AND initiator_actor_key = ? AND state IN ('queued', 'running', 'retry_wait', 'validating')").bind(params.actor).first<{ count: number }>();
  const limit = Number(env.DAILY_REVIEW_LIMIT ?? 3);
  if (Number(quota?.count ?? 0) >= limit || Number(activeActor?.count ?? 0) >= 1) {
    const response = makeResponse({ http_status: 429, outcome: "denied", request_id: requestId, reason: Number(activeActor?.count ?? 0) >= 1 ? "ACTIVE_REVIEW_LIMIT" : "DAILY_REVIEW_QUOTA_EXCEEDED" });
    await env.DB.prepare("INSERT OR IGNORE INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at) VALUES ('public', 'telegram', ?, ?, ?, ?, 429, 'denied', ?, ?)").bind(params.eventId, payloadHash, nowIso, requestId, JSON.stringify(response), new Date(params.now.getTime() + 48 * 3600 * 1000).toISOString()).run(); return response;
  }
  const contact = env.CONTACT_ENCRYPTION_KEY
    ? encryptDeliveryRef(JSON.stringify({ chat_id: params.chatId, message_id: params.messageId, ...(params.threadId === undefined ? {} : { message_thread_id: params.threadId }) }), env.CONTACT_ENCRYPTION_KEY)
    : null;
  const contactRef = contact?.contact_id ?? null;
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO targets (domain_id, target_key, scope_id, repository_id, repository, kind, scope_path, commit_sha, base_commit, package_digest, license_state, created_at) VALUES ('public', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)").bind(params.target.target_key, params.target.scope_id, params.target.repository_id, params.target.repository, targetKind, params.target.scope_path, params.target.commit_sha, params.target.license_spdx, nowIso),
    env.DB.prepare("INSERT OR IGNORE INTO snapshots (domain_id, snapshot_hash, target_key, file_count, total_bytes, created_at) VALUES ('public', ?, ?, ?, ?, ?)").bind(params.target.snapshot_hash, params.target.target_key, params.target.file_count, params.target.total_bytes, nowIso),
    ...(contact ? [env.DB.prepare("INSERT OR IGNORE INTO contacts (contact_id, domain_id, actor_key, channel, ciphertext, key_version, created_at, expires_at, purged_at) VALUES (?, 'public', ?, 'telegram', ?, 'k1', ?, ?, NULL)").bind(contact.contact_id, params.actor, contact.ciphertext, nowIso, new Date(params.now.getTime() + 24 * 3600 * 1000).toISOString())] : []),
    env.DB.prepare("INSERT OR IGNORE INTO works (work_id, domain_id, dedup_key, analysis_key, target_key, kind, state, priority, initiator_actor_key, due_at, attempt, max_attempts, generation, created_at, updated_at) SELECT ?, 'public', ?, ?, ?, 'skill_scan', 'queued', 1, ?, ?, 0, 3, 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM works WHERE domain_id = 'public' AND dedup_key = ? AND state IN ('queued', 'running', 'retry_wait', 'validating')) AND NOT EXISTS (SELECT 1 FROM works WHERE domain_id = 'public' AND initiator_actor_key = ? AND state IN ('queued', 'running', 'retry_wait', 'validating')) AND (SELECT COUNT(*) FROM quota_events WHERE domain_id = 'public' AND actor_key = ? AND utc_day = ? AND bucket = 'review' AND status IN ('reserved', 'consumed')) < ?").bind(workId, dedupKey, analysisKey, params.target.target_key, params.actor, nowIso, nowIso, nowIso, dedupKey, params.actor, params.actor, day, limit),
    env.DB.prepare("INSERT OR IGNORE INTO quota_events (reservation_id, domain_id, actor_key, utc_day, bucket, work_id, status, created_at, updated_at) SELECT ?, 'public', ?, ?, 'review', ?, 'reserved', ?, ? WHERE EXISTS (SELECT 1 FROM works WHERE domain_id = 'public' AND work_id = ?)").bind(reservationId, params.actor, day, workId, nowIso, nowIso, workId),
    env.DB.prepare("INSERT OR IGNORE INTO subscriptions (subscription_id, domain_id, work_id, actor_key, is_initiator, delivery_ref, focus, request_id, state, created_at) SELECT ?, 'public', ?, ?, 1, ?, ?, ?, 'active', ? WHERE EXISTS (SELECT 1 FROM works WHERE domain_id = 'public' AND work_id = ?)").bind(subId, workId, params.actor, contactRef, params.focus, requestId, nowIso, workId),
    env.DB.prepare("INSERT OR IGNORE INTO outbox (event_key, domain_id, work_id, event_type, generation, due_at, attempts, created_at) SELECT ?, 'public', ?, 'work.queued', 1, ?, 0, ? WHERE EXISTS (SELECT 1 FROM works WHERE domain_id = 'public' AND work_id = ?)").bind(eventKey, workId, nowIso, nowIso, workId),
    env.DB.prepare("INSERT OR IGNORE INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at) VALUES ('public', 'telegram', ?, ?, ?, ?, 202, 'reserved', ?, ?)").bind(params.eventId, payloadHash, nowIso, requestId, JSON.stringify({ http_status: 202, outcome: "reserved", request_id: requestId, work_id: workId }), new Date(params.now.getTime() + 48 * 3600 * 1000).toISOString())
  ]);
  const created = await env.DB.prepare("SELECT work_id FROM works WHERE domain_id = 'public' AND work_id = ? AND state IN ('queued', 'running', 'retry_wait', 'validating')").bind(workId).first<{ work_id: string }>();
  if (!created) { const response = makeResponse({ http_status: 429, outcome: "denied", request_id: requestId, reason: "ADMISSION_RACE_OR_QUOTA" }); await updateInbox(env, params.eventId, payloadHash, response, params.now); return response; }
  const response = makeResponse({ http_status: 202, outcome: "reserved", request_id: requestId, work_id: workId }); await updateInbox(env, params.eventId, payloadHash, response, params.now); await env.WORK_QUEUE?.send({ event_key: eventKey, event_type: "work.queued", domain_id: "public", work_id: workId, generation: 1, kind: "skill_scan" }).catch(() => undefined); await triggerReviewWorkflow(env, workId); return response;
}

async function handleTelegram(env: WorkerEnv, update: Record<string, unknown>, now: Date): Promise<Record<string, unknown>> {
  const cb = update.callback_query as Record<string, unknown> | undefined;
  if (cb && typeof cb === "object") {
    const cbId = typeof cb.id === "string" ? cb.id : "";
    const cbFrom = cb.from as Record<string, unknown> | undefined;
    const cbMsg = cb.message as Record<string, unknown> | undefined;
    const cbChat = cbMsg?.chat as Record<string, unknown> | undefined;
    const cbData = typeof cb.data === "string" ? cb.data : "";
    if (!cbFrom || typeof cbFrom.id !== "number" || cbFrom.is_bot === true || !cbChat || typeof cbChat.id !== "number") {
      if (cbId) await answerTelegramCallback(env, cbId);
      return { ok: true, ignored: "invalid_callback" };
    }
    const actor = actorKey(cbFrom.id, env.PSEUDONYM_HMAC_KEY!);
    const threadId = typeof cbMsg?.message_thread_id === "number" ? cbMsg.message_thread_id : undefined;
    const match = cbData.match(/^pick:(pl_[a-f0-9]{12}):(\d{1,2}|all)$/);
    if (!match) {
      if (cbId) await answerTelegramCallback(env, cbId, "Lựa chọn không hợp lệ.");
      return { ok: true, ignored: "unknown_callback_data" };
    }
    if (env.INTAKE_ENABLED !== "true") {
      if (cbId) await answerTelegramCallback(env, cbId, "SoiRepo đang tạm dừng nhận review mới.");
      return { ok: true, action: "intake_disabled" };
    }
    if (!(await hasConsent(env, actor))) {
      if (cbId) await answerTelegramCallback(env, cbId, "Vui lòng gửi /consent trong DM trước.");
      return { ok: true, action: "consent_required" };
    }
    const planId = match[1]!;
    const selection = match[2]!;
    const plan = await env.DB.prepare("SELECT repository, commit_sha, selected_paths_json FROM multi_skill_plans WHERE domain_id = 'public' AND plan_id = ? AND actor_key = ? LIMIT 1").bind(planId, actor).first<{ repository: string; commit_sha: string; selected_paths_json: string }>();
    if (!plan) {
      if (cbId) await answerTelegramCallback(env, cbId, "Phiên chọn skill đã hết hạn, vui lòng gửi lại URL.");
      return { ok: true, action: "plan_not_found" };
    }
    const scanWholeRepo = selection === "all";
    let paths: string[] = [];
    try { paths = JSON.parse(plan.selected_paths_json) as string[]; } catch { paths = []; }
    const chosenPath = scanWholeRepo ? "." : paths[Number(selection)];
    if (!chosenPath) {
      if (cbId) await answerTelegramCallback(env, cbId, "Không tìm thấy skill đã chọn.");
      return { ok: true, action: "choice_out_of_range" };
    }
    const label = scanWholeRepo ? `toàn bộ repo (${paths.length} skills)` : chosenPath;
    if (cbId) await answerTelegramCallback(env, cbId, `Đang tạo yêu cầu quét ${label}...`);
    const chosenUrl = chosenPath === "."
      ? `https://github.com/${plan.repository}/tree/${plan.commit_sha}`
      : `https://github.com/${plan.repository}/tree/${plan.commit_sha}/${chosenPath}`;
    let target: RuntimeGitHubTarget;
    try {
      target = await resolveGitHubSkillTarget(chosenUrl, { token: env.GITHUB_API_TOKEN, allowMultiSkillRoot: scanWholeRepo });
    } catch (error) {
      await sendTelegramReply(env, cbChat.id, `Không thể xác định bản GitHub an toàn (${error instanceof Error ? error.message : "GITHUB_RESOLUTION_FAILED"}). Không trừ lượt.`, threadId);
      return { ok: true, action: "target_resolution_failed" };
    }
    const eventId = `tg:${env.TELEGRAM_USERNAME ?? "bot"}:${String(update.update_id)}`;
    const response = await admitResolvedTarget(env, { eventId, payloadHash: sha256Hex(JSON.stringify(update)), actor, target, focus: "summary", deliveryRef: "telegram", now, chatId: cbChat.id, messageId: typeof cbMsg?.message_id === "number" ? cbMsg.message_id : Number(update.update_id), ...(threadId === undefined ? {} : { threadId }) });
    const base = env.PUBLIC_BASE_URL ?? "https://soirepo.zerobin.cc";
    await sendTelegramReply(env, cbChat.id, response.outcome === "cache_hit" ? `Đã có báo cáo (${label}): ${base}/r/${String(response.report_id)}` : response.outcome === "reserved" ? `Đã nhận yêu cầu ${String(response.work_id)} (${label}). Theo dõi: ${base}/status/${String(response.request_id)}` : response.outcome === "joined" ? `Đã nối vào công việc ${String(response.work_id)} (${label}).` : `Yêu cầu chưa được nhận: ${String(response.reason ?? "unknown")}`, threadId);
    return response;
  }
  const msg = (update.message ?? update.edited_message) as Record<string, unknown> | undefined; if (!msg || typeof msg !== "object") return { ok: true, ignored: "no_message" };
  const from = msg.from as Record<string, unknown> | undefined; const chat = msg.chat as Record<string, unknown> | undefined;
  if (!from || typeof from.id !== "number" || from.is_bot === true || !chat || typeof chat.id !== "number" || chat.type === "channel" || msg.sender_chat) return { ok: true, ignored: "non_personal_sender" };
  if (msg.reply_to_message && !msg.forward_origin) { await sendTelegramReply(env, chat.id, "Vui lòng dán hoặc chuyển tiếp trực tiếp tin nhắn có đường dẫn GitHub thay vì trích dẫn tin nhắn khác."); return { ok: true, action: "rejected_reply" }; }
  const parsed = parseTelegramMessage(msg as never, env.TELEGRAM_USERNAME ?? "SoiRepoBot"); const actor = actorKey(from.id, env.PSEUDONYM_HMAC_KEY!); const threadId = typeof msg.message_thread_id === "number" ? msg.message_thread_id : undefined;
  if (parsed.command === "start" || parsed.command === "help" || parsed.command === "privacy") { await sendTelegramReply(env, chat.id, `SoiRepo đánh giá tĩnh từ GitHub công khai. Gửi /consent trong DM trước khi quét. Dùng /scan <url> sau đó. Chính sách: ${env.PUBLIC_BASE_URL ?? "https://soirepo.zerobin.cc"}/privacy`, threadId); return { ok: true, action: "help" }; }
  if (parsed.command === "consent") { if (env.INTAKE_ENABLED !== "true") { await sendTelegramReply(env, chat.id, "SoiRepo đang tạm dừng nhận review mới. Vui lòng thử lại sau.", threadId); return { ok: true, action: "intake_disabled" }; } if (chat.type !== "private") { await sendTelegramReply(env, chat.id, `Vui lòng mở DM với @${env.TELEGRAM_USERNAME ?? "SoiRepoBot"} để xác nhận consent.`, threadId); return { ok: true, action: "consent_dm_required" }; } await ensureConsent(env, actor, now.toISOString()); await sendTelegramReply(env, chat.id, "Đã ghi nhận consent cho review. Bạn có thể gửi URL GitHub công khai."); return { ok: true, action: "consent_granted" }; }
  if (parsed.command === "revoke") { await env.DB.batch([env.DB.prepare("UPDATE consents SET revoked_at = ? WHERE domain_id = 'public' AND actor_key = ?").bind(now.toISOString(), actor), env.DB.prepare("UPDATE works SET cancel_requested = 1, updated_at = ? WHERE domain_id = 'public' AND initiator_actor_key = ? AND state IN ('queued', 'running', 'retry_wait', 'validating')").bind(now.toISOString(), actor)]); await sendTelegramReply(env, chat.id, "Đã thu hồi consent và dừng các công việc đang chờ của bạn.", threadId); return { ok: true, action: "consent_revoked" }; }
  if (parsed.command === "quota") { const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM quota_events WHERE domain_id = 'public' AND actor_key = ? AND utc_day = ? AND bucket = 'review' AND status IN ('reserved', 'consumed')").bind(actor, now.toISOString().slice(0, 10)).first<{ count: number }>(); const limit = Number(env.DAILY_REVIEW_LIMIT ?? 3); await sendTelegramReply(env, chat.id, `Hạn mức review ngày ${now.toISOString().slice(0, 10)} UTC: ${Number(row?.count ?? 0)}/${limit}.`, threadId); return { ok: true, action: "quota_reported" }; }
  const text = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : ""; const rawUrl = parsed.url ?? text.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s?#]*)?/)?.[0];
  if (env.INTAKE_ENABLED !== "true") { await sendTelegramReply(env, chat.id, "SoiRepo đang tạm dừng nhận review mới. Vui lòng thử lại sau.", threadId); return { ok: true, action: "intake_disabled" }; }
  if (!rawUrl) { await sendTelegramReply(env, chat.id, "Chưa thấy URL GitHub công khai. Dùng /scan <url>.", threadId); return { ok: true, action: "url_required" }; }
  if (!(await hasConsent(env, actor))) { await sendTelegramReply(env, chat.id, `Vui lòng mở DM và gửi /consent trước khi quét: https://t.me/${env.TELEGRAM_USERNAME ?? "SoiRepoBot"}?start=consent`, threadId); return { ok: true, action: "consent_required" }; }
  let target: RuntimeGitHubTarget; try { target = await resolveGitHubSkillTarget(rawUrl, { token: env.GITHUB_API_TOKEN }); } catch (error) { await sendTelegramReply(env, chat.id, `Không thể xác định bản GitHub an toàn (${error instanceof Error ? error.message : "GITHUB_RESOLUTION_FAILED"}). Không trừ lượt.`, threadId); return { ok: true, action: "target_resolution_failed" }; }
  if (target.choices?.length) {
    const choices = target.choices.slice(0, 20);
    const planId = `pl_${crypto.randomBytes(6).toString("hex")}`;
    const nowIso = now.toISOString();
    await env.DB.prepare("INSERT INTO multi_skill_plans (plan_id, domain_id, actor_key, repository_id, repository, commit_sha, selected_paths_json, next_index, state, created_at, updated_at) VALUES (?, 'public', ?, ?, ?, ?, ?, 0, 'active', ?, ?)").bind(planId, actor, target.repository_id || "unknown", target.repository, target.commit_sha, JSON.stringify(choices), nowIso, nowIso).run();
    const keyboard = [
      [{ text: `🌐 Quét hết cả repo (${choices.length} skills)`, callback_data: `pick:${planId}:all` }],
      ...choices.slice(0, 12).map((skillPath, idx) => ([{ text: `🔍 ${skillPath}`, callback_data: `pick:${planId}:${idx}` }]))
    ];
    await sendTelegramReply(
      env,
      chat.id,
      `Repo ${target.repository} có ${choices.length} skill. Bấm chọn skill bên dưới để quét ngay:`,
      threadId,
      { inline_keyboard: keyboard }
    );
    return { ok: true, action: "scope_choice_required", choices, plan_id: planId };
  }
  const eventId = `tg:${env.TELEGRAM_USERNAME ?? "bot"}:${String(update.update_id)}`; const response = await admitResolvedTarget(env, { eventId, payloadHash: sha256Hex(JSON.stringify(update)), actor, target, focus: parsed.focus, deliveryRef: "telegram", now, chatId: chat.id, messageId: typeof msg.message_id === "number" ? msg.message_id : Number(update.update_id), ...(threadId === undefined ? {} : { threadId }) });
  const base = env.PUBLIC_BASE_URL ?? "https://soirepo.zerobin.cc"; await sendTelegramReply(env, chat.id, response.outcome === "cache_hit" ? `Đã có báo cáo: ${base}/r/${String(response.report_id)}` : response.outcome === "reserved" ? `Đã nhận yêu cầu ${String(response.work_id)}. Theo dõi: ${base}/status/${String(response.request_id)}` : response.outcome === "joined" ? `Đã nối vào công việc ${String(response.work_id)}.` : `Yêu cầu chưa được nhận: ${String(response.reason ?? "unknown")}`, threadId); return response;
}

async function handleLease(env: WorkerEnv, request: Request): Promise<Response> {
  const body = parseObject(await request.text()); if (!body || typeof body.worker_id !== "string" || !body.worker_id || typeof body.pool !== "string") return jsonResponse(400, { error: "INVALID_LEASE_REQUEST" });
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(body.worker_id)) return jsonResponse(400, { error: "INVALID_WORKER_ID" });
  if (env.WORKER_ID_ALLOWLIST && !env.WORKER_ID_ALLOWLIST.split(",").map((x) => x.trim()).includes(body.worker_id)) return jsonResponse(403, { error: "WORKER_ID_NOT_ALLOWED" });
  if (body.domain_id !== undefined && body.domain_id !== "public") return jsonResponse(403, { error: "WORKER_DOMAIN_NOT_ALLOWED" });
  if (!["review", "publish", "video"].includes(body.pool)) return jsonResponse(400, { error: "INVALID_WORKER_POOL" });
  const kinds = body.pool === "review" ? ["skill_scan", "ai_review", "repo_scan"] : body.pool === "publish" ? ["publish"] : ["video_render", "video_script", "regen"]; const ttl = boundedTtlSeconds(body.ttl_seconds); const now = new Date(); const nowIso = now.toISOString(); const leaseUntil = new Date(now.getTime() + ttl * 1000).toISOString();
  const row = await env.DB.prepare(`SELECT w.work_id, w.domain_id, w.kind, w.target_key, w.analysis_key, w.generation, w.attempt, t.scope_id, t.repository_id, t.repository, t.kind AS target_kind, t.scope_path, t.commit_sha, t.base_commit, t.package_digest, t.license_state, s.snapshot_hash FROM works w JOIN targets t ON t.domain_id = w.domain_id AND t.target_key = w.target_key LEFT JOIN snapshots s ON s.domain_id = w.domain_id AND s.target_key = w.target_key WHERE w.state = 'queued' AND w.cancel_requested = 0 AND w.due_at <= ? AND w.kind IN (${kinds.map(() => "?").join(",")}) ORDER BY w.priority ASC, w.created_at ASC LIMIT 1`).bind(nowIso, ...kinds).first<Record<string, unknown>>();
  if (!row) return new Response(null, { status: 204 }); const token = `lt_${crypto.randomBytes(18).toString("hex")}`; const nextGeneration = Number(row.generation) + 1; const updated = await env.DB.prepare("UPDATE works SET state = 'running', generation = ?, attempt = attempt + 1, lease_owner = ?, lease_token = ?, lease_until = ?, updated_at = ? WHERE domain_id = ? AND work_id = ? AND state = 'queued' AND generation = ? AND cancel_requested = 0").bind(nextGeneration, body.worker_id, token, leaseUntil, nowIso, row.domain_id, row.work_id, row.generation).run(); if (!updated.meta?.changes) return new Response(null, { status: 204 });
  return jsonResponse(200, { work_id: row.work_id, lease_token: token, generation: nextGeneration, attempt: Number(row.attempt) + 1, lease_until: leaseUntil, spec: { domain_id: row.domain_id, work_kind: row.kind, target_key: row.target_key, scope_id: row.scope_id, analysis_key: row.analysis_key, snapshot_hash: row.snapshot_hash, repository_id: row.repository_id, repository: row.repository, target_kind: row.target_kind, scope_path: row.scope_path, commit_sha: row.commit_sha, base_commit: row.base_commit ?? null, package_digest: row.package_digest ?? null, license_state: row.license_state } });
}
async function handleHeartbeat(env: WorkerEnv, request: Request, workId: string): Promise<Response> { const body = parseObject(await request.text()); if (!body || typeof body.generation !== "number" || !Number.isSafeInteger(body.generation) || typeof body.lease_token !== "string" || typeof body.worker_id !== "string") return jsonResponse(400, { error: "INVALID_HEARTBEAT" }); if (env.WORKER_ID_ALLOWLIST && !env.WORKER_ID_ALLOWLIST.split(",").map((x) => x.trim()).includes(body.worker_id)) return jsonResponse(403, { error: "WORKER_ID_NOT_ALLOWED" }); const row = await env.DB.prepare("SELECT state, generation, lease_owner, lease_token, lease_until, cancel_requested FROM works WHERE domain_id = 'public' AND work_id = ?").bind(workId).first<{ state: string; generation: number; lease_owner: string | null; lease_token: string | null; lease_until: string | null; cancel_requested: number }>(); if (!row) return jsonResponse(404, { error: "WORK_NOT_FOUND" }); if (row.cancel_requested === 1 || row.state === "canceled") return jsonResponse(410, { error: "WORK_CANCELED" }); if (row.state !== "running" || row.generation !== body.generation || row.lease_owner !== body.worker_id || row.lease_token !== body.lease_token || (row.lease_until && row.lease_until < new Date().toISOString())) return jsonResponse(409, { error: "STALE_LEASE" }); const now = new Date().toISOString(); const nextLease = new Date(Date.now() + boundedTtlSeconds(body.ttl_seconds) * 1000).toISOString(); const updated = await env.DB.prepare("UPDATE works SET lease_until = ?, updated_at = ? WHERE domain_id = 'public' AND work_id = ? AND generation = ? AND lease_token = ? AND state = 'running' AND cancel_requested = 0").bind(nextLease, now, workId, body.generation, body.lease_token).run(); if (!updated.meta?.changes) return jsonResponse(409, { error: "STALE_LEASE" }); return jsonResponse(200, { ok: true, lease_until: nextLease }); }
async function deliverReadyReport(env: WorkerEnv, workId: string, report: PublicReportV1): Promise<boolean> {
  if (!env.CONTACT_ENCRYPTION_KEY) return false;
  const rows = await env.DB.prepare(
    "SELECT s.subscription_id, s.request_id, s.focus, c.ciphertext FROM subscriptions s LEFT JOIN contacts c ON c.contact_id = s.delivery_ref AND c.domain_id = s.domain_id WHERE s.domain_id = 'public' AND s.work_id = ? AND s.state = 'active' AND c.purged_at IS NULL"
  ).bind(workId).all<{ subscription_id: string; request_id: string; focus: string; ciphertext: string | null }>();
  let allDelivered = true;
  const base = env.PUBLIC_BASE_URL ?? "https://soirepo.zerobin.cc";
  for (const row of rows.results) {
    const contact = row.ciphertext ? decryptDeliveryRef(row.ciphertext, env.CONTACT_ENCRYPTION_KEY) : null;
    const chatId = contact?.chat_id;
    if ((typeof chatId !== "number" && typeof chatId !== "string") || !row.request_id) {
      allDelivered = false;
      continue;
    }
    const threadId = typeof contact?.message_thread_id === "number" ? contact.message_thread_id : undefined;
    const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    for (const finding of report.findings) counts[finding.severity]++;
    const reportLink = report.verdict === "INCOMPLETE" || !report.coverage.complete
      ? "Báo cáo chưa đủ dữ liệu để công bố."
      : `Báo cáo: ${base}/r/${report.report_id}`;
    const text = [
      `SoiRepo review đã hoàn tất · ${"repository" in report.target ? report.target.repository : report.target.type}`,
      `Verdict: ${report.verdict} · Score: ${report.score === null ? "N/A" : `${report.score}/100`}`,
      `Độ phủ: ${report.coverage.checked}/${report.coverage.total} · Findings: C=${counts.critical} H=${counts.high} M=${counts.medium} L=${counts.low}`,
      report.review.summary ? report.review.summary.slice(0, 700) : "",
      `Trạng thái: ${base}/status/${row.request_id}`,
      reportLink
    ].filter(Boolean).join("\n");
    if (await sendTelegramReply(env, chatId, text, threadId)) {
      await env.DB.prepare("UPDATE subscriptions SET state = 'delivered' WHERE domain_id = 'public' AND subscription_id = ? AND state = 'active'").bind(row.subscription_id).run();
    } else {
      allDelivered = false;
    }
  }
  return allDelivered;
}

async function handleResult(env: WorkerEnv, request: Request, workId: string): Promise<Response> {
  const body = parseObject(await request.text());
  if (!body || typeof body.generation !== "number" || typeof body.lease_token !== "string" || typeof body.worker_id !== "string" || !["ready", "held", "failed"].includes(String(body.outcome))) return jsonResponse(400, { error: "INVALID_RESULT" });
  const now = new Date().toISOString();
  const work = await env.DB.prepare("SELECT w.domain_id, w.state, w.generation, w.lease_owner, w.lease_token, w.lease_until, w.cancel_requested, w.analysis_key, w.target_key, t.scope_id, t.repository_id, t.kind AS target_kind, t.scope_path, t.commit_sha, s.snapshot_hash FROM works w LEFT JOIN targets t ON t.domain_id = w.domain_id AND t.target_key = w.target_key LEFT JOIN snapshots s ON s.domain_id = w.domain_id AND s.target_key = w.target_key WHERE w.work_id = ?").bind(workId).first<Record<string, unknown>>();
  if (!work || work.state !== "running" || work.generation !== body.generation || work.lease_owner !== body.worker_id || work.lease_token !== body.lease_token || !work.lease_until || String(work.lease_until) < now) return jsonResponse(409, { error: "STALE_OR_EXPIRED_LEASE" });
  if (Number(work.cancel_requested) === 1) return jsonResponse(409, { error: "WORK_CANCELED" });
  if (body.outcome === "ready") {
    const report = body.report as PublicReportV1 | undefined;
    const check = validatePublicReportForWorker(report);
    if (!check.valid || !report) return jsonResponse(422, { error: "INVALID_REPORT_SCHEMA", details: check.errors });
    if (
      report.analysis_key !== work.analysis_key ||
      report.snapshot_hash !== work.snapshot_hash ||
      report.target.scope_id !== work.scope_id ||
      report.target.type !== work.target_kind ||
      ("repository_id" in report.target && report.target.repository_id !== work.repository_id) ||
      ("commit" in report.target && report.target.commit !== work.commit_sha) ||
      ("path" in report.target && report.target.path !== work.scope_path)
    ) return jsonResponse(422, { error: "REPORT_TARGET_BINDING_MISMATCH" });
    const actualDigest = `sha256:${sha256Hex(canonicalSerialize(report))}`;
    if (typeof body.expected_digest !== "string" || body.expected_digest !== actualDigest) return jsonResponse(422, { error: "RESULT_DIGEST_MISMATCH" });
    const incomplete = report.verdict === "INCOMPLETE" || !report.coverage.complete;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO reports (report_id, domain_id, scope_id, analysis_key, evidence_hash, policy_version, verdict, is_complete, is_canonical, visibility, report_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?) ON CONFLICT(report_id) DO UPDATE SET verdict = excluded.verdict, is_complete = excluded.is_complete, report_json = excluded.report_json, created_at = excluded.created_at WHERE reports.is_complete = 0").bind(report.report_id, work.domain_id, report.target.scope_id ?? "unknown", report.analysis_key ?? "", report.evidence_hash ?? "none", report.policy_version ?? "1.0", report.verdict, incomplete ? 0 : 1, work.domain_id === "public" ? "public" : "private", JSON.stringify(report), report.created_at),
      env.DB.prepare("UPDATE works SET state = ?, result_report_id = ?, lease_owner = NULL, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE work_id = ? AND generation = ? AND lease_token = ?").bind(incomplete ? "failed" : "ready", report.report_id, now, workId, body.generation, body.lease_token),
      env.DB.prepare("UPDATE quota_events SET status = ?, updated_at = ? WHERE work_id = ? AND status = 'reserved'").bind(incomplete ? "refunded" : "consumed", now, workId),
      env.DB.prepare("INSERT OR IGNORE INTO outbox (event_key, domain_id, work_id, event_type, generation, due_at, attempts, created_at) VALUES (?, ?, ?, 'work.ready', ?, ?, 0, ?)").bind(`ready_${workId}_${body.generation}`, work.domain_id, workId, body.generation, now, now)
    ]);
    const readyEventKey = `ready_${workId}_${body.generation}`;
    if (!incomplete) {
      const delivered = await deliverReadyReport(env, workId, report);
      if (delivered) await env.DB.prepare("UPDATE outbox SET delivered_at = ? WHERE event_key = ? AND delivered_at IS NULL").bind(new Date().toISOString(), readyEventKey).run();
    }
    await env.WORK_QUEUE?.send({ event_key: readyEventKey, event_type: "work.ready", domain_id: work.domain_id, work_id: workId, generation: body.generation }).catch(() => undefined);
    return jsonResponse(200, { http_status: 200, quota_status: incomplete ? "refunded" : "consumed" });
  }
  const state = body.outcome === "held" ? "held" : "failed";
  await env.DB.batch([
    env.DB.prepare("UPDATE works SET state = ?, error_code = ?, lease_owner = NULL, lease_token = NULL, lease_until = NULL, held_since = CASE WHEN ? = 'held' THEN ? ELSE held_since END, updated_at = ? WHERE work_id = ? AND generation = ? AND lease_token = ?").bind(state, typeof body.error_code === "string" ? body.error_code : null, state, now, now, workId, body.generation, body.lease_token),
    env.DB.prepare("UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'").bind(now, workId)
  ]);
  return jsonResponse(200, { http_status: 200, quota_status: "refunded" });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url); const cfg = validateRuntimeConfig(env);
    if (request.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/")) return jsonResponse(cfg.valid ? 200 : 503, { service: "soirepo-gateway", ok: cfg.valid, config: cfg.redactedSummary, errors: cfg.valid ? [] : cfg.errors }, { "Cache-Control": "no-store" });
    if (!cfg.valid) return jsonResponse(503, { error: "MISCONFIGURED_RUNTIME", errors: cfg.errors });
    if (request.method === "GET" && url.pathname.startsWith("/status/")) { const token = url.pathname.slice("/status/".length); if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return jsonResponse(404, { error: "STATUS_NOT_FOUND" }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }); const row = await env.DB.prepare("SELECT s.work_id, w.state, w.kind, w.updated_at FROM subscriptions s JOIN works w ON w.domain_id = s.domain_id AND w.work_id = s.work_id WHERE s.request_id = ? LIMIT 1").bind(token).first<{ work_id: string; state: string; kind: string; updated_at: string }>(); if (!row) return jsonResponse(404, { error: "STATUS_NOT_FOUND" }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }); return jsonResponse(200, row, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }); }
    if (request.method === "GET" && url.pathname.startsWith("/api/v1/badges/") && url.pathname.endsWith(".svg")) {
      const scopeId = url.pathname.slice("/api/v1/badges/".length, -".svg".length);
      return handleLiveBadge(env, scopeId, request);
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/v1/reports/") && url.pathname.endsWith(".json")) {
      const reportId = url.pathname.slice("/api/v1/reports/".length, -".json".length);
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(reportId) || reportId.startsWith("r_fixture_")) {
        return jsonResponse(404, { error: "REPORT_NOT_FOUND" }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      }
      const preSup = await checkSuppression(env, { reportId });
      if (preSup.status === 503) return jsonResponse(503, { error: preSup.error }, { "Cache-Control": "no-store" });
      if (preSup.status === 410) return jsonResponse(410, { error: "REPORT_SUPPRESSED", reason_code: preSup.reason_code }, { "Cache-Control": "no-store", "X-SoiRepo-Suppressed": "true", "X-Robots-Tag": "noindex" });
      const row = await env.DB.prepare("SELECT report_json FROM reports WHERE domain_id = 'public' AND report_id = ? AND visibility = 'public' AND is_complete = 1 AND is_canonical = 1 LIMIT 1").bind(reportId).first<{ report_json: string }>();
      const parsed = row ? parseObject(row.report_json) : null;
      const check = validatePublicReportForWorker(parsed);
      if (!check.valid || !check.report || check.report.fixture) {
        return jsonResponse(404, { error: "REPORT_NOT_FOUND" }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      }
      const postSup = await checkSuppression(env, {
        reportId: check.report.report_id,
        scopeId: check.report.target.scope_id,
        repository: "repository" in check.report.target ? check.report.target.repository : undefined
      });
      if (postSup.status === 503) return jsonResponse(503, { error: postSup.error }, { "Cache-Control": "no-store" });
      if (postSup.status === 410) return jsonResponse(410, { error: "REPORT_SUPPRESSED", reason_code: postSup.reason_code }, { "Cache-Control": "no-store", "X-SoiRepo-Suppressed": "true", "X-Robots-Tag": "noindex" });
      const etag = `"${sha256Hex(canonicalSerialize(check.report)).slice(0, 24)}"`;
      return jsonResponse(200, check.report, { "Cache-Control": "public, max-age=300, must-revalidate", ETag: etag, "Access-Control-Allow-Origin": "*" });
    }
    if (request.method === "GET" && url.pathname.startsWith("/r/")) {
      const reportId = url.pathname.slice("/r/".length).replace(/\/$/, "");
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(reportId) || reportId.startsWith("r_fixture_")) {
        return jsonResponse(404, { error: "REPORT_NOT_FOUND" }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      }
      const preSup = await checkSuppression(env, { reportId });
      if (preSup.status === 503) return jsonResponse(503, { error: preSup.error }, { "Cache-Control": "no-store" });
      if (preSup.status === 410) {
        return new Response("<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\"/><title>410 · Đã gỡ · SoiRepo</title></head><body><h1>410 Gone</h1><p>Báo cáo hoặc phạm vi này đã bị gỡ theo yêu cầu hoặc thay đổi quyền truy cập.</p></body></html>", {
          status: 410,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-SoiRepo-Suppressed": "true", "X-Robots-Tag": "noindex" }
        });
      }
      const row = await env.DB.prepare("SELECT report_json FROM reports WHERE domain_id = 'public' AND report_id = ? AND visibility = 'public' AND is_complete = 1 AND is_canonical = 1 LIMIT 1").bind(reportId).first<{ report_json: string }>();
      const parsed = row ? parseObject(row.report_json) : null;
      const check = validatePublicReportForWorker(parsed);
      if (!check.valid || !check.report || check.report.fixture) {
        return jsonResponse(404, { error: "REPORT_NOT_FOUND" }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      }
      const postSup = await checkSuppression(env, {
        reportId: check.report.report_id,
        scopeId: check.report.target.scope_id,
        repository: "repository" in check.report.target ? check.report.target.repository : undefined
      });
      if (postSup.status === 503) return jsonResponse(503, { error: postSup.error }, { "Cache-Control": "no-store" });
      if (postSup.status === 410) {
        return new Response("<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\"/><title>410 · Đã gỡ · SoiRepo</title></head><body><h1>410 Gone</h1><p>Báo cáo hoặc phạm vi này đã bị gỡ theo yêu cầu hoặc thay đổi quyền truy cập.</p></body></html>", {
          status: 410,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-SoiRepo-Suppressed": "true", "X-Robots-Tag": "noindex" }
        });
      }
      const wantsJson = url.searchParams.get("format") === "json" || (request.headers.get("accept") ?? "").includes("application/json");
      if (wantsJson) {
        return jsonResponse(200, check.report, { "Cache-Control": "public, max-age=300, must-revalidate" });
      }
      return new Response(renderPublicReportHtml(check.report), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=300, must-revalidate",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin"
        }
      });
    }
    if (request.method === "POST" && url.pathname === "/hooks/telegram") { if (!timingSafeEqualStr(request.headers.get("x-telegram-bot-api-secret-token"), env.TELEGRAM_WEBHOOK_SECRET)) return jsonResponse(401, { error: "INVALID_TELEGRAM_SECRET" }); const body = await readBoundedText(request); if (!body.ok) return jsonResponse(413, { error: "PAYLOAD_TOO_LARGE" }); const update = parseObject(body.text); if (!update || typeof update.update_id !== "number" || !Number.isInteger(update.update_id)) return jsonResponse(400, { error: "INVALID_UPDATE" }); const eventId = `tg:${env.TELEGRAM_USERNAME ?? "bot"}:${update.update_id}`; const now = new Date(); const payloadHash = sha256Hex(JSON.stringify(update)); const existing = await env.DB.prepare("SELECT request_id, payload_hash FROM inbox WHERE domain_id = 'public' AND channel = 'telegram' AND event_id = ?").bind(eventId).first<{ request_id: string; payload_hash: string }>(); if (existing) return existing.payload_hash === payloadHash ? jsonResponse(200, { ok: true, deduped: true, request_id: existing.request_id }) : jsonResponse(409, { error: "IDEMPOTENCY_PAYLOAD_CONFLICT" }); try { const result = await handleTelegram(env, update, now); if (result.outcome) await updateInbox(env, eventId, payloadHash, { ...result, request_id: result.request_id }, now); return jsonResponse(200, { ok: true, ...result }); } catch (error) { console.error("telegram_processing_failed", error instanceof Error ? error.message : "unknown_error"); return jsonResponse(503, { error: "TELEGRAM_PROCESSING_RETRY" }); } }
    if (request.method === "POST" && url.pathname === "/internal/v1/leases") { if (!timingSafeEqualStr(request.headers.get("authorization"), `Bearer ${env.WORKER_AUTH_TOKEN}`)) return jsonResponse(403, { error: "FORBIDDEN_WORKER" }); return handleLease(env, request); }
    const heartbeat = url.pathname.match(/^\/internal\/v1\/jobs\/([A-Za-z0-9_-]{4,64})\/heartbeat$/); if (request.method === "POST" && heartbeat) { if (!timingSafeEqualStr(request.headers.get("authorization"), `Bearer ${env.WORKER_AUTH_TOKEN}`)) return jsonResponse(403, { error: "FORBIDDEN_WORKER" }); return handleHeartbeat(env, request, heartbeat[1]!); }
    const result = url.pathname.match(/^\/internal\/v1\/jobs\/([A-Za-z0-9_-]{4,64})\/result$/); if (request.method === "POST" && result) { if (!timingSafeEqualStr(request.headers.get("authorization"), `Bearer ${env.WORKER_AUTH_TOKEN}`)) return jsonResponse(403, { error: "FORBIDDEN_WORKER" }); return handleResult(env, request, result[1]!); }
    if (request.method === "POST" && url.pathname === "/hooks/github") return handleGitHubWebhook(env, request);
    return jsonResponse(404, { error: "NOT_FOUND" });
  },
  async queue(batch: { messages: Array<{ body: unknown; ack(): void; retry?: () => void }> }, env: WorkerEnv): Promise<void> {
    const now = new Date().toISOString();
    for (const message of batch.messages) {
      const body = message.body as { event_key?: string; event_type?: string; work_id?: string } | null;
      if (body?.event_key) await env.DB.prepare("UPDATE outbox SET consumer_acked_at = ? WHERE domain_id = 'public' AND event_key = ?").bind(now, body.event_key).run();
      if (body?.event_type === "work.ready" && body.work_id) {
        const reportRow = await env.DB.prepare("SELECT report_json FROM reports WHERE report_id = (SELECT result_report_id FROM works WHERE work_id = ?)").bind(body.work_id).first<{ report_json: string }>();
        const report = reportRow ? parseObject(reportRow.report_json) : null;
        const check = validatePublicReportForWorker(report);
        if (!check.valid || !check.report) {
          message.ack();
          continue;
        }
        const delivered = await deliverReadyReport(env, body.work_id, check.report);
        if (!delivered) {
          message.retry?.();
          continue;
        }
        if (body.event_key) {
          await env.DB.prepare("UPDATE outbox SET delivered_at = ? WHERE event_key = ? AND delivered_at IS NULL").bind(new Date().toISOString(), body.event_key).run();
        }
      }
      message.ack();
    }
  },
  async scheduled(_controller: unknown, env: WorkerEnv): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE works SET state = CASE WHEN attempt >= 3 THEN 'failed' ELSE 'queued' END, lease_owner = NULL, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE state = 'running' AND lease_until IS NOT NULL AND lease_until < ?").bind(now, now).run();
    const queued = await env.DB.prepare("SELECT work_id FROM works WHERE domain_id = 'public' AND state = 'queued' AND cancel_requested = 0 AND due_at <= ? ORDER BY created_at ASC LIMIT 1").bind(now).first<{ work_id: string }>();
    if (queued) await triggerReviewWorkflow(env, queued.work_id);
    const pending = await env.DB.prepare("SELECT event_key, work_id FROM outbox WHERE event_type = 'work.ready' AND delivered_at IS NULL AND due_at <= ? ORDER BY created_at ASC LIMIT 20").bind(now).all<{ event_key: string; work_id: string }>();
    for (const row of pending.results) {
      const reportRow = await env.DB.prepare("SELECT report_json FROM reports WHERE report_id = (SELECT result_report_id FROM works WHERE work_id = ?)").bind(row.work_id).first<{ report_json: string }>();
      const report = reportRow ? parseObject(reportRow.report_json) : null;
      const check = validatePublicReportForWorker(report);
      if (check.valid && check.report && await deliverReadyReport(env, row.work_id, check.report)) {
        await env.DB.prepare("UPDATE outbox SET delivered_at = ? WHERE event_key = ? AND delivered_at IS NULL").bind(new Date().toISOString(), row.event_key).run();
      }
    }
  }
};
