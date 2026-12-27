import crypto from "node:crypto";
import {
  computeActorKey,
  AdmissionRateLimiter,
  type AdmissionResponse,
  type LocalD1Ledger
} from "@soirepo/intake";
import {
  CallbackTokenManager,
  type FakeTelegramTransport
} from "@soirepo/notifications";
import {
  computeAnalysisKey,
  computeScopeId,
  computeTargetKey,
  GitHubSourceClient,
  parseGitHubSkillInput,
  SourceError,
  type ParsedGitHubInput
} from "@soirepo/source";
import {
  extractUrlAndFocus,
  parseTelegramMessage,
  type TelegramUpdate
} from "./telegram/index.js";

export { extractUrlAndFocus, parseTelegramMessage, type TelegramUpdate } from "./telegram/index.js";
export { createGatewayFetchHandler, type InternalAuthConfig } from "./http.js";

export interface ResolvedGitHubTarget {
  repository_id: string;
  repository: string;
  visibility: "public" | "private";
  commit_sha: string;
  scope_path: string;
  license_spdx: string;
  snapshot_hash: string;
}

export type TargetResolver = (parsed: ParsedGitHubInput) => Promise<ResolvedGitHubTarget | null>;

export function createGitHubTargetResolver(client: GitHubSourceClient, domain_id = "public"): TargetResolver {
  return async (parsed) => {
    try {
      const result = await client.fetchSkillSnapshot(parsed, { domain_id });
      return result.target;
    } catch (error) {
      // Keep transport and upstream details out of Telegram responses. The
      // caller returns a generic no-admission failure and can retry separately.
      if (error instanceof SourceError) return null;
      return null;
    }
  };
}

export interface GatewayAnalysisProfile {
  policy_id: string;
  policy_version: string;
  engine_versions: Record<string, string>;
  reviewer_model_revision: string;
  prompt_version: string;
  schema_version: string;
}

export interface GatewayConfig {
  bot_id: string;
  bot_username?: string;
  webhook_secret: string;
  hmac_secret: string;
  contact_encryption_key: string;
  callback_secret?: string;
  github_webhook_secret: string;
  public_base_url: string;
  domain_id?: string;
  max_body_bytes?: number;
  watch_enabled?: boolean;
  video_enabled?: boolean;
  analysis_profile?: GatewayAnalysisProfile;
}

export class SoiRepoGateway {
  private readonly domainId: string;
  private readonly botUsername: string;
  private readonly contactKey: string;
  private readonly callbacks: CallbackTokenManager;
  private readonly pendingDeleteConfirmations = new Map<string, number>();
  private readonly statusTokens = new Map<
    string,
    { work_id: string; state: string; expires_at: number; public_verdict?: string }
  >();

  constructor(
    private readonly config: GatewayConfig,
    private readonly ledger: LocalD1Ledger,
    private readonly telegram: FakeTelegramTransport,
    private readonly targetResolver?: TargetResolver,
    private readonly admissionLimiter?: AdmissionRateLimiter
  ) {
    if (
      !config.contact_encryption_key ||
      config.contact_encryption_key.trim().length < 8 ||
      config.contact_encryption_key === config.hmac_secret
    ) {
      throw new Error("CONTACT_ENCRYPTION_KEY_REQUIRED_AND_DISTINCT");
    }
    this.domainId = config.domain_id ?? "public";
    this.botUsername = config.bot_username ?? "SoiRepoBot";
    this.contactKey = config.contact_encryption_key;
    this.callbacks = new CallbackTokenManager(config.callback_secret ?? config.hmac_secret);
  }

  getCallbackManager(): CallbackTokenManager {
    return this.callbacks;
  }

  issueStatusToken(work_id: string, state: string, ttlMs = 24 * 3600 * 1000, nowMs = Date.now()): string {
    const token = crypto.randomBytes(24).toString("base64url");
    this.statusTokens.set(token, { work_id, state, expires_at: nowMs + ttlMs });
    return token;
  }

  getStatus(token: string, nowMs = Date.now()): {
    http_status: 200 | 404;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  } {
    const headers = {
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow"
    };
    const entry = this.statusTokens.get(token);
    if (!entry || nowMs > entry.expires_at) {
      return { http_status: 404, headers, body: { error: "STATUS_TOKEN_NOT_FOUND" } };
    }
    // Minimal fields only: never expose contact, prompt, actor_key, or held evidence URL
    return {
      http_status: 200,
      headers,
      body: {
        work_id: entry.work_id,
        state: entry.state
      }
    };
  }

