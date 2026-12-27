import crypto from "node:crypto";
import {
  getTargetCanonicalOrigin,
  getTargetCommitOrDigest,
  getTargetDisplayLabel,
  type Locale,
  type PublicReportV1
} from "@soirepo/contracts";
import type { FocusKind } from "@soirepo/intake";

export interface CallbackTokenPayload {
  nonce: string;
  actor_key: string;
  action: "select_skill" | "cancel" | "video" | "appeal";
  target_ref: string;
  exp_ms: number;
}

export interface NonceStore {
  has(nonce: string): boolean;
  add(nonce: string, expMs?: number): void;
  prune?(nowMs: number): void;
}

class BoundedTtlNonceStore implements NonceStore {
  private readonly entries = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {}

  has(nonce: string): boolean {
    return this.entries.has(nonce);
  }

  add(nonce: string, expMs = Date.now() + 15 * 60 * 1000): void {
    this.entries.set(nonce, expMs);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  prune(nowMs: number): void {
    for (const [nonce, exp] of this.entries.entries()) {
      if (exp <= nowMs) this.entries.delete(nonce);
    }
  }
}

export class CallbackTokenManager {
  private readonly usedNonces: NonceStore;

  constructor(private readonly secret: string, nonceStore?: NonceStore) {
    this.usedNonces = nonceStore ?? new BoundedTtlNonceStore();
  }

  issue(params: Omit<CallbackTokenPayload, "nonce" | "exp_ms">, ttlMs = 15 * 60 * 1000, nowMs = Date.now()): string {
    const payload: CallbackTokenPayload = {
      ...params,
      nonce: crypto.randomBytes(8).toString("hex"),
      exp_ms: nowMs + ttlMs
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", this.secret).update(encoded).digest("base64url").slice(0, 24);
    return `${encoded}.${sig}`;
  }

  verifyAndConsume(
    token: string,
    expectedActorKey: string,
    expectedAction: CallbackTokenPayload["action"],
    nowMs = Date.now()
  ): { ok: true; payload: CallbackTokenPayload } | { ok: false; reason: string } {
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "MALFORMED_TOKEN" };
    const [encoded, sig] = parts;
    const expectedSig = crypto.createHmac("sha256", this.secret).update(encoded).digest("base64url").slice(0, 24);
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return { ok: false, reason: "INVALID_SIGNATURE" };
    }
    let payload: CallbackTokenPayload;
    try {
      payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as CallbackTokenPayload;
    } catch {
      return { ok: false, reason: "MALFORMED_PAYLOAD" };
    }
    if (
      !payload ||
      typeof payload.nonce !== "string" ||
      typeof payload.actor_key !== "string" ||
      typeof payload.action !== "string" ||
      typeof payload.exp_ms !== "number"
    ) {
      return { ok: false, reason: "INVALID_PAYLOAD_FIELDS" };
    }
    this.usedNonces.prune?.(nowMs);
    if (nowMs > payload.exp_ms) return { ok: false, reason: "TOKEN_EXPIRED" };
    if (payload.actor_key !== expectedActorKey) return { ok: false, reason: "ACTOR_MISMATCH" };
    if (payload.action !== expectedAction) return { ok: false, reason: "ACTION_MISMATCH" };
    if (this.usedNonces.has(payload.nonce)) return { ok: false, reason: "TOKEN_ALREADY_USED" };
    this.usedNonces.add(payload.nonce, payload.exp_ms);
    return { ok: true, payload };
  }
}