  verifyGitHubWebhook(rawBody: string, signatureHeader: string | undefined): {
    http_status: 200 | 401;
    valid: boolean;
  } {
    if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
      return { http_status: 401, valid: false };
    }
    const expected =
      "sha256=" +
      crypto.createHmac("sha256", this.config.github_webhook_secret).update(rawBody).digest("hex");
    const a = Buffer.from(signatureHeader);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { http_status: 401, valid: false };
    }
    return { http_status: 200, valid: true };
  }

  async handleTelegramWebhook(params: {
    secretHeader: string | undefined;
    rawBody: string;
    now?: Date;
  }): Promise<{ http_status: number; action: string; admission?: AdmissionResponse }> {
    // 1. Validate secret token & body size (02.1a)
    if (params.secretHeader !== this.config.webhook_secret) {
      return { http_status: 401, action: "unauthorized" };
    }
    if (Buffer.byteLength(params.rawBody, "utf8") > (this.config.max_body_bytes ?? 65536)) {
      return { http_status: 413, action: "payload_too_large" };
    }

    let update: TelegramUpdate;
    try {
      const parsedJson = JSON.parse(params.rawBody) as unknown;
      if (!parsedJson || typeof parsedJson !== "object" || typeof (parsedJson as TelegramUpdate).update_id !== "number") {
        return { http_status: 400, action: "invalid_update_schema" };
      }
      update = parsedJson as TelegramUpdate;
    } catch {
      return { http_status: 400, action: "invalid_json" };
    }

    // 2a. Inline search mode (02.1c): read-only search, NEVER reserves quota while typing
    if (update.inline_query !== undefined) {
      if (
        !update.inline_query ||
        typeof update.inline_query !== "object" ||
        typeof update.inline_query.id !== "string"
      ) {
        return { http_status: 400, action: "invalid_inline_query_schema" };
      }
      return { http_status: 200, action: "inline_search_read_only_zero_quota" };
    }

    // 2b. Callback query handling (02.1f): one-time signed token bound to actor + action + TTL
    if (update.callback_query !== undefined) {
      const cq = update.callback_query;
      if (
        !cq ||
        typeof cq !== "object" ||
        typeof cq.id !== "string" ||
        !cq.from ||
        typeof cq.from !== "object" ||
        typeof cq.from.id !== "number"
      ) {
        return { http_status: 400, action: "invalid_callback_query_schema" };
      }
      if (cq.from.is_bot || typeof cq.data !== "string" || !cq.data) {
        return { http_status: 200, action: "callback_ignored" };
      }
      const actorKey = computeActorKey(String(cq.from.id), this.config.hmac_secret);
      const colonIdx = cq.data.indexOf(":");
      const rawAction = colonIdx > 0 ? cq.data.slice(0, colonIdx) : "select_skill";
      if (!["select_skill", "cancel", "video", "appeal"].includes(rawAction)) {
        await this.telegram.answerCallbackQuery(cq.id, "Thao tác không được hỗ trợ.");
        return { http_status: 200, action: "callback_rejected:UNKNOWN_ACTION" };
      }
      const action = rawAction as "select_skill" | "cancel" | "video" | "appeal";
      const token = colonIdx > 0 ? cq.data.slice(colonIdx + 1) : cq.data;
      const verified = this.callbacks.verifyAndConsume(token, actorKey, action, (params.now ?? new Date()).getTime());
      if (!verified.ok) {
        await this.telegram.answerCallbackQuery(cq.id, `Token không hợp lệ hoặc đã dùng (${verified.reason}).`);
        return { http_status: 200, action: `callback_rejected:${verified.reason}` };
      }
      if (action === "cancel") {
        const res = this.ledger.cancelActorSubscription({
          domain_id: this.domainId,
          work_id: verified.payload.target_ref,
          actor_key: actorKey,
          now: params.now
        });
        await this.telegram.answerCallbackQuery(
          cq.id,
          res.work_canceled ? "Đã hủy yêu cầu và hoàn lượt." : "Đã dừng nhận thông báo cho yêu cầu này."
        );
        return { http_status: 200, action: "callback_cancel_processed" };
      }
      if (action === "video") {
        if (!this.config.video_enabled) {
          await this.telegram.answerCallbackQuery(cq.id, "Chưa bật cho dự án này.");
          return { http_status: 200, action: "callback_video_disabled" };
        }
        if (!this.ledger.hasActiveConsent(this.domainId, actorKey, "review")) {
          await this.telegram.answerCallbackQuery(cq.id, "Vui lòng đồng ý điều khoản trong DM trước khi tạo video.");
          return { http_status: 200, action: "callback_video_consent_required" };
        }
        await this.telegram.answerCallbackQuery(cq.id, `Đã ghi nhận ý định tạo video 60s cho ${verified.payload.target_ref}.`);
        return { http_status: 200, action: "callback_video_queued" };
      }
      await this.telegram.answerCallbackQuery(cq.id, `Đã xác nhận thao tác ${action}.`);
      return { http_status: 200, action: `callback_ok:${action}` };
    }

    // 2c. Guest Mode (02.1c, T10): durable D1-deduplicated single answerGuestQuery, deep link to DM if no consent
    if (update.guest_message !== undefined) {
      const gm = update.guest_message;
      if (
        !gm ||
        typeof gm !== "object" ||
        typeof gm.guest_query_id !== "string" ||
        !gm.guest_query_id.trim() ||
        typeof gm.text !== "string"
      ) {
        return { http_status: 400, action: "invalid_guest_message_schema" };
      }
      const nowGuest = params.now ?? new Date();
      const guestEventId = `${this.config.bot_id}:guest:${gm.guest_query_id}`;
      const inserted = this.ledger.db
        .prepare(
          `INSERT OR IGNORE INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at)
           VALUES (?, 'telegram', ?, ?, ?, ?, 200, 'choice', '{}', ?)`
        )
        .run(
          this.domainId,
          guestEventId,
          crypto.createHash("sha256").update(gm.guest_query_id).digest("hex"),
          nowGuest.toISOString(),
          `gst_${crypto.randomBytes(6).toString("hex")}`,
          new Date(nowGuest.getTime() + 24 * 3600 * 1000).toISOString()
        );
      if (inserted.changes === 0) {
        return { http_status: 200, action: "guest_replay_ignored" };
      }
      const actorKey = gm.from_id
        ? computeActorKey(String(gm.from_id), this.config.hmac_secret)
        : null;
      if (!actorKey || !this.ledger.hasActiveConsent(this.domainId, actorKey, "review")) {
        await this.telegram.answerGuestQuery(
          gm.guest_query_id,
          `Vui lòng mở DM với @${this.botUsername} để đồng ý điều khoản trước khi quét: https://t.me/${this.botUsername}?start=consent`
        );
        return { http_status: 200, action: "guest_consent_required" };
      }
      await this.telegram.answerGuestQuery(
        gm.guest_query_id,
        `Trạng thái công khai có sẵn tại ${this.config.public_base_url}/queue`
      );
      return { http_status: 200, action: "guest_answered_once" };
    }

    const msg = update.message;
    if (!msg) return { http_status: 200, action: "ignored_non_message" };
    if (
      typeof msg !== "object" ||
      !msg.chat ||
      typeof msg.chat.id !== "number" ||
      typeof msg.chat.type !== "string"
    ) {
      return { http_status: 400, action: "invalid_message_schema" };
    }

    // 3. Block bots, channels, anonymous senders, and sender_chat without real individual actor (02.1e)
    if (msg.chat.type === "channel" || msg.sender_chat || !msg.from || msg.from.is_bot) {
      return { http_status: 200, action: "blocked_non_individual_sender" };
    }

    // Never pick up forwarded messages or replied-to messages of other users (02.1b)
    if (msg.forward_origin) {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        "Vui lòng dán trực tiếp đường dẫn GitHub thay vì chuyển tiếp tin nhắn.",
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: "rejected_forward" };
    }

    const parsedMsg = parseTelegramMessage(msg, this.botUsername);
    const actorKey = computeActorKey(String(msg.from.id), this.config.hmac_secret);
    const now = params.now ?? new Date();

    // 4. Built-in privacy / control / operational commands (02.1f table)
    if (parsedMsg.command === "start" || parsedMsg.command === "privacy" || parsedMsg.command === "help") {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `SoiRepo đánh giá tĩnh AI Agent Skills từ GitHub công khai. Xem chính sách tại ${this.config.public_base_url}/privacy. Dùng /consent để đồng ý, /revoke để rút lại, /delete để xóa dữ liệu.`,
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: "help_or_privacy" };
    }

    if (parsedMsg.command === "consent") {
      if (msg.chat.type !== "private") {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          `Vui lòng xác nhận đồng ý trong DM riêng: https://t.me/${this.botUsername}?start=consent`,
          undefined,
          msg.message_thread_id
        );
        return { http_status: 200, action: "consent_dm_required" };
      }
      const res = this.ledger.ensureActorConsent({
        domain_id: this.domainId,
        actor_key: actorKey,
        purpose: "review",
        now
      });
      await this.telegram.sendMessage(
        String(msg.chat.id),
        res.allowed ? "Đã ghi nhận đồng ý xử lý đánh giá skill." : "Tài khoản đã yêu cầu xóa dữ liệu."
      );
      return { http_status: 200, action: res.allowed ? "consent_granted" : "consent_blocked_tombstone" };
    }

    if (parsedMsg.command === "revoke") {
      if (msg.chat.type !== "private") {
        await this.telegram.sendMessage(String(msg.chat.id), "Vui lòng thực hiện /revoke trong DM riêng.");
        return { http_status: 200, action: "revoke_dm_required" };
      }
      this.ledger.revokeConsent(this.domainId, actorKey, "review", now);
      this.ledger.revokeConsent(this.domainId, actorKey, "watch", now);
      this.ledger.revokeConsent(this.domainId, actorKey, "video", now);
      await this.telegram.sendMessage(String(msg.chat.id), "Đã thu hồi quyền xử lý cho tài khoản của bạn.");
      return { http_status: 200, action: "consent_revoked" };
    }

    if (parsedMsg.command === "delete") {
      if (msg.chat.type !== "private") {
        await this.telegram.sendMessage(String(msg.chat.id), "Vui lòng thực hiện /delete trong DM riêng.");
        return { http_status: 200, action: "delete_dm_required" };
      }
      const nowMs = now.getTime();
      for (const [key, exp] of this.pendingDeleteConfirmations.entries()) {
        if (exp <= nowMs) this.pendingDeleteConfirmations.delete(key);
      }
      const arg = parsedMsg.args.trim().toLowerCase();
      if (arg === "" || arg === "prompt") {
        this.pendingDeleteConfirmations.set(actorKey, nowMs + 10 * 60 * 1000);
        await this.telegram.sendMessage(
          String(msg.chat.id),
          "Xác nhận xóa toàn bộ liên kết, watch và ghi tombstone bằng lệnh `/delete confirm` trong vòng 10 phút."
        );
        return { http_status: 200, action: "delete_confirmation_requested" };
      }
      if (arg !== "confirm") {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          "Cú pháp không hợp lệ. Gửi `/delete` để nhận hướng dẫn rồi xác nhận bằng `/delete confirm`."
        );
        return { http_status: 200, action: "delete_usage" };
      }
      const pendingExp = this.pendingDeleteConfirmations.get(actorKey);
      if (!pendingExp || pendingExp <= nowMs) {
        this.pendingDeleteConfirmations.set(actorKey, nowMs + 10 * 60 * 1000);
        await this.telegram.sendMessage(
          String(msg.chat.id),
          "Vui lòng xác nhận lại: gửi `/delete confirm` trong vòng 10 phút để hoàn tất xóa dữ liệu."
        );
        return { http_status: 200, action: "delete_confirmation_required" };
      }
      this.pendingDeleteConfirmations.delete(actorKey);
      this.ledger.deleteActorWithTombstone(this.domainId, actorKey, "telegram_delete", now);
      await this.telegram.sendMessage(String(msg.chat.id), "Đã xóa liên kết tài khoản, hủy watch và ghi tombstone.");
      return { http_status: 200, action: "actor_deleted" };
    }

    if (parsedMsg.command === "quota") {
      if (msg.chat.type !== "private") {
        await this.telegram.sendMessage(String(msg.chat.id), "Số dư lượt cá nhân chỉ hiển thị trong DM riêng.");
        return { http_status: 200, action: "quota_dm_only" };
      }
      const q = this.ledger.getQuotaStatus(this.domainId, actorKey, now);
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `Hạn mức ngày ${q.utc_day} (UTC): Review còn ${q.review_remaining}/${q.review_limit}, Video còn ${q.video_remaining}/${q.video_limit}.`
      );
      return { http_status: 200, action: "quota_reported" };
    }

    if (parsedMsg.command === "status") {
      const workId = parsedMsg.args.split(/\s+/)[0];
      if (!workId) {
        await this.telegram.sendMessage(String(msg.chat.id), "Dùng `/status <work_id>` để kiểm tra trạng thái.");
        return { http_status: 200, action: "status_usage" };
      }
      const actorKeys = this.ledger.getActorKeyGroup(this.domainId, actorKey);
      const placeholders = actorKeys.map(() => "?").join(",");
      const row = this.ledger.db
        .prepare(
          `SELECT w.state, w.result_report_id
           FROM works w
           WHERE w.domain_id = ? AND w.work_id = ?
             AND (
               w.initiator_actor_key IN (${placeholders})
               OR EXISTS (
                 SELECT 1 FROM subscriptions s
                 WHERE s.domain_id = w.domain_id AND s.work_id = w.work_id
                   AND s.actor_key IN (${placeholders}) AND s.state = 'active'
               )
             )`
        )
        .get(this.domainId, workId, ...actorKeys, ...actorKeys) as
        | { state: string; result_report_id: string | null }
        | undefined;
      if (!row) {
        await this.telegram.sendMessage(String(msg.chat.id), "Không tìm thấy công việc được phép xem.");
        return { http_status: 200, action: "status_not_found" };
      }
      const suffix =
        row.state === "ready" && row.result_report_id
          ? ` · Báo cáo: ${this.config.public_base_url}/r/${row.result_report_id}`
          : "";
      await this.telegram.sendMessage(String(msg.chat.id), `Trạng thái ${workId}: ${row.state}${suffix}`);
      return { http_status: 200, action: "status_reported" };
    }

    if (parsedMsg.command === "cancel") {
      const workId = parsedMsg.args.split(/\s+/)[0];
      if (!workId) {
        await this.telegram.sendMessage(String(msg.chat.id), "Dùng `/cancel <work_id>` để hủy đăng ký của bạn.");
        return { http_status: 200, action: "cancel_usage" };
      }
      const res = this.ledger.cancelActorSubscription({
        domain_id: this.domainId,
        work_id: workId,
        actor_key: actorKey,
        now
      });
      await this.telegram.sendMessage(
        String(msg.chat.id),
        res.work_canceled
          ? `Đã hủy ${workId} và hoàn lượt.`
          : `Đã dừng nhận thông báo cho ${workId}.`
      );
      return { http_status: 200, action: res.work_canceled ? "work_canceled" : "subscription_canceled" };
    }

    if (parsedMsg.command === "license" || parsedMsg.command === "compare") {
      const args = parsedMsg.args.split(/\s+/).filter(Boolean);
      if (parsedMsg.command === "license") {
        const target = args[0];
        const row = target
          ? (this.ledger.db
              .prepare("SELECT repository, commit_sha, license_state FROM targets WHERE domain_id = ? AND (repository = ? OR scope_id = ?) ORDER BY created_at DESC LIMIT 1")
              .get(this.domainId, target, target) as { repository: string; commit_sha: string; license_state: string } | undefined)
          : undefined;
        await this.telegram.sendMessage(
          String(msg.chat.id),
          row
            ? `License ghi nhận cho ${row.repository}@${row.commit_sha.slice(0, 8)}: ${row.license_state}.`
            : "Chưa có dữ liệu cache cho mục tiêu này. Gửi URL để xác nhận review mới (tính 1 lượt nếu chưa có cache)."
        );
        return { http_status: 200, action: row ? "license_cache_hit" : "license_cache_miss" };
      }
      await this.telegram.sendMessage(
        String(msg.chat.id),
        args.length >= 2
          ? `So sánh ${args[0]} với ${args[1]}: nếu thiếu báo cáo của một trong hai commit, hệ thống sẽ báo chi phí lượt trước khi tạo review mới.`
          : "Dùng `/compare <report_or_sha_1> <report_or_sha_2>` để so hai commit đã có."
      );
      return { http_status: 200, action: "compare_checked" };
    }

    if (parsedMsg.command === "appeal" || parsedMsg.command === "remove") {
      if (msg.chat.type !== "private") {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          `Không gửi chứng cứ trong nhóm. Vui lòng mở DM với @${this.botUsername} hoặc dùng biểu mẫu tại ${this.config.public_base_url}/policy/rights-v1.`
        );
        return { http_status: 200, action: "ticket_dm_required" };
      }
      const [reportId, ...restSummary] = parsedMsg.args.split(/\s+/).filter(Boolean);
      const tkt = this.ledger.createTicket({
        domain_id: this.domainId,
        ticket_type: parsedMsg.command === "remove" ? "takedown" : "appeal",
        actor_ref: actorKey,
        report_id: reportId,
        summary: restSummary.join(" ") || `Telegram ${parsedMsg.command} request`,
        now
      });
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `Đã mở phiếu riêng ${tkt.ticket_id} (trạng thái: ${tkt.state}, mục tiêu phản hồi trước ${tkt.sla_due_at}).`
      );
      return { http_status: 200, action: `ticket_created:${tkt.ticket_id}` };
    }

    if (parsedMsg.command === "watch" || parsedMsg.command === "unwatch" || parsedMsg.command === "watches") {
      if (!this.config.watch_enabled) {
        await this.telegram.sendMessage(String(msg.chat.id), "Chưa bật cho dự án này.");
        return { http_status: 200, action: "feature_disabled_no_quota" };
      }
      if (msg.chat.type !== "private") {
        await this.telegram.sendMessage(String(msg.chat.id), "Tính năng /watch chỉ thực hiện trong DM riêng.");
        return { http_status: 200, action: "watch_dm_required" };
      }
      if (parsedMsg.command === "watches") {
        const rows = this.ledger.db
          .prepare("SELECT scope_id, repository FROM watches WHERE domain_id = ? AND actor_key = ? AND state = 'active'")
          .all(this.domainId, actorKey) as Array<{ scope_id: string; repository: string }>;
        await this.telegram.sendMessage(
          String(msg.chat.id),
          rows.length === 0
            ? "Bạn chưa theo dõi mục tiêu nào."
            : `Đang theo dõi (${rows.length}): ${rows.map((r) => `${r.repository} (${r.scope_id})`).join(", ")}`
        );
        return { http_status: 200, action: "watches_listed" };
      }
      const scopeArg = parsedMsg.args.split(/\s+/)[0];
      if (!scopeArg) {
        await this.telegram.sendMessage(String(msg.chat.id), `Dùng /${parsedMsg.command} <scope_id>.`);
        return { http_status: 200, action: "watch_usage" };
      }
      if (parsedMsg.command === "unwatch") {
        this.ledger.db
          .prepare("UPDATE watches SET state = 'unwatched', updated_at = ? WHERE domain_id = ? AND actor_key = ? AND scope_id = ?")
          .run(now.toISOString(), this.domainId, actorKey, scopeArg);
        await this.telegram.sendMessage(String(msg.chat.id), `Đã ngừng theo dõi ${scopeArg}.`);
        return { http_status: 200, action: "unwatched" };
      }
      const watchConsent = this.ledger.ensureActorConsent({
        domain_id: this.domainId,
        actor_key: actorKey,
        purpose: "watch",
        now
      });
      if (!watchConsent.allowed) {
        await this.telegram.sendMessage(String(msg.chat.id), "Tài khoản đã yêu cầu xóa dữ liệu; không thể bật theo dõi.");
        return { http_status: 200, action: "watch_blocked_tombstone" };
      }
      this.ledger.db
        .prepare(
          `INSERT INTO watches (watch_id, domain_id, actor_key, scope_id, repository_id, repository, prefs_json, has_app_webhook, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)
           ON CONFLICT(domain_id, actor_key, scope_id)
           DO UPDATE SET state = 'active', updated_at = excluded.updated_at`
        )
        .run(
          `w_${crypto.randomBytes(6).toString("hex")}`,
          this.domainId,
          actorKey,
          scopeArg,
          "0",
          parsedMsg.args.split(/\s+/)[1] ?? scopeArg,
          JSON.stringify({ new_commit: true, release: true, permission_increase: true, license_change: true, risk_downgrade: true }),
          now.toISOString(),
          now.toISOString()
        );
      await this.telegram.sendMessage(String(msg.chat.id), `Đã bật theo dõi cho ${scopeArg} (không trừ lượt review).`);
      return { http_status: 200, action: "watch_enabled" };
    }

    if (parsedMsg.command === "video") {
      if (!this.config.video_enabled) {
        await this.telegram.sendMessage(String(msg.chat.id), "Chưa bật cho dự án này.");
        return { http_status: 200, action: "feature_disabled_no_quota" };
      }
      if (!this.ledger.hasActiveConsent(this.domainId, actorKey, "review")) {
        await this.telegram.sendMessage(String(msg.chat.id), "Vui lòng nhắn /consent trong DM trước khi yêu cầu video.");
        return { http_status: 200, action: "consent_required" };
      }
      const reportId = parsedMsg.args.split(/\s+/)[0];
      if (!reportId) {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          "Dùng `/video <report_id> [vi|en]` (tối đa 1 video/ngày, chỉ giữ lượt video sau khi báo cáo review hợp lệ sẵn sàng)."
        );
        return { http_status: 200, action: "video_usage" };
      }
      const repRow = this.ledger.db
        .prepare("SELECT report_id, scope_id, verdict, is_complete, report_json FROM reports WHERE domain_id = ? AND report_id = ?")
        .get(this.domainId, reportId) as
        | { report_id: string; scope_id: string; verdict: string; is_complete: number; report_json: string }
        | undefined;
      if (!repRow || repRow.is_complete !== 1) {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          "Báo cáo chưa sẵn sàng hoặc chưa đầy đủ. Hệ thống ưu tiên review trước (cần xác nhận chi phí review nếu chưa quét) và chỉ trừ lượt video sau khi review hoàn tất."
        );
        return { http_status: 200, action: "video_deferred_until_review_ready" };
      }
      const rep = JSON.parse(repRow.report_json) as {
        license: { spdx: string };
        target: {
          type: "skill" | "repository" | "mcp" | "plugin" | "package" | "pull_request";
          repository_id?: string;
          repository?: string;
          path?: string;
          commit?: string;
          ecosystem?: string;
          canonical_name?: string;
          version?: string;
          digest?: string;
        };
      };
      const lang = parsedMsg.args.split(/\s+/)[1] === "en" ? "en" : "vi";
      const videoKey = `vk_${crypto.createHash("sha256").update(`${this.domainId}:${reportId}:${lang}`).digest("hex").slice(0, 20)}`;
      const repoId = rep.target.type === "package"
        ? `${rep.target.ecosystem}:${rep.target.canonical_name}`
        : (rep.target.repository_id ?? "0");
      const repoName = rep.target.type === "package"
        ? `${rep.target.ecosystem}/${rep.target.canonical_name}`
        : (rep.target.repository ?? "unknown/unknown");
      const commitSha = rep.target.type === "package"
        ? (rep.target.digest ?? "0".repeat(40))
        : (rep.target.commit ?? "0".repeat(40));
      const scopePath = rep.target.type === "package"
        ? (rep.target.version ?? "0.0.0")
        : (rep.target.path ?? ".");
      const videoTargetKey = computeTargetKey(repRow.scope_id, commitSha);
      const videoAdmission = this.ledger.admitSubmission({
        domain_id: this.domainId,
        channel: "telegram",
        event_id: `${this.config.bot_id}:video:${update.update_id}`,
        actor_key: actorKey,
        target_key: videoTargetKey,
        scope_id: repRow.scope_id,
        analysis_key: `video:${videoKey}`,
        dedup_key: `video:${videoKey}`,
        repository_id: repoId,
        repository: repoName,
        target_kind: rep.target.type,
        scope_path: scopePath,
        commit_sha: commitSha,
        license_state: rep.license.spdx,
        quota_bucket: "video",
        work_kind: "video_render",
        now
      });
      if (videoAdmission.outcome === "denied") {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          `Không thể tạo video (${videoAdmission.reason ?? "denied"}).`,
          undefined,
          msg.message_thread_id
        );
        return { http_status: 200, action: `video_denied:${videoAdmission.reason ?? "denied"}`, admission: videoAdmission };
      }
      if (videoAdmission.outcome === "reserved") {
        this.ledger.db
          .prepare(
            `INSERT OR IGNORE INTO videos (domain_id, video_key, report_id, report_revision, language, aspect_ratio, renderer, state, created_at, updated_at)
             VALUES (?, ?, ?, 1, ?, '9:16', 'lumreels', 'requested', ?, ?)`
          )
          .run(this.domainId, videoKey, reportId, lang, now.toISOString(), now.toISOString());
      }
      await this.telegram.sendMessage(
        String(msg.chat.id),
        videoAdmission.outcome === "joined"
          ? `Đã tham gia yêu cầu video 60s (${lang}) đang xử lý cho ${reportId} (miễn lượt).`
          : `Đã ghi nhận yêu cầu video 60s (${lang}) cho ${reportId} (mã: ${videoKey}).`,
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: `video_requested:${videoKey}`, admission: videoAdmission };
    }

    // 5. Consent gate before admission (02.1d)
    if (!this.ledger.hasActiveConsent(this.domainId, actorKey, "review")) {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        "Chưa có xác nhận đồng ý. Vui lòng nhắn /consent trong DM với bot trước khi gửi URL.",
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: "consent_required" };
    }

    // 6. Local URL + focus extraction (NEVER forward Telegram text to LLM!)
    if (parsedMsg.promptLengthOutsideUrl > 500) {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        "Nội dung kèm URL vượt quá giới hạn 500 ký tự. Vui lòng rút gọn và gửi lại (không trừ lượt).",
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: "prompt_too_long" };
    }

    const { url, focus } = parsedMsg;
    if (!url) {
      if (msg.reply_to_message?.text) {
        await this.telegram.sendMessage(
          String(msg.chat.id),
          "Vui lòng dán trực tiếp URL GitHub vào tin nhắn của bạn thay vì reply tin nhắn khác.",
          undefined,
          msg.message_thread_id
        );
        return { http_status: 200, action: "reply_url_not_harvested" };
      }
      return { http_status: 200, action: "no_url" };
    }

    let parsed;
    try {
      parsed = parseGitHubSkillInput(url);
    } catch (err) {
      const code = err instanceof SourceError ? err.code : "INVALID_URL";
      this.admissionLimiter?.markInvalid(actorKey, now.getTime());
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `URL không hợp lệ (${code}). Không trừ lượt.`,
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: `invalid_url:${code}` };
    }

    const limiterDecision = this.admissionLimiter?.check({
      actorKey,
      groupKey: msg.chat.type === "group" || msg.chat.type === "supergroup" ? computeActorKey(String(msg.chat.id), this.config.hmac_secret, "group-v1") : undefined,
      sourceKey: parsed.repository,
      now: now.getTime()
    });
    if (limiterDecision && !limiterDecision.allowed) {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `Tạm thời chưa thể tiếp nhận (${limiterDecision.reason}). Vui lòng thử lại sau.`,
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: `rate_limited:${limiterDecision.reason}` };
    }

    if (!this.targetResolver) {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        "Chưa cấu hình bộ phân giải GitHub API để chốt commit SHA. Không trừ lượt.",
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: "target_resolution_unavailable" };
    }

    const resolved = await this.targetResolver(parsed);
    if (!resolved || resolved.visibility !== "public" || !/^[a-f0-9]{40}$/.test(resolved.commit_sha)) {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        "Không thể xác minh repository công khai hoặc chốt commit SHA. Không trừ lượt.",
        undefined,
        msg.message_thread_id
      );
      return { http_status: 200, action: "target_resolution_failed" };
    }

    const scope_id = computeScopeId({
      domain_id: this.domainId,
      provider: "github",
      repository_id: resolved.repository_id,
      kind: "skill",
      path: resolved.scope_path
    });
    const target_key = computeTargetKey(scope_id, resolved.commit_sha);
    const profile = this.config.analysis_profile ?? {
      policy_id: "skills-v1",
      policy_version: "1.0",
      engine_versions: {
        skillspector: "fixture:soirepo-fixture-v1",
        cisco: "fixture:soirepo-fixture-v1"
      },
      reviewer_model_revision: "fixture-reviewer-v1",
      prompt_version: "prompt-v1",
      schema_version: "1.0"
    };
    const analysis_key = computeAnalysisKey({
      domain_id: this.domainId,
      target_key,
      snapshot_hash: resolved.snapshot_hash,
      license_spdx: resolved.license_spdx,
      profile: "skill",
      policy_id: profile.policy_id,
      policy_version: profile.policy_version,
      engine_versions: profile.engine_versions,
      reviewer_model_revision: profile.reviewer_model_revision,
      prompt_version: profile.prompt_version,
      schema_version: profile.schema_version
    });
    const dedup_key = `${analysis_key}:${profile.policy_id}`;

    const admission = this.ledger.admitSubmission({
      domain_id: this.domainId,
      channel: "telegram",
      event_id: `${this.config.bot_id}:${update.update_id}`,
      actor_key: actorKey,
      target_key,
      scope_id,
      analysis_key,
      dedup_key,
      repository_id: resolved.repository_id,
      repository: resolved.repository,
      scope_path: resolved.scope_path,
      commit_sha: resolved.commit_sha,
      license_state: resolved.license_spdx,
      focus,
      now
    });

    // Store encrypted delivery contact ONLY when work is actually queued/joined (never on denied/cache_hit)
    if (!admission.replayed && (admission.outcome === "reserved" || admission.outcome === "joined")) {
      const contactRef = this.ledger.storeEncryptedContact({
        domain_id: this.domainId,
        actor_key: actorKey,
        channel: "telegram",
        plaintextContact: JSON.stringify({
          chat_id: msg.chat.id,
          chat_type: msg.chat.type,
          ...(msg.message_thread_id !== undefined ? { message_thread_id: msg.message_thread_id } : {})
        }),
        encryptionKey: this.contactKey,
        ttlHours: 24,
        now
      });
      this.ledger.attachDeliveryRef(this.domainId, admission.request_id, actorKey, contactRef);
    }

    if (admission.outcome === "reserved" && admission.work_id) {
      this.admissionLimiter?.recordAccepted({
        actorKey,
        groupKey: msg.chat.type === "group" || msg.chat.type === "supergroup" ? computeActorKey(String(msg.chat.id), this.config.hmac_secret, "group-v1") : undefined,
        sourceKey: resolved.repository,
        now: now.getTime()
      });
      const token = this.issueStatusToken(admission.work_id, "queued");
      const statusLink = `${this.config.public_base_url}/status/${token}`;
      const q = this.ledger.getQuotaStatus(this.domainId, actorKey, now);
      const dmQuotaNote = msg.chat.type === "private" ? ` · Còn ${q.review_remaining}/${q.review_limit} lượt hôm nay.` : "";
      const videoNote =
        parsedMsg.videoIntentRequested && this.config.video_enabled
          ? " · Đã ghi nhận ý định video (ưu tiên review trước)."
          : "";
      const reply = await this.telegram.sendWithRetryAfter(
        String(msg.chat.id),
        `Đã tiếp nhận ${resolved.repository} (${resolved.scope_path}@${resolved.commit_sha.slice(0, 8)})${dmQuotaNote}${videoNote} Theo dõi: ${statusLink}`,
        { messageThreadId: msg.message_thread_id }
      );
      if (reply.status === "unknown_timeout") {
        return { http_status: 200, action: "reserved_ack_timeout_recorded", admission };
      }
    } else if (admission.outcome === "denied") {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `Không thể tiếp nhận yêu cầu (${admission.reason ?? "denied"}).`,
        undefined,
        msg.message_thread_id
      );
    } else if (admission.outcome === "cache_hit") {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `Đã có báo cáo hợp lệ (miễn lượt): ${this.config.public_base_url}/r/${admission.report_id}`,
        undefined,
        msg.message_thread_id
      );
    } else if (admission.outcome === "joined") {
      await this.telegram.sendMessage(
        String(msg.chat.id),
        `Đang có lượt đánh giá cho cùng phiên bản này; đã đăng ký nhận kết quả (miễn lượt).`,
        undefined,
        msg.message_thread_id
      );
    }

    return { http_status: 200, action: `admitted:${admission.outcome}`, admission };
  }
}