export function escapeTelegramPlain(text: string): string {
  return text.replace(/<[^>]+>/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

export function escapeTelegramMarkdownV2(text: string): string {
  return escapeTelegramPlain(text).replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

export function renderTelegramSummary(params: {
  report: PublicReportV1;
  locale?: Locale;
  focus?: FocusKind;
  publicBaseUrl: string;
  parseMode?: "plain" | "MarkdownV2";
  watchEnabled?: boolean;
  videoEnabled?: boolean;
  videoUrl?: string;
}): {
  text: string;
  parse_mode: "plain" | "MarkdownV2";
  buttons: Array<{ label: string; url?: string; callback_action?: string }>;
} {
  const locale = params.locale ?? "vi";
  const isVi = locale === "vi";
  const parseMode = params.parseMode ?? "plain";
  const esc = parseMode === "MarkdownV2" ? escapeTelegramMarkdownV2 : escapeTelegramPlain;
  const r = params.report;
  const targetRef = getTargetCommitOrDigest(r.target);
  const shortSha = targetRef.slice(0, 12);
  const baseUrl = params.publicBaseUrl.replace(/\/$/, "");
  const reportUrl = `${baseUrl}/r/${r.report_id}`;
  const historyUrl = r.target.scope_id ? `${baseUrl}/api/v1/targets/${r.target.scope_id}/history.json` : reportUrl;
  const encodedSubpath =
    r.target.type === "package" || r.target.path === "."
      ? ""
      : r.target.path
          .split("/")
          .filter(Boolean)
          .map((seg) => encodeURIComponent(seg))
          .join("/");
  const ghUrl =
    r.target.type === "package"
      ? getTargetCanonicalOrigin(r.target)
      : `https://github.com/${r.target.repository}/tree/${encodeURIComponent(targetRef)}/${encodedSubpath}`;

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of r.findings) counts[f.severity]++;

  const lines: string[] = [
    `SoiRepo (${esc(r.target.type)}) · ${esc(getTargetDisplayLabel(r.target))}`,
    `Ref: ${esc(shortSha)} | Verdict: ${esc(r.verdict)} | Score: ${esc(r.score === null ? "N/A" : `${r.score}/100`)}`,
    parseMode === "MarkdownV2"
      ? isVi
        ? `Độ phủ: ${r.coverage.checked}/${r.coverage.total} \\(complete: ${r.coverage.complete}\\) \\| License: ${esc(r.license.spdx)}`
        : `Coverage: ${r.coverage.checked}/${r.coverage.total} \\(complete: ${r.coverage.complete}\\) \\| License: ${esc(r.license.spdx)}`
      : isVi
        ? `Độ phủ: ${r.coverage.checked}/${r.coverage.total} (complete: ${r.coverage.complete}) | License: ${esc(r.license.spdx)}`
        : `Coverage: ${r.coverage.checked}/${r.coverage.total} (complete: ${r.coverage.complete}) | License: ${esc(r.license.spdx)}`,
    `Findings: C=${counts.critical} H=${counts.high} M=${counts.medium} L=${counts.low}`
  ];

  if (params.focus && params.focus !== "summary") {
    lines.push(isVi ? `Trọng tâm: ${esc(params.focus)}` : `Focus: ${esc(params.focus)}`);
  }
  if (r.review.summary) {
    lines.push(esc(r.review.summary));
  }
  if (r.review.inferred_permissions && r.review.inferred_permissions.length > 0) {
    lines.push(
      (isVi ? "Quyền dự kiến: " : "Inferred permissions: ") +
        r.review.inferred_permissions.slice(0, 5).map(esc).join(", ")
    );
  }
  if (r.limitations.length > 0) {
    lines.push(
      (isVi ? "Giới hạn: " : "Limitations: ") +
        r.limitations
          .slice(0, 3)
          .map(esc)
          .join(" ")
    );
  }
  if (params.videoUrl) {
    lines.push((isVi ? "Video 60s: " : "60s Video: ") + esc(params.videoUrl));
  }
  lines.push(esc(reportUrl));

  const buttons: Array<{ label: string; url?: string; callback_action?: string }> = [
    { label: isVi ? "Xem báo cáo" : "View report", url: reportUrl },
    { label: "GitHub", url: ghUrl },
    { label: isVi ? "Lịch sử" : "History", url: historyUrl }
  ];
  if (params.watchEnabled) {
    buttons.push({ label: isVi ? "Theo dõi" : "Watch", callback_action: "watch" });
  }
  if (params.videoEnabled) {
    buttons.push({ label: isVi ? "Tạo video 60s" : "Generate 60s video", callback_action: "video" });
  }
  buttons.push({ label: isVi ? "Khiếu nại" : "Appeal", callback_action: "appeal" });

  return {
    text: lines.join("\n"),
    parse_mode: parseMode,
    buttons
  };
}

export interface SentTelegramMessage {
  message_id?: string;
  chat_id: string;
  message_thread_id?: number;
  text: string;
  edited_message_id?: string;
  guest_query_id?: string;
  callback_query_id?: string;
  status: "sent" | "unknown_timeout" | "blocked" | "rate_limited";
  retry_after_sec?: number;
}

export class FakeTelegramTransport {
  public readonly sent: SentTelegramMessage[] = [];
  public simulateRateLimitOnce = false;
  public simulateTimeoutUnknownId = false;
  public simulateEditFailureOnce = false;
  public blockedChats = new Set<string>();
  private nextMessageId = 100;

  async sendMessage(
    chat_id: string,
    text: string,
    editMessageId?: string,
    messageThreadId?: number
  ): Promise<SentTelegramMessage> {
    if (this.blockedChats.has(chat_id)) {
      const msg: SentTelegramMessage = { chat_id, text, status: "blocked" };
      this.sent.push(msg);
      return msg;
    }
    if (this.simulateRateLimitOnce) {
      this.simulateRateLimitOnce = false;
      const msg: SentTelegramMessage = { chat_id, text, status: "rate_limited", retry_after_sec: 2 };
      this.sent.push(msg);
      return msg;
    }
    if (this.simulateTimeoutUnknownId) {
      const msg: SentTelegramMessage = { chat_id, text, status: "unknown_timeout" };
      this.sent.push(msg);
      return msg;
    }
    const msg: SentTelegramMessage = {
      message_id: String(++this.nextMessageId),
      chat_id,
      ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
      text,
      ...(editMessageId ? { edited_message_id: editMessageId } : {}),
      status: "sent"
    };
    this.sent.push(msg);
    return msg;
  }

  async editMessageText(chat_id: string, message_id: string, text: string): Promise<SentTelegramMessage> {
    if (this.simulateEditFailureOnce) {
      this.simulateEditFailureOnce = false;
      return this.sendMessage(chat_id, text);
    }
    return this.sendMessage(chat_id, text, message_id);
  }

  async sendWithRetryAfter(
    chat_id: string,
    text: string,
    options: { editMessageId?: string; messageThreadId?: number; sleepMs?: (ms: number) => Promise<void> } = {}
  ): Promise<SentTelegramMessage> {
    const first = options.editMessageId
      ? await this.editMessageText(chat_id, options.editMessageId, text)
      : await this.sendMessage(chat_id, text, undefined, options.messageThreadId);
    if (first.status === "rate_limited" && first.retry_after_sec) {
      if (options.sleepMs) await options.sleepMs(first.retry_after_sec * 1000);
      return this.sendMessage(chat_id, text, options.editMessageId, options.messageThreadId);
    }
    return first;
  }

  async answerGuestQuery(guest_query_id: string, text: string): Promise<SentTelegramMessage> {
    const msg: SentTelegramMessage = { chat_id: "guest", guest_query_id, text, status: "sent" };
    this.sent.push(msg);
    return msg;
  }

  async answerCallbackQuery(callback_query_id: string, text: string): Promise<SentTelegramMessage> {
    const msg: SentTelegramMessage = { chat_id: "callback", callback_query_id, text, status: "sent" };
    this.sent.push(msg);
    return msg;
  }
}
