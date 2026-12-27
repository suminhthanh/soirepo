import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalSerialize,
  getTargetCommitOrDigest,
  hashCanonical,
  sha256Hex,
  validatePublicReport,
  type PublicReportV1,
  type TargetKind
} from "@soirepo/contracts";

export type AdmissionOutcome = "choice" | "cache_hit" | "joined" | "reserved" | "denied";
export type FocusKind = "network" | "secrets" | "filesystem" | "license" | "self_host" | "summary";
export type WorkKind =
  | "skill_scan"
  | "ai_review"
  | "publish"
  | "repo_scan"
  | "video_script"
  | "video_render"
  | "regen";

export const WORK_KIND_PRIORITY: Record<WorkKind, number> = {
  skill_scan: 1,
  ai_review: 2,
  publish: 3,
  repo_scan: 4,
  video_script: 5,
  video_render: 6,
  regen: 7
};

export interface AdmissionRequest {
  domain_id: string;
  channel: "telegram" | "cli" | "web";
  event_id: string;
  actor_key: string;
  target_key: string;
  scope_id: string;
  analysis_key: string;
  dedup_key: string;
  repository_id: string;
  repository: string;
  target_kind?: TargetKind;
  scope_path: string;
  commit_sha: string;
  base_commit?: string;
  package_digest?: string;
  license_state: string;
  quota_bucket?: "review" | "video";
  work_kind?: WorkKind;
  focus?: FocusKind;
  delivery_ref?: string;
  needs_scope_choice?: boolean;
  choices?: string[];
  now?: Date;
}

export interface AdmissionResponse {
  http_status: number;
  outcome: AdmissionOutcome;
  request_id: string;
  work_id?: string;
  report_id?: string;
  choices?: string[];
  reason?: string;
  replayed?: boolean;
}

export function computeActorKey(
  rawUserId: string,
  hmacSecret: string,
  keyVersion = "v1"
): string {
  const mac = crypto.createHmac("sha256", hmacSecret).update(`${keyVersion}:${rawUserId}`).digest("hex");
  return `${keyVersion}_${mac.slice(0, 32)}`;
}

export function encryptContact(
  plaintext: string,
  keyHex32Bytes: string,
  keyVersion = "k1"
): { ciphertext: string; key_version: string } {
  const key = Buffer.from(sha256Hex(keyHex32Bytes), "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: `${iv.toString("hex")}.${tag.toString("hex")}.${encrypted.toString("hex")}`,
    key_version: keyVersion
  };
}

export function decryptContact(ciphertext: string, keyHex32Bytes: string): string {
  const [ivHex, tagHex, encHex] = ciphertext.split(".");
  if (!ivHex || !tagHex || !encHex) throw new Error("INVALID_CIPHERTEXT");
  const key = Buffer.from(sha256Hex(keyHex32Bytes), "hex");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]);
  return dec.toString("utf8");
}

export class LocalD1Ledger {
  public readonly db: DatabaseSync;
  public readonly dailyReviewLimit: number;
  public readonly maxActivePerActor: number;
  public readonly dailyVideoLimit: number;
  public readonly maxActiveVideoPerActor: number;
  public readonly maxSubscribersPerWork: number;
  private txDepth = 0;

  constructor(
    dbPath = ":memory:",
    options: {
      dailyReviewLimit?: number;
      maxActivePerActor?: number;
      dailyVideoLimit?: number;
      maxActiveVideoPerActor?: number;
      maxSubscribersPerWork?: number;
      migrationPath?: string;
    } = {}
  ) {
    this.db = new DatabaseSync(dbPath);
    this.dailyReviewLimit = options.dailyReviewLimit ?? 3;
    this.maxActivePerActor = options.maxActivePerActor ?? 1;
    this.dailyVideoLimit = options.dailyVideoLimit ?? 1;
    this.maxActiveVideoPerActor = options.maxActiveVideoPerActor ?? 1;
    this.maxSubscribersPerWork = options.maxSubscribersPerWork ?? 250;
    if (options.migrationPath) {
      const sql = fs.readFileSync(options.migrationPath, "utf8");
      this.db.exec(sql);
    } else {
      const migrationsDir = path.resolve(process.cwd(), "infra/d1/migrations");
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort();
      for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        this.db.exec(sql);
      }
    }
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  ensureActorConsent(params: {
    domain_id: string;
    actor_key: string;
    key_version?: string;
    purpose: "review" | "video" | "watch" | "public_report";
    version?: string;
    now?: Date;
  }): { allowed: boolean; reason?: string } {
    const nowIso = (params.now ?? new Date()).toISOString();
    const tomb = this.db
      .prepare("SELECT 1 FROM deletion_tombstones WHERE domain_id = ? AND actor_key = ?")
      .get(params.domain_id, params.actor_key);
    if (tomb) {
      return { allowed: false, reason: "ACTOR_DELETED_TOMBSTONE" };
    }

    this.transaction(() => {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO actors (domain_id, actor_key, key_version, created_at) VALUES (?, ?, ?, ?)"
        )
        .run(params.domain_id, params.actor_key, params.key_version ?? "v1", nowIso);
      this.db
        .prepare(
          `INSERT INTO consents (domain_id, actor_key, purpose, version, granted_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, NULL)
           ON CONFLICT(domain_id, actor_key, purpose)
           DO UPDATE SET version = excluded.version, granted_at = excluded.granted_at, revoked_at = NULL`
        )
        .run(params.domain_id, params.actor_key, params.purpose, params.version ?? "1.0", nowIso);
    });
    return { allowed: true };
  }

  hasActiveConsent(domain_id: string, actor_key: string, purpose: string): boolean {
    const tomb = this.db
      .prepare("SELECT 1 FROM deletion_tombstones WHERE domain_id = ? AND actor_key = ?")
      .get(domain_id, actor_key);
    if (tomb) return false;
    const row = this.db
      .prepare(
        "SELECT 1 FROM consents WHERE domain_id = ? AND actor_key = ? AND purpose = ? AND revoked_at IS NULL"
      )
      .get(domain_id, actor_key, purpose);
    return Boolean(row);
  }

  private fenceActorWorkOnWithdrawal(domain_id: string, actor_key: string, now: Date, purgeAllSubscriptions: boolean): void {
    const nowIso = now.toISOString();
    const actorKeys = this.getActorKeyGroup(domain_id, actor_key);
    const placeholders = actorKeys.map(() => "?").join(",");

    const affectedWorks = this.db
      .prepare(
        `SELECT DISTINCT w.work_id, w.state, w.generation, w.initiator_actor_key
         FROM works w
         LEFT JOIN subscriptions s ON s.domain_id = w.domain_id AND s.work_id = w.work_id
         WHERE w.domain_id = ?
           AND w.state IN ('queued', 'running', 'retry_wait', 'validating')
           AND (
             w.initiator_actor_key IN (${placeholders})
             OR (s.actor_key IN (${placeholders}) AND s.state = 'active')
           )`
      )
      .all(domain_id, ...actorKeys, ...actorKeys) as Array<{
      work_id: string;
      state: string;
      generation: number;
      initiator_actor_key: string;
    }>;

    const targetSubState = purgeAllSubscriptions ? "purged" : "canceled";
    this.db
      .prepare(
        `UPDATE subscriptions
         SET state = ?, delivery_ref = NULL
         WHERE domain_id = ? AND actor_key IN (${placeholders}) AND state = 'active'`
      )
      .run(targetSubState, domain_id, ...actorKeys);

    for (const w of affectedWorks) {
      const rem = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM subscriptions WHERE work_id = ? AND state = 'active'")
        .get(w.work_id) as { cnt: number };
      const actorIsInitiator = actorKeys.includes(w.initiator_actor_key);

      if (w.state === "queued" && (rem.cnt === 0 || actorIsInitiator)) {
        const res = this.db
          .prepare(
            "UPDATE works SET state = 'canceled', cancel_requested = 1, generation = generation + 1, updated_at = ? WHERE work_id = ? AND state = 'queued' AND generation = ?"
          )
          .run(nowIso, w.work_id, w.generation);
        if (res.changes === 1) {
          this.db
            .prepare("UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'")
            .run(nowIso, w.work_id);
        }
      } else if ((w.state === "running" || w.state === "retry_wait" || w.state === "validating") && rem.cnt === 0) {
        this.db
          .prepare("UPDATE works SET cancel_requested = 1, updated_at = ? WHERE work_id = ?")
          .run(nowIso, w.work_id);
      }
    }
  }

  revokeConsent(domain_id: string, actor_key: string, purpose: string, now = new Date()): void {
    const nowIso = now.toISOString();
    this.transaction(() => {
      const actorKeys = this.getActorKeyGroup(domain_id, actor_key);
      const placeholders = actorKeys.map(() => "?").join(",");
      this.db
        .prepare(
          `UPDATE consents SET revoked_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders}) AND purpose = ?`
        )
        .run(nowIso, domain_id, ...actorKeys, purpose);
      if (purpose === "review" || purpose === "video") {
        this.fenceActorWorkOnWithdrawal(domain_id, actor_key, now, false);
      }
      if (purpose === "watch") {
        this.db
          .prepare(
            `UPDATE watches SET state = 'revoked', updated_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders}) AND state = 'active'`
          )
          .run(nowIso, domain_id, ...actorKeys);
      }
    });
  }

  deleteActorWithTombstone(domain_id: string, actor_key: string, reason = "user_delete", now = new Date()): void {
    const nowIso = now.toISOString();
    this.transaction(() => {
      const actorKeys = this.getActorKeyGroup(domain_id, actor_key);
      const placeholders = actorKeys.map(() => "?").join(",");
      for (const k of actorKeys) {
        this.db
          .prepare(
            "INSERT OR REPLACE INTO deletion_tombstones (domain_id, actor_key, deleted_at, reason) VALUES (?, ?, ?, ?)"
          )
          .run(domain_id, k, nowIso, reason);
      }
      this.db
        .prepare(`UPDATE actors SET deleted_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders})`)
        .run(nowIso, domain_id, ...actorKeys);
      this.db
        .prepare(`UPDATE consents SET revoked_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders}) AND revoked_at IS NULL`)
        .run(nowIso, domain_id, ...actorKeys);
      this.db
        .prepare(`UPDATE contacts SET ciphertext = '', purged_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders})`)
        .run(nowIso, domain_id, ...actorKeys);
      // Fence queued & running work before purging subscriptions so workers receive 410 and stop
      this.fenceActorWorkOnWithdrawal(domain_id, actor_key, now, true);
      this.db
        .prepare(`UPDATE subscriptions SET state = 'purged', delivery_ref = NULL WHERE domain_id = ? AND actor_key IN (${placeholders})`)
        .run(domain_id, ...actorKeys);
      // Cascade deletion to active watches & pending video deliveries (R3d)
      this.db
        .prepare(`UPDATE watches SET state = 'revoked', updated_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders}) AND state = 'active'`)
        .run(nowIso, domain_id, ...actorKeys);
      this.db
        .prepare(`UPDATE video_deliveries SET state = 'withdrawn', chat_ref = '', updated_at = ? WHERE domain_id = ? AND actor_key IN (${placeholders}) AND state IN ('pending', 'retry_wait')`)
        .run(nowIso, domain_id, ...actorKeys);
    });
  }

  /**
   * 02.3e: Pseudonym key rotation dual-read mapping so rotating HMAC keys mid-day
   * never resets an actor's daily quota.
   */
  registerActorKeyRotation(domain_id: string, primary_actor_key: string, legacy_actor_key: string, now = new Date()): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO actor_key_aliases (domain_id, primary_actor_key, legacy_actor_key, rotated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(domain_id, primary_actor_key, legacy_actor_key, now.toISOString());
  }

  getActorKeyGroup(domain_id: string, actor_key: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT primary_actor_key, legacy_actor_key FROM actor_key_aliases
         WHERE domain_id = ? AND (primary_actor_key = ? OR legacy_actor_key = ?)`
      )
      .all(domain_id, actor_key, actor_key) as Array<{ primary_actor_key: string; legacy_actor_key: string }>;
    const set = new Set<string>([actor_key]);
    for (const r of rows) {
      set.add(r.primary_actor_key);
      set.add(r.legacy_actor_key);
    }
    return [...set];
  }

  storeEncryptedContact(params: {
    domain_id: string;
    actor_key: string;
    channel: string;
    plaintextContact: string;
    encryptionKey: string;
    keyVersion?: string;
    ttlHours?: number;
    now?: Date;
  }): string {
    const now = params.now ?? new Date();
    const contact_id = `cnt_${crypto.randomBytes(8).toString("hex")}`;
    const enc = encryptContact(params.plaintextContact, params.encryptionKey, params.keyVersion ?? "k1");
    const expiresAt = new Date(now.getTime() + (params.ttlHours ?? 24) * 3600 * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO contacts (contact_id, domain_id, actor_key, channel, ciphertext, key_version, created_at, expires_at, purged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(contact_id, params.domain_id, params.actor_key, params.channel, enc.ciphertext, enc.key_version, now.toISOString(), expiresAt);
    return contact_id;
  }

  recordFailureCooldown(params: {
    domain_id: string;
    analysis_key: string;
    error_kind: "transient" | "structural";
    reason_code: string;
    cooldownMinutes?: number;
    now?: Date;
  }): void {
    const now = params.now ?? new Date();
    const cooldownMs =
      params.error_kind === "structural"
        ? 365 * 24 * 3600 * 1000
        : (params.cooldownMinutes ?? 5) * 60 * 1000;
    const until = new Date(now.getTime() + cooldownMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO failure_cooldowns (domain_id, analysis_key, error_kind, reason_code, cooldown_until, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain_id, analysis_key)
         DO UPDATE SET error_kind = excluded.error_kind, reason_code = excluded.reason_code, cooldown_until = excluded.cooldown_until, recorded_at = excluded.recorded_at`
      )
      .run(params.domain_id, params.analysis_key, params.error_kind, params.reason_code, until, now.toISOString());
  }

  getQuotaStatus(domain_id: string, actor_key: string, now = new Date()): {
    utc_day: string;
    review_used: number;
    review_limit: number;
    review_remaining: number;
    video_used: number;
    video_limit: number;
    video_remaining: number;
  } {
    const utc_day = now.toISOString().slice(0, 10);
    const keys = this.getActorKeyGroup(domain_id, actor_key);
    const placeholders = keys.map(() => "?").join(",");
    const reviewRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM quota_events
         WHERE domain_id = ? AND actor_key IN (${placeholders}) AND utc_day = ? AND bucket = 'review' AND status IN ('reserved', 'consumed')`
      )
      .get(domain_id, ...keys, utc_day) as { cnt: number };
    const videoRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM quota_events
         WHERE domain_id = ? AND actor_key IN (${placeholders}) AND utc_day = ? AND bucket = 'video' AND status IN ('reserved', 'consumed')`
      )
      .get(domain_id, ...keys, utc_day) as { cnt: number };
    return {
      utc_day,
      review_used: reviewRow.cnt,
      review_limit: this.dailyReviewLimit,
      review_remaining: Math.max(0, this.dailyReviewLimit - reviewRow.cnt),
      video_used: videoRow.cnt,
      video_limit: this.dailyVideoLimit,
      video_remaining: Math.max(0, this.dailyVideoLimit - videoRow.cnt)
    };
  }

  createMultiSkillPlan(params: {
    domain_id: string;
    actor_key: string;
    repository_id: string;
    repository: string;
    commit_sha: string;
    selected_paths: string[];
    now?: Date;
  }): { plan_id: string; total_cost_estimate: number; remaining_today: number } {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const plan_id = `msp_${crypto.randomBytes(8).toString("hex")}`;
    const quota = this.getQuotaStatus(params.domain_id, params.actor_key, now);
    this.db
      .prepare(
        `INSERT INTO multi_skill_plans (plan_id, domain_id, actor_key, repository_id, repository, commit_sha, selected_paths_json, next_index, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`
      )
      .run(
        plan_id,
        params.domain_id,
        params.actor_key,
        params.repository_id,
        params.repository,
        params.commit_sha,
        JSON.stringify(params.selected_paths),
        nowIso,
        nowIso
      );
    return {
      plan_id,
      total_cost_estimate: params.selected_paths.length,
      remaining_today: quota.review_remaining
    };
  }

  attachDeliveryRef(domain_id: string, request_id: string, actor_key: string, delivery_ref: string): void {
    this.db
      .prepare(
        "UPDATE subscriptions SET delivery_ref = ? WHERE domain_id = ? AND request_id = ? AND actor_key = ? AND state = 'active'"
      )
      .run(delivery_ref, domain_id, request_id, actor_key);
  }

  advanceMultiSkillPlan(params: {
    plan_id: string;
    domain_id: string;
    buildAdmission: (scopePath: string, index: number) => AdmissionRequest;
    now?: Date;
  }): { done: boolean; paused_for_quota?: boolean; path?: string; admission?: AdmissionResponse } {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT selected_paths_json, next_index, state FROM multi_skill_plans WHERE plan_id = ? AND domain_id = ?"
        )
        .get(params.plan_id, params.domain_id) as
        | { selected_paths_json: string; next_index: number; state: string }
        | undefined;
      if (!row || row.state !== "active") return { done: true };
      const paths = JSON.parse(row.selected_paths_json) as string[];
      if (row.next_index >= paths.length) {
        this.db
          .prepare(
            "UPDATE multi_skill_plans SET state = 'completed', updated_at = ? WHERE plan_id = ? AND domain_id = ? AND next_index = ? AND state = 'active'"
          )
          .run(nowIso, params.plan_id, params.domain_id, row.next_index);
        return { done: true };
      }
      const nextPath = paths[row.next_index]!;
      const req = params.buildAdmission(nextPath, row.next_index);
      const admission = this.admitSubmission({ ...req, now });
      if (
        admission.outcome === "denied" &&
        (admission.reason === "DAILY_QUOTA_EXCEEDED" || admission.reason === "ACTIVE_REVIEW_LIMIT_EXCEEDED")
      ) {
        // Do NOT auto-carry excess into the next UTC day (02.3b)
        if (admission.reason === "DAILY_QUOTA_EXCEEDED") {
          this.db
            .prepare(
              "UPDATE multi_skill_plans SET state = 'quota_paused', updated_at = ? WHERE plan_id = ? AND domain_id = ? AND next_index = ? AND state = 'active'"
            )
            .run(nowIso, params.plan_id, params.domain_id, row.next_index);
        }
        return { done: false, paused_for_quota: true, path: nextPath, admission };
      }
      const nextIdx = row.next_index + 1;
      const nextState = nextIdx >= paths.length ? "completed" : "active";
      const cas = this.db
        .prepare(
          "UPDATE multi_skill_plans SET next_index = ?, state = ?, updated_at = ? WHERE plan_id = ? AND domain_id = ? AND next_index = ? AND state = 'active'"
        )
        .run(nextIdx, nextState, nowIso, params.plan_id, params.domain_id, row.next_index);
      if (cas.changes !== 1) {
        throw new Error("MULTI_SKILL_PLAN_CONCURRENT_CONFLICT");
      }
      return { done: nextState === "completed", path: nextPath, admission };
    });
  }

  addSuppression(params: {
    domain_id: string;
    target_type: "scope" | "report" | "repository";
    target_value: string;
    reason_code: string;
    now?: Date;
  }): void {
    const id = `sup_${crypto.randomBytes(6).toString("hex")}`;
    this.db
      .prepare(
        `INSERT INTO suppressions (suppression_id, domain_id, target_type, target_value, reason_code, active, recorded_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      )
      .run(id, params.domain_id, params.target_type, params.target_value, params.reason_code, (params.now ?? new Date()).toISOString());
  }

  isSuppressed(domain_id: string, scope_id: string, repository: string, report_id?: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM suppressions
         WHERE domain_id = ? AND active = 1
           AND ((target_type = 'scope' AND target_value = ?)
             OR (target_type = 'repository' AND target_value = ?)
             OR (target_type = 'report' AND target_value = ?))`
      )
      .get(domain_id, scope_id, repository, report_id ?? "__none__");
    return Boolean(row);
  }

  storeCanonicalReport(params: {
    domain_id: string;
    report: PublicReportV1;
    visibility?: "public" | "private" | "held" | "suppressed";
  }): { ok: true } | { ok: false; reason: string } {
    const check = validatePublicReport(params.report);
    if (!check.valid) {
      return { ok: false, reason: `INVALID_REPORT_SCHEMA:${check.errors.join(",")}` };
    }
    const isComplete = params.report.verdict !== "INCOMPLETE" && params.report.coverage.complete ? 1 : 0;
    const isCanonical = isComplete;
    const incomingDigest = sha256Hex(canonicalSerialize(params.report));

    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT domain_id, report_json FROM reports WHERE report_id = ?")
        .get(params.report.report_id) as { domain_id: string; report_json: string } | undefined;

      if (existing) {
        if (existing.domain_id !== params.domain_id) {
          return { ok: false as const, reason: "CROSS_DOMAIN_REPORT_ID_CONFLICT" };
        }
        const existingDigest = sha256Hex(canonicalSerialize(JSON.parse(existing.report_json)));
        if (existingDigest !== incomingDigest) {
          return { ok: false as const, reason: "REPORT_DIGEST_CONFLICT" };
        }
        return { ok: true as const };
      }

      if (isCanonical) {
        this.db
          .prepare(
            "UPDATE reports SET is_canonical = 0 WHERE domain_id = ? AND analysis_key = ? AND is_canonical = 1"
          )
          .run(params.domain_id, params.report.analysis_key ?? params.report.report_id);
      }

      this.db
        .prepare(
          `INSERT INTO reports
           (report_id, domain_id, scope_id, analysis_key, evidence_hash, policy_version, verdict, is_complete, is_canonical, visibility, report_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.report.report_id,
          params.domain_id,
          params.report.target.scope_id ?? "unknown",
          params.report.analysis_key ?? params.report.report_id,
          params.report.evidence_hash ?? "none",
          params.report.policy_version ?? "1.0",
          params.report.verdict,
          isComplete,
          isCanonical,
          params.visibility ?? "public",
          JSON.stringify(params.report),
          params.report.created_at
        );
      return { ok: true as const };
    });
  }

  admitSubmission(req: AdmissionRequest): AdmissionResponse {
    const now = req.now ?? new Date();
    const nowIso = now.toISOString();
    const utcDay = nowIso.slice(0, 10);
    const expiresAt = new Date(now.getTime() + 48 * 3600 * 1000).toISOString();
    const payloadHash = hashCanonical("admission-v1", {
      domain_id: req.domain_id,
      channel: req.channel,
      actor_key: req.actor_key,
      target_key: req.target_key,
      scope_id: req.scope_id,
      analysis_key: req.analysis_key,
      dedup_key: req.dedup_key,
      repository_id: req.repository_id,
      repository: req.repository,
      scope_path: req.scope_path,
      commit_sha: req.commit_sha,
      license_state: req.license_state,
      focus: req.focus ?? "summary",
      delivery_ref: req.delivery_ref ?? null,
      needs_scope_choice: Boolean(req.needs_scope_choice),
      choices: req.choices ?? []
    });

    return this.transaction(() => {
      // 1. Inbox replay check (T29)
      const existingInbox = this.db
        .prepare(
          "SELECT payload_hash, request_id, http_status, outcome, response_json FROM inbox WHERE domain_id = ? AND channel = ? AND event_id = ?"
        )
        .get(req.domain_id, req.channel, req.event_id) as
        | { payload_hash: string; request_id: string; http_status: number; outcome: AdmissionOutcome; response_json: string }
        | undefined;

      if (existingInbox) {
        if (existingInbox.payload_hash !== payloadHash) {
          return {
            http_status: 409,
            outcome: "denied",
            request_id: existingInbox.request_id,
            reason: "IDEMPOTENCY_PAYLOAD_CONFLICT"
          };
        }
        // Still re-check current suppression before returning cached content
        if (this.isSuppressed(req.domain_id, req.scope_id, req.repository)) {
          return {
            http_status: 422,
            outcome: "denied",
            request_id: existingInbox.request_id,
            reason: "TARGET_SUPPRESSED",
            replayed: true
          };
        }
        const saved = JSON.parse(existingInbox.response_json) as AdmissionResponse;
        return { ...saved, replayed: true };
      }

      const request_id = `req_${crypto.randomBytes(8).toString("hex")}`;
      const recordInbox = (res: AdmissionResponse): AdmissionResponse => {
        this.db
          .prepare(
            `INSERT INTO inbox (domain_id, channel, event_id, payload_hash, received_at, request_id, http_status, outcome, response_json, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            req.domain_id,
            req.channel,
            req.event_id,
            payloadHash,
            nowIso,
            request_id,
            res.http_status,
            res.outcome,
            JSON.stringify(res),
            expiresAt
          );
        return res;
      };

      // 2. Scope choice (multi-skill) -> HTTP 200 choice, zero quota
      if (req.needs_scope_choice) {
        return recordInbox({
          http_status: 200,
          outcome: "choice",
          request_id,
          choices: req.choices ?? []
        });
      }

      // 3. Suppression check
      if (this.isSuppressed(req.domain_id, req.scope_id, req.repository)) {
        return recordInbox({
          http_status: 422,
          outcome: "denied",
          request_id,
          reason: "TARGET_SUPPRESSED"
        });
      }

      // 3b. Transient 5-min cooldown / structural failure check (02.3a)
      const cooldown = this.db
        .prepare(
          "SELECT error_kind, reason_code, cooldown_until FROM failure_cooldowns WHERE domain_id = ? AND analysis_key = ?"
        )
        .get(req.domain_id, req.analysis_key) as
        | { error_kind: "transient" | "structural"; reason_code: string; cooldown_until: string }
        | undefined;
      if (cooldown) {
        if (cooldown.error_kind === "structural") {
          return recordInbox({
            http_status: 422,
            outcome: "denied",
            request_id,
            reason: `STRUCTURAL_FAILURE_SOURCE_OR_POLICY_CHANGE_REQUIRED:${cooldown.reason_code}`
          });
        }
        if (cooldown.cooldown_until > nowIso) {
          return recordInbox({
            http_status: 429,
            outcome: "denied",
            request_id,
            reason: `TRANSIENT_FAILURE_COOLDOWN:${cooldown.reason_code}`
          });
        }
      }

      // 4. Canonical complete cache hit (free of quota even if user is at 0 remaining!)
      // Verify server-side target binding so a caller-supplied analysis_key cannot alias another target.
      const requestedKind: TargetKind = req.target_kind ?? "skill";
      const cached = this.db
        .prepare(
          `SELECT report_id, scope_id, report_json FROM reports
           WHERE domain_id = ? AND analysis_key = ? AND is_canonical = 1 AND is_complete = 1 AND visibility IN ('public', 'private')`
        )
        .get(req.domain_id, req.analysis_key) as { report_id: string; scope_id: string; report_json: string } | undefined;

      if (cached) {
        const cachedReport = JSON.parse(cached.report_json) as PublicReportV1;
        const cachedRepoId =
          cachedReport.target.type === "package"
            ? `${cachedReport.target.ecosystem}:${cachedReport.target.canonical_name}`
            : cachedReport.target.repository_id;
        const cachedCommit = getTargetCommitOrDigest(cachedReport.target);
        const cachedPath =
          cachedReport.target.type === "package"
            ? cachedReport.target.version
            : cachedReport.target.path;
        if (
          cached.scope_id !== req.scope_id ||
          cachedRepoId !== req.repository_id ||
          cachedCommit !== req.commit_sha ||
          cachedPath !== req.scope_path ||
          cachedReport.target.type !== requestedKind
        ) {
          return {
            http_status: 409,
            outcome: "denied",
            request_id,
            reason: "ANALYSIS_KEY_TARGET_MISMATCH"
          };
        }
        if (!this.isSuppressed(req.domain_id, req.scope_id, req.repository, cached.report_id)) {
          return recordInbox({
            http_status: 200,
            outcome: "cache_hit",
            request_id,
            report_id: cached.report_id
          });
        }
      }

      // 5. Active leader work join (free of quota, bounded by subscriber cap!)
      // Verify server-side target binding on dedup_key.
      const activeWork = this.db
        .prepare(
          `SELECT w.work_id, t.scope_id, t.repository_id, t.scope_path, t.commit_sha, t.kind
           FROM works w
           JOIN targets t ON t.domain_id = w.domain_id AND t.target_key = w.target_key
           WHERE w.domain_id = ? AND w.dedup_key = ? AND w.state IN ('queued', 'running', 'retry_wait', 'validating')`
        )
        .get(req.domain_id, req.dedup_key) as
        | {
            work_id: string;
            scope_id: string;
            repository_id: string;
            scope_path: string;
            commit_sha: string;
            kind: TargetKind;
          }
        | undefined;

      if (activeWork) {
        if (
          activeWork.scope_id !== req.scope_id ||
          activeWork.repository_id !== req.repository_id ||
          activeWork.scope_path !== req.scope_path ||
          activeWork.commit_sha !== req.commit_sha ||
          activeWork.kind !== requestedKind
        ) {
          return {
            http_status: 409,
            outcome: "denied",
            request_id,
            reason: "DEDUP_KEY_TARGET_MISMATCH"
          };
        }
        const subCountRow = this.db
          .prepare("SELECT COUNT(*) AS cnt FROM subscriptions WHERE work_id = ? AND state = 'active'")
          .get(activeWork.work_id) as { cnt: number };
        if (subCountRow.cnt >= this.maxSubscribersPerWork) {
          return recordInbox({
            http_status: 429,
            outcome: "denied",
            request_id,
            reason: "MAX_SUBSCRIBERS_EXCEEDED"
          });
        }
        const subId = `sub_${crypto.randomBytes(8).toString("hex")}`;
        this.db
          .prepare(
            `INSERT INTO subscriptions (subscription_id, domain_id, work_id, actor_key, is_initiator, delivery_ref, focus, request_id, state, created_at)
             VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'active', ?)`
          )
          .run(
            subId,
            req.domain_id,
            activeWork.work_id,
            req.actor_key,
            req.delivery_ref ?? null,
            req.focus ?? "summary",
            request_id,
            nowIso
          );
        return recordInbox({
          http_status: 200,
          outcome: "joined",
          request_id,
          work_id: activeWork.work_id
        });
      }

      // 6. Quota checks: daily UTC limit (reserved + consumed across pseudonym key aliases) and active limit
      const quotaBucket = req.quota_bucket ?? "review";
      const dailyLimit = quotaBucket === "video" ? this.dailyVideoLimit : this.dailyReviewLimit;
      const maxActive = quotaBucket === "video" ? this.maxActiveVideoPerActor : this.maxActivePerActor;
      const actorKeys = this.getActorKeyGroup(req.domain_id, req.actor_key);
      const actorPlaceholders = actorKeys.map(() => "?").join(",");

      const dailyCountRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM quota_events
           WHERE domain_id = ? AND actor_key IN (${actorPlaceholders}) AND utc_day = ? AND bucket = ? AND status IN ('reserved', 'consumed')`
        )
        .get(req.domain_id, ...actorKeys, utcDay, quotaBucket) as { cnt: number };

      if (dailyCountRow.cnt >= dailyLimit) {
        return recordInbox({
          http_status: 429,
          outcome: "denied",
          request_id,
          reason: quotaBucket === "video" ? "DAILY_VIDEO_QUOTA_EXCEEDED" : "DAILY_QUOTA_EXCEEDED"
        });
      }

      const activeActorRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM quota_events q
           JOIN works w ON w.work_id = q.work_id
           WHERE q.domain_id = ? AND q.actor_key IN (${actorPlaceholders}) AND q.bucket = ? AND q.status = 'reserved'
             AND w.state IN ('queued', 'running', 'retry_wait', 'validating')`
        )
        .get(req.domain_id, ...actorKeys, quotaBucket) as { cnt: number };

      if (activeActorRow.cnt >= maxActive) {
        return recordInbox({
          http_status: 429,
          outcome: "denied",
          request_id,
          reason: quotaBucket === "video" ? "ACTIVE_VIDEO_LIMIT_EXCEEDED" : "ACTIVE_REVIEW_LIMIT_EXCEEDED"
        });
      }

      // 7. Atomic leader work + reservation + subscription + outbox
      const work_id = `wrk_${crypto.randomBytes(8).toString("hex")}`;
      const res_id = `res_${crypto.randomBytes(8).toString("hex")}`;
      const sub_id = `sub_${crypto.randomBytes(8).toString("hex")}`;
      const event_key = `ev_${work_id}_g1_queued`;
      const targetKind: TargetKind = req.target_kind ?? "skill";
      const workKind: WorkKind =
        req.work_kind ??
        (quotaBucket === "video"
          ? "video_render"
          : targetKind === "repository"
            ? "repo_scan"
            : "skill_scan");
      // Map extended workKind to 0001_initial works.kind CHECK ('skill_scan','ai_review','publish','video_render')
      const dbWorkKind =
        workKind === "ai_review" || workKind === "publish" || workKind === "video_render"
          ? workKind
          : workKind === "video_script"
            ? "video_render"
            : "skill_scan";
      const priority = WORK_KIND_PRIORITY[workKind] ?? 1;

      const existingTarget = this.db
        .prepare(
          `SELECT scope_id, repository_id, repository, scope_path, commit_sha
           FROM targets WHERE domain_id = ? AND target_key = ?`
        )
        .get(req.domain_id, req.target_key) as
        | {
            scope_id: string;
            repository_id: string;
            repository: string;
            scope_path: string;
            commit_sha: string;
          }
        | undefined;

      if (existingTarget) {
        if (
          existingTarget.repository_id !== req.repository_id ||
          existingTarget.scope_path !== req.scope_path ||
          existingTarget.commit_sha !== req.commit_sha
        ) {
          return {
            http_status: 409,
            outcome: "denied",
            request_id,
            reason: "TARGET_KEY_COLLISION_CONFLICT"
          };
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO targets (domain_id, target_key, scope_id, repository_id, repository, kind, scope_path, commit_sha, base_commit, package_digest, license_state, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            req.domain_id,
            req.target_key,
            req.scope_id,
            req.repository_id,
            req.repository,
            targetKind,
            req.scope_path,
            req.commit_sha,
            req.base_commit ?? null,
            req.package_digest ?? null,
            req.license_state,
            nowIso
          );
      }

      this.db
        .prepare(
          `INSERT INTO works (work_id, domain_id, dedup_key, analysis_key, target_key, kind, state, priority, initiator_actor_key, due_at, attempt, max_attempts, generation, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, 3, 1, ?, ?)`
        )
        .run(
          work_id,
          req.domain_id,
          req.dedup_key,
          req.analysis_key,
          req.target_key,
          dbWorkKind,
          priority,
          req.actor_key,
          nowIso,
          nowIso,
          nowIso
        );

      this.db
        .prepare(
          `INSERT INTO quota_events (reservation_id, domain_id, actor_key, utc_day, bucket, work_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`
        )
        .run(res_id, req.domain_id, req.actor_key, utcDay, quotaBucket, work_id, nowIso, nowIso);

      this.db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, domain_id, work_id, actor_key, is_initiator, delivery_ref, focus, request_id, state, created_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'active', ?)`
        )
        .run(
          sub_id,
          req.domain_id,
          work_id,
          req.actor_key,
          req.delivery_ref ?? null,
          req.focus ?? "summary",
          request_id,
          nowIso
        );

      this.db
        .prepare(
          `INSERT INTO outbox (event_key, domain_id, work_id, event_type, generation, due_at, attempts, created_at)
           VALUES (?, ?, ?, 'work.queued', 1, ?, 0, ?)`
        )
        .run(event_key, req.domain_id, work_id, nowIso, nowIso);

      return recordInbox({
        http_status: 202,
        outcome: "reserved",
        request_id,
        work_id
      });
    });
  }

  acquireLease(params: {
    domain_id: string;
    worker_id: string;
    ttlSeconds?: number;
    kinds?: Array<"skill_scan" | "ai_review" | "publish" | "video_render">;
    now?: Date;
  }): {
    work_id: string;
    lease_token: string;
    generation: number;
    attempt: number;
    lease_until: string;
    spec: {
      domain_id: string;
      work_kind: string;
      target_key: string;
      scope_id: string;
      analysis_key: string;
      repository_id: string;
      repository: string;
      target_kind: TargetKind;
      scope_path: string;
      commit_sha: string;
      base_commit: string | null;
      package_digest: string | null;
      license_state: string;
    };
  } | null {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const clampedTtl = Math.max(10, Math.min(300, Math.trunc(params.ttlSeconds ?? 120)));
    const leaseUntil = new Date(now.getTime() + clampedTtl * 1000).toISOString();

    return this.transaction(() => {
      const kindFilter = params.kinds && params.kinds.length > 0
        ? ` AND w.kind IN (${params.kinds.map(() => "?").join(",")})`
        : "";
      const candidate = this.db
        .prepare(
          `SELECT w.work_id, w.generation, w.attempt, w.kind AS work_kind, w.target_key, w.analysis_key,
                  t.scope_id, t.repository_id, t.repository, t.kind AS target_kind, t.scope_path,
                  t.commit_sha, t.base_commit, t.package_digest, t.license_state
           FROM works w
           JOIN targets t ON t.domain_id = w.domain_id AND t.target_key = w.target_key
           WHERE w.domain_id = ? AND w.state = 'queued' AND w.cancel_requested = 0 AND w.due_at <= ?${kindFilter}
           ORDER BY w.priority ASC, w.created_at ASC LIMIT 1`
        )
        .get(params.domain_id, nowIso, ...(params.kinds ?? [])) as
        | {
            work_id: string;
            generation: number;
            attempt: number;
            work_kind: string;
            target_key: string;
            analysis_key: string;
            scope_id: string;
            repository_id: string;
            repository: string;
            target_kind: TargetKind;
            scope_path: string;
            commit_sha: string;
            base_commit: string | null;
            package_digest: string | null;
            license_state: string;
          }
        | undefined;

      if (!candidate) return null;

      const lease_token = `lt_${crypto.randomBytes(12).toString("hex")}`;
      const nextGen = candidate.generation + 1;
      const nextAttempt = candidate.attempt + 1;

      // CAS transition queued -> running
      const info = this.db
        .prepare(
          `UPDATE works
           SET state = 'running', lease_owner = ?, lease_token = ?, lease_until = ?,
               generation = ?, attempt = ?, updated_at = ?
           WHERE work_id = ? AND state = 'queued' AND generation = ? AND cancel_requested = 0`
        )
        .run(
          params.worker_id,
          lease_token,
          leaseUntil,
          nextGen,
          nextAttempt,
          nowIso,
          candidate.work_id,
          candidate.generation
        );

      if (info.changes !== 1) return null;
      return {
        work_id: candidate.work_id,
        lease_token,
        generation: nextGen,
        attempt: nextAttempt,
        lease_until: leaseUntil,
        spec: {
          domain_id: params.domain_id,
          work_kind: candidate.work_kind,
          target_key: candidate.target_key,
          scope_id: candidate.scope_id,
          analysis_key: candidate.analysis_key,
          repository_id: candidate.repository_id,
          repository: candidate.repository,
          target_kind: candidate.target_kind,
          scope_path: candidate.scope_path,
          commit_sha: candidate.commit_sha,
          base_commit: candidate.base_commit,
          package_digest: candidate.package_digest,
          license_state: candidate.license_state
        }
      };
    });
  }

  /**
   * Small scheduler facade used by workers and the external relay. It keeps
   * queue ownership in the ledger and never holds a delivery message while a
   * scan is running.
   */
  scheduler(): QueueScheduler {
    return new QueueScheduler(this);
  }

  heartbeatLease(params: {
    work_id: string;
    generation: number;
    lease_token: string;
    worker_id?: string;
    ttlSeconds?: number;
    now?: Date;
  }): { http_status: 200 | 409 | 410; lease_until?: string } {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const row = this.db
      .prepare("SELECT state, generation, lease_owner, lease_token, lease_until, cancel_requested FROM works WHERE work_id = ?")
      .get(params.work_id) as
      | {
          state: string;
          generation: number;
          lease_owner: string | null;
          lease_token: string | null;
          lease_until: string | null;
          cancel_requested: number;
        }
      | undefined;

    if (!row) return { http_status: 409 };
    if (params.worker_id && row.lease_owner !== params.worker_id) return { http_status: 409 };
    if (row.state === "canceled" || row.cancel_requested === 1) return { http_status: 410 };
    if (
      row.state !== "running" ||
      row.generation !== params.generation ||
      row.lease_token !== params.lease_token ||
      (row.lease_until && row.lease_until < nowIso)
    ) {
      return { http_status: 409 };
    }

    const clampedTtl = Math.max(10, Math.min(300, Math.trunc(params.ttlSeconds ?? 120)));
    const nextUntil = new Date(now.getTime() + clampedTtl * 1000).toISOString();
    this.db
      .prepare("UPDATE works SET lease_until = ?, updated_at = ? WHERE work_id = ? AND generation = ?")
      .run(nextUntil, nowIso, params.work_id, params.generation);
    return { http_status: 200, lease_until: nextUntil };
  }

  submitWorkResult(params: {
    work_id: string;
    generation: number;
    lease_token: string;
    worker_id?: string;
    report?: PublicReportV1;
    expected_digest?: string;
    outcome: "ready" | "held" | "failed";
    error_code?: string;
    now?: Date;
  }): { http_status: 200 | 409 | 422; quota_status?: string; reason?: string } {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();

    return this.transaction(() => {
      const work = this.db
        .prepare(
          `SELECT w.domain_id, w.state, w.generation, w.lease_owner, w.lease_token, w.lease_until,
                  w.cancel_requested, w.analysis_key, w.target_key,
                  t.scope_id, t.repository_id, t.kind AS target_kind, t.scope_path, t.commit_sha, t.base_commit
           FROM works w
           LEFT JOIN targets t ON t.domain_id = w.domain_id AND t.target_key = w.target_key
           WHERE w.work_id = ?`
        )
        .get(params.work_id) as
        | {
            domain_id: string;
            state: string;
            generation: number;
            lease_owner: string | null;
            lease_token: string | null;
            lease_until: string | null;
            cancel_requested: number;
            analysis_key: string;
            target_key: string;
            scope_id: string | null;
            repository_id: string | null;
            target_kind: TargetKind | null;
            scope_path: string | null;
            commit_sha: string | null;
            base_commit: string | null;
          }
        | undefined;

      if (
        !work ||
        work.state !== "running" ||
        work.generation !== params.generation ||
        work.lease_token !== params.lease_token ||
        (params.worker_id && work.lease_owner !== params.worker_id) ||
        !work.lease_until ||
        work.lease_until < nowIso
      ) {
        return { http_status: 409, reason: "STALE_OR_EXPIRED_LEASE" };
      }

      if (work.cancel_requested === 1) {
        this.db
          .prepare(
            `UPDATE works SET state = 'canceled', lease_owner = NULL, lease_token = NULL, lease_until = NULL, generation = generation + 1, updated_at = ?
             WHERE work_id = ? AND generation = ?`
          )
          .run(nowIso, params.work_id, params.generation);
        this.db
          .prepare("UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'")
          .run(nowIso, params.work_id);
        return { http_status: 409, quota_status: "refunded", reason: "WORK_CANCELED" };
      }

      if (params.outcome === "ready") {
        if (!params.report) {
          return { http_status: 422, reason: "MISSING_REPORT_PAYLOAD" };
        }
        const schemaCheck = validatePublicReport(params.report);
        if (!schemaCheck.valid) {
          return { http_status: 422, reason: `INVALID_REPORT_SCHEMA:${schemaCheck.errors.join(",")}` };
        }
        if (params.expected_digest) {
          const actualDigest = `sha256:${sha256Hex(canonicalSerialize(params.report))}`;
          if (actualDigest !== params.expected_digest) {
            return { http_status: 422, reason: "RESULT_DIGEST_MISMATCH" };
          }
        }
        if (params.report.analysis_key !== work.analysis_key) {
          return { http_status: 422, reason: "ANALYSIS_KEY_MISMATCH" };
        }
        if (work.target_kind && params.report.target.type !== work.target_kind) {
          return { http_status: 422, reason: "TARGET_KIND_MISMATCH" };
        }
        if (work.commit_sha && getTargetCommitOrDigest(params.report.target) !== work.commit_sha) {
          return { http_status: 422, reason: "TARGET_COMMIT_MISMATCH" };
        }
        if (work.scope_id && params.report.target.scope_id !== work.scope_id) {
          return { http_status: 422, reason: "TARGET_SCOPE_MISMATCH" };
        }
        const reportPath =
          params.report.target.type === "package"
            ? params.report.target.version
            : params.report.target.path;
        if (work.scope_path && reportPath !== work.scope_path) {
          return { http_status: 422, reason: "TARGET_PATH_MISMATCH" };
        }
        if (
          params.report.target.type === "pull_request" &&
          work.base_commit &&
          params.report.target.base_commit !== work.base_commit
        ) {
          return { http_status: 422, reason: "TARGET_PR_BASE_MISMATCH" };
        }
        const targetRepoId =
          params.report.target.type === "package"
            ? `${params.report.target.ecosystem}:${params.report.target.canonical_name}`
            : params.report.target.repository_id;
        if (work.repository_id && targetRepoId !== work.repository_id) {
          return { http_status: 422, reason: "TARGET_REPOSITORY_MISMATCH" };
        }

        const stored = this.storeCanonicalReport({
          domain_id: work.domain_id,
          report: params.report,
          visibility: work.domain_id === "public" ? "public" : "private"
        });
        if (!stored.ok) {
          return { http_status: 409, reason: stored.reason };
        }

        const isIncomplete = params.report.verdict === "INCOMPLETE" || !params.report.coverage.complete;
        const finalState = isIncomplete ? "failed" : "ready";
        const quotaStatus = isIncomplete ? "refunded" : "consumed";

        const cas = this.db
          .prepare(
            `UPDATE works SET state = ?, result_report_id = ?, lease_token = NULL, lease_until = NULL, updated_at = ?
             WHERE work_id = ? AND state = 'running' AND generation = ? AND lease_token = ? AND lease_until >= ?`
          )
          .run(finalState, params.report.report_id, nowIso, params.work_id, params.generation, params.lease_token, nowIso);
        if (cas.changes !== 1) {
          return { http_status: 409, reason: "LEASE_CAS_CONFLICT" };
        }

        this.db
          .prepare(
            `UPDATE quota_events SET status = ?, updated_at = ?
             WHERE work_id = ? AND status = 'reserved'`
          )
          .run(quotaStatus, nowIso, params.work_id);

        return { http_status: 200, quota_status: quotaStatus };
      }

      if (params.outcome === "held") {
        // Release worker slot immediately when moving to held
        const cas = this.db
          .prepare(
            `UPDATE works SET state = 'held', held_since = ?, lease_owner = NULL, lease_token = NULL, lease_until = NULL, updated_at = ?
             WHERE work_id = ? AND state = 'running' AND generation = ? AND lease_token = ? AND lease_until >= ?`
          )
          .run(nowIso, nowIso, params.work_id, params.generation, params.lease_token, nowIso);
        if (cas.changes !== 1) return { http_status: 409, reason: "LEASE_CAS_CONFLICT" };
        return { http_status: 200, quota_status: "reserved" };
      }

      // Failed -> refund once
      const cas = this.db
        .prepare(
          `UPDATE works SET state = 'failed', error_code = ?, lease_owner = NULL, lease_token = NULL, lease_until = NULL, updated_at = ?
           WHERE work_id = ? AND state = 'running' AND generation = ? AND lease_token = ? AND lease_until >= ?`
        )
        .run(
          params.error_code ?? "WORKER_FAILED",
          nowIso,
          params.work_id,
          params.generation,
          params.lease_token,
          nowIso
        );
      if (cas.changes !== 1) return { http_status: 409, reason: "LEASE_CAS_CONFLICT" };

      this.db
        .prepare(
          `UPDATE quota_events SET status = 'refunded', updated_at = ?
           WHERE work_id = ? AND status = 'reserved'`
        )
        .run(nowIso, params.work_id);

      return { http_status: 200, quota_status: "refunded" };
    });
  }

  /**
   * 02.4c: Classify permanent 4xx errors vs retryable transient failures and schedule
   * jittered backoff retry (max 2 retries before DLQ + single refund).
   */
  scheduleWorkFailureOrRetry(params: {
    work_id: string;
    generation: number;
    lease_token: string;
    httpStatus?: number;
    error_code: string;
    jitterFn?: () => number;
    now?: Date;
  }): { http_status: 200 | 409; next_state?: "queued" | "failed"; due_at?: string; refunded?: boolean } {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const isPermanent4xx =
      params.httpStatus !== undefined &&
      params.httpStatus >= 400 &&
      params.httpStatus < 500 &&
      params.httpStatus !== 408 &&
      params.httpStatus !== 429;

    return this.transaction(() => {
      const work = this.db
        .prepare(
          "SELECT domain_id, state, generation, lease_token, lease_until, attempt, max_attempts, analysis_key FROM works WHERE work_id = ?"
        )
        .get(params.work_id) as
        | {
            domain_id: string;
            state: string;
            generation: number;
            lease_token: string | null;
            lease_until: string | null;
            attempt: number;
            max_attempts: number;
            analysis_key: string;
          }
        | undefined;
      if (
        !work ||
        work.state !== "running" ||
        work.generation !== params.generation ||
        work.lease_token !== params.lease_token ||
        !work.lease_until ||
        work.lease_until < nowIso
      ) {
        return { http_status: 409 };
      }

      if (isPermanent4xx || work.attempt >= work.max_attempts) {
        this.db
          .prepare(
            `UPDATE works SET state = 'failed', error_code = ?, lease_owner = NULL, lease_token = NULL, lease_until = NULL, generation = generation + 1, updated_at = ?
             WHERE work_id = ? AND generation = ?`
          )
          .run(params.error_code, nowIso, params.work_id, work.generation);
        const refund = this.db
          .prepare("UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'")
          .run(nowIso, params.work_id);
        this.recordFailureCooldown({
          domain_id: work.domain_id,
          analysis_key: work.analysis_key,
          error_kind: isPermanent4xx ? "structural" : "transient",
          reason_code: params.error_code,
          now
        });
        return { http_status: 200, next_state: "failed", refunded: refund.changes > 0 };
      }

      const baseSec = 15 * 2 ** Math.max(0, work.attempt - 1);
      const jitter = Math.floor(Math.max(0, Math.min(1, (params.jitterFn ?? Math.random)())) * 10);
      const dueAt = new Date(now.getTime() + (baseSec + jitter) * 1000).toISOString();
      this.db
        .prepare(
          `UPDATE works SET state = 'queued', error_code = ?, due_at = ?, lease_owner = NULL, lease_token = NULL, lease_until = NULL, generation = generation + 1, updated_at = ?
           WHERE work_id = ? AND generation = ?`
        )
        .run(params.error_code, dueAt, nowIso, params.work_id, work.generation);
      return { http_status: 200, next_state: "queued", due_at: dueAt, refunded: false };
    });
  }

  /**
   * Cancel subscription or queued work (T24).
   * Uses CAS on works.state = 'queued' so cancel and acquireLease are mutually exclusive.
   * If other active subscribers exist, withdrawing the initiator's notification keeps the work running
   * (unless forceRevokeInitiator is true before dispatch, in which case the whole work cancels + refunds).
   */
  cancelActorSubscription(params: {
    domain_id: string;
    work_id: string;
    actor_key: string;
    forceRevokeInitiator?: boolean;
    now?: Date;
  }): { work_canceled: boolean; refunded: boolean; remaining_subscribers: number } {
    const nowIso = (params.now ?? new Date()).toISOString();
    return this.transaction(() => {
      this.db
        .prepare(
          "UPDATE subscriptions SET state = 'canceled' WHERE domain_id = ? AND work_id = ? AND actor_key = ? AND state = 'active'"
        )
        .run(params.domain_id, params.work_id, params.actor_key);

      const remainingRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM subscriptions WHERE work_id = ? AND state = 'active'")
        .get(params.work_id) as { cnt: number };

      const work = this.db
        .prepare("SELECT state, generation, initiator_actor_key FROM works WHERE work_id = ? AND domain_id = ?")
        .get(params.work_id, params.domain_id) as
        | { state: string; generation: number; initiator_actor_key: string }
        | undefined;

      if (!work) return { work_canceled: false, refunded: false, remaining_subscribers: remainingRow.cnt };

      const shouldCancelWork =
        work.state === "queued" &&
        (remainingRow.cnt === 0 || (params.forceRevokeInitiator === true && work.initiator_actor_key === params.actor_key));

      if (shouldCancelWork) {
        const res = this.db
          .prepare(
            "UPDATE works SET state = 'canceled', cancel_requested = 1, generation = generation + 1, updated_at = ? WHERE work_id = ? AND state = 'queued' AND generation = ?"
          )
          .run(nowIso, params.work_id, work.generation);

        if (res.changes === 1) {
          const refundRes = this.db
            .prepare(
              "UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'"
            )
            .run(nowIso, params.work_id);
          return { work_canceled: true, refunded: refundRes.changes === 1, remaining_subscribers: remainingRow.cnt };
        }
      }

      return { work_canceled: false, refunded: false, remaining_subscribers: remainingRow.cnt };
    });
  }

  markOutboxSent(event_key: string, now = new Date()): void {
    this.db
      .prepare("UPDATE outbox SET sent_at = ?, attempts = attempts + 1 WHERE event_key = ?")
      .run(now.toISOString(), event_key);
  }

  ackOutboxConsumer(
    domain_id: string,
    event_key: string,
    expectedGeneration: number,
    now = new Date()
  ): boolean {
    const nowIso = now.toISOString();
    const info = this.db
      .prepare(
        `UPDATE outbox SET consumer_acked_at = ?, delivered_at = ?
         WHERE event_key = ? AND domain_id = ? AND generation = ? AND consumer_acked_at IS NULL
           AND EXISTS (
             SELECT 1 FROM works w
             WHERE w.work_id = outbox.work_id AND w.domain_id = outbox.domain_id
               AND w.state = 'queued' AND w.generation = ? AND w.due_at <= ?
           )`
      )
      .run(nowIso, nowIso, event_key, domain_id, expectedGeneration, expectedGeneration, nowIso);
    return info.changes === 1;
  }

  /**
   * Reconciler (02.4c, T25, T26):
   * 1. Recovers expired running leases -> retry_wait/queued (or failed + single refund after max_attempts)
   * 2. Re-emits outbox rows sent > 5m ago without consumer_acked_at for queued works
   * 3. Expires held works > 6h -> failed + single refund
   */
  reconcile(now = new Date()): {
    recovered_leases: number;
    dlq_failed: number;
    reemitted_outbox: number;
    expired_held: number;
  } {
    const nowIso = now.toISOString();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    const sixHoursAgo = new Date(now.getTime() - 6 * 3600 * 1000).toISOString();

    let recovered_leases = 0;
    let dlq_failed = 0;
    let reemitted_outbox = 0;
    let expired_held = 0;

    this.transaction(() => {
      // 1. Expired leases
      const expiredWorks = this.db
        .prepare(
          "SELECT work_id, domain_id, attempt, max_attempts, generation FROM works WHERE state = 'running' AND lease_until < ?"
        )
        .all(nowIso) as Array<{
        work_id: string;
        domain_id: string;
        attempt: number;
        max_attempts: number;
        generation: number;
      }>;

      for (const w of expiredWorks) {
        if (w.attempt >= w.max_attempts) {
          this.db
            .prepare(
              "UPDATE works SET state = 'failed', error_code = 'MAX_ATTEMPTS_DLQ', lease_owner = NULL, lease_token = NULL, lease_until = NULL, generation = generation + 1, updated_at = ? WHERE work_id = ? AND generation = ?"
            )
            .run(nowIso, w.work_id, w.generation);
          this.db
            .prepare(
              "UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'"
            )
            .run(nowIso, w.work_id);
          dlq_failed++;
        } else {
          this.db
            .prepare(
              "UPDATE works SET state = 'queued', lease_owner = NULL, lease_token = NULL, lease_until = NULL, generation = generation + 1, due_at = ?, updated_at = ? WHERE work_id = ? AND generation = ?"
            )
            .run(nowIso, nowIso, w.work_id, w.generation);
          recovered_leases++;
        }
      }

      // 2. Sent-but-unacked outbox > 5m for queued works without lease (T25)
      const stuckOutbox = this.db
        .prepare(
          `SELECT o.event_key, o.work_id, w.generation FROM outbox o
           JOIN works w ON w.work_id = o.work_id AND w.domain_id = o.domain_id
           WHERE o.consumer_acked_at IS NULL AND o.sent_at IS NOT NULL AND o.sent_at <= ?
             AND o.attempts < 5 AND w.state = 'queued' AND w.lease_token IS NULL`
        )
        .all(fiveMinAgo) as Array<{ event_key: string; work_id: string; generation: number }>;

      for (const o of stuckOutbox) {
        this.db
          .prepare("UPDATE outbox SET sent_at = NULL, generation = ?, due_at = ? WHERE event_key = ?")
          .run(o.generation, nowIso, o.event_key);
        reemitted_outbox++;
      }

      // 3. Held > 6 hours -> failed + single refund (T26)
      const staleHeld = this.db
        .prepare("SELECT work_id, generation FROM works WHERE state = 'held' AND held_since <= ?")
        .all(sixHoursAgo) as Array<{ work_id: string; generation: number }>;

      for (const h of staleHeld) {
        this.db
          .prepare(
            "UPDATE works SET state = 'failed', error_code = 'HELD_TIMEOUT_6H', generation = generation + 1, updated_at = ? WHERE work_id = ? AND generation = ?"
          )
          .run(nowIso, h.work_id, h.generation);
        this.db
          .prepare(
            "UPDATE quota_events SET status = 'refunded', updated_at = ? WHERE work_id = ? AND status = 'reserved'"
          )
          .run(nowIso, h.work_id);
        expired_held++;
      }
    });

    return { recovered_leases, dlq_failed, reemitted_outbox, expired_held };
  }

  purgeExpiredContacts(now = new Date()): number {
    const nowIso = now.toISOString();
    const res = this.db
      .prepare("UPDATE contacts SET ciphertext = '', purged_at = ? WHERE purged_at IS NULL AND expires_at <= ?")
      .run(nowIso, nowIso);
    return Number(res.changes);
  }

  /**
   * R3c: Retention purge scheduler job.
   * - Purges expired contacts
   * - Purges expired inbox replay records (>48h)
   * - Unlinks delivered/canceled subscription delivery_ref + actor mapping past delivery window (>24h)
   * - Purges settled quota pseudonyms >72h after UTC day
   */
  runRetentionPurge(now = new Date()): {
    purged_contacts: number;
    purged_inbox: number;
    unlinked_subscriptions: number;
    purged_quota_pseudonyms: number;
  } {
    const nowIso = now.toISOString();
    const subCutoff = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const quotaCutoffDay = new Date(now.getTime() - 72 * 3600 * 1000).toISOString().slice(0, 10);

    return this.transaction(() => {
      const purged_contacts = this.purgeExpiredContacts(now);
      const inboxRes = this.db
        .prepare("DELETE FROM inbox WHERE expires_at <= ?")
        .run(nowIso);
      const subRes = this.db
        .prepare(
          `UPDATE subscriptions
           SET state = 'purged', delivery_ref = NULL, actor_key = 'purged'
           WHERE state IN ('delivered', 'canceled') AND created_at <= ?`
        )
        .run(subCutoff);
      // Reconcile orphaned/terminal stale reserved quota rows older than 72h before deletion
      this.db
        .prepare(
          `UPDATE quota_events
           SET status = 'refunded', updated_at = ?
           WHERE utc_day < ? AND status = 'reserved'
             AND (
               NOT EXISTS (SELECT 1 FROM works w WHERE w.work_id = quota_events.work_id)
               OR EXISTS (
                 SELECT 1 FROM works w
                 WHERE w.work_id = quota_events.work_id AND w.state IN ('ready', 'failed', 'canceled')
               )
             )`
        )
        .run(nowIso, quotaCutoffDay);
      const quotaRes = this.db
        .prepare(
          `DELETE FROM quota_events
           WHERE utc_day < ? AND status IN ('consumed', 'refunded')`
        )
        .run(quotaCutoffDay);
      return {
        purged_contacts,
        purged_inbox: Number(inboxRes.changes),
        unlinked_subscriptions: Number(subRes.changes),
        purged_quota_pseudonyms: Number(quotaRes.changes)
      };
    });
  }

  /**
   * R4c & R4d: Appeals, corrections, owner verification, and takedown ticket ledger.
   * SLA initial response targets: 4h data_leak, 24h copyright/takedown, 48h false_positive/appeal, 72h rescan.
   */
  createTicket(params: {
    domain_id: string;
    ticket_type: "false_positive" | "rescan" | "copyright" | "takedown" | "owner_verification" | "appeal" | "data_leak";
    actor_ref: string;
    summary: string;
    report_id?: string;
    scope_id?: string;
    repository?: string;
    evidence_ref?: string;
    now?: Date;
  }): { ticket_id: string; state: "received"; sla_due_at: string; owner_challenge_token?: string } {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const slaHours =
      params.ticket_type === "data_leak"
        ? 4
        : params.ticket_type === "copyright" || params.ticket_type === "takedown"
          ? 24
          : params.ticket_type === "rescan"
            ? 72
            : 48;
    const slaDueAt = new Date(now.getTime() + slaHours * 3600 * 1000).toISOString();
    const ticket_id = `tkt_${crypto.randomBytes(6).toString("hex")}`;
    const challenge =
      params.ticket_type === "owner_verification" || params.ticket_type === "takedown"
        ? `soirepo-verify-${crypto.randomBytes(12).toString("hex")}`
        : undefined;
    this.db
      .prepare(
        `INSERT INTO tickets (ticket_id, domain_id, report_id, scope_id, repository, ticket_type, state, actor_ref, summary, evidence_ref, owner_challenge_token, owner_verified, sla_due_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .run(
        ticket_id,
        params.domain_id,
        params.report_id ?? null,
        params.scope_id ?? null,
        params.repository ?? null,
        params.ticket_type,
        params.actor_ref,
        params.summary,
        params.evidence_ref ?? null,
        challenge ?? null,
        slaDueAt,
        nowIso,
        nowIso
      );
    return { ticket_id, state: "received", sla_due_at: slaDueAt, ...(challenge ? { owner_challenge_token: challenge } : {}) };
  }

  transitionTicket(params: {
    ticket_id: string;
    domain_id?: string;
    next_state: "triage" | "restricted" | "reviewed" | "corrected" | "withdrawn" | "reinstated" | "closed";
    reviewer: string;
    actor_role: "reviewer" | "moderator" | "admin";
    second_reviewer?: string;
    decision_note?: string;
    verify_owner_token?: string;
    now?: Date;
  }): { ok: boolean; reason?: string; state?: string } {
    const allowedRoles = new Set(["reviewer", "moderator", "admin"]);
    if (!allowedRoles.has(params.actor_role) || !params.reviewer.trim()) {
      return { ok: false, reason: "UNAUTHORIZED_TICKET_TRANSITION_ROLE" };
    }
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const row = this.db
      .prepare("SELECT domain_id, report_id, scope_id, repository, ticket_type, state, owner_challenge_token, first_reviewer FROM tickets WHERE ticket_id = ?")
      .get(params.ticket_id) as
      | {
          domain_id: string;
          report_id: string | null;
          scope_id: string | null;
          repository: string | null;
          ticket_type: string;
          state: string;
          owner_challenge_token: string | null;
          first_reviewer: string | null;
        }
      | undefined;
    if (!row) return { ok: false, reason: "TICKET_NOT_FOUND" };
    if (params.domain_id && row.domain_id !== params.domain_id) {
      return { ok: false, reason: "TICKET_DOMAIN_MISMATCH" };
    }

    const validNext: Record<string, string[]> = {
      received: ["triage", "restricted"],
      triage: ["restricted", "reviewed"],
      restricted: ["reviewed", "withdrawn"],
      reviewed: ["corrected", "withdrawn", "reinstated"],
      corrected: ["closed"],
      withdrawn: ["closed"],
      reinstated: ["closed"],
      closed: []
    };
    if (!validNext[row.state]?.includes(params.next_state)) {
      return { ok: false, reason: `INVALID_TICKET_TRANSITION:${row.state}->${params.next_state}` };
    }
    // Disputed verdicts require a distinct second reviewer before final disposition
    if (
      (row.ticket_type === "appeal" || row.ticket_type === "false_positive") &&
      (params.next_state === "corrected" || params.next_state === "reinstated") &&
      (!params.second_reviewer || params.second_reviewer === (row.first_reviewer ?? params.reviewer))
    ) {
      return { ok: false, reason: "SECOND_REVIEWER_REQUIRED_FOR_DISPUTE" };
    }
    let ownerVerified = 0;
    if (params.verify_owner_token && row.owner_challenge_token) {
      const a = Buffer.from(params.verify_owner_token, "utf8");
      const b = Buffer.from(row.owner_challenge_token, "utf8");
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        ownerVerified = 1;
      }
    }

    return this.transaction(() => {
      this.db
        .prepare(
          `UPDATE tickets
           SET state = ?,
               first_reviewer = COALESCE(first_reviewer, ?),
               second_reviewer = COALESCE(?, second_reviewer),
               decision_note = COALESCE(?, decision_note),
               owner_verified = CASE WHEN ? = 1 THEN 1 ELSE owner_verified END,
               updated_at = ?
           WHERE ticket_id = ?`
        )
        .run(
          params.next_state,
          params.reviewer,
          params.second_reviewer ?? null,
          params.decision_note ?? null,
          ownerVerified,
          nowIso,
          params.ticket_id
        );

      // Automatically record suppression when ticket moves to restricted or withdrawn
      if (params.next_state === "restricted" || params.next_state === "withdrawn") {
        if (row.report_id) {
          this.addSuppression({
            domain_id: row.domain_id,
            target_type: "report",
            target_value: row.report_id,
            reason_code: `ticket:${params.ticket_id}:${params.next_state}`,
            now
          });
        } else if (row.scope_id) {
          this.addSuppression({
            domain_id: row.domain_id,
            target_type: "scope",
            target_value: row.scope_id,
            reason_code: `ticket:${params.ticket_id}:${params.next_state}`,
            now
          });
        }
      }
      return { ok: true, state: params.next_state };
    });
  }
}

/**
 * 02.3e: Durable SQLite/D1-backed rate limiter across Worker isolates.
 * Uses canonical SHA-256 scope keys (no delimiter collisions) and atomic transactions.
 */
export class D1AdmissionRateLimiter {
  private readonly options: Required<AdmissionLimiterOptions>;
  private stopped = false;

  constructor(private readonly db: DatabaseSync, options: AdmissionLimiterOptions = {}) {
    this.options = {
      maxGroupActive: options.maxGroupActive ?? 8,
      maxActorBurst: options.maxActorBurst ?? 5,
      burstWindowMs: options.burstWindowMs ?? 60_000,
      invalidCooldownMs: options.invalidCooldownMs ?? 5 * 60_000,
      maxSourceQueue: options.maxSourceQueue ?? 100
    };
  }

  private scopeKey(domain_id: string, bucket: string, key: string): string {
    return sha256Hex(canonicalSerialize({ domain_id, bucket, key }));
  }

  private runInTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  setStopped(stopped: boolean): void {
    this.stopped = stopped;
  }

  markInvalid(domain_id: string, actorKey: string, now = Date.now()): void {
    const scopeKey = this.scopeKey(domain_id, "invalid", actorKey);
    this.db
      .prepare(
        `INSERT INTO rate_limits (scope_key, domain_id, bucket, counter, window_start_ms, cooldown_until_ms, updated_at)
         VALUES (?, ?, 'invalid_cooldown', 1, ?, ?, ?)
         ON CONFLICT(scope_key)
         DO UPDATE SET counter = counter + 1, cooldown_until_ms = excluded.cooldown_until_ms, updated_at = excluded.updated_at`
      )
      .run(scopeKey, domain_id, now, now + this.options.invalidCooldownMs, new Date(now).toISOString());
  }

  private checkUnlocked(params: { domain_id: string; actorKey: string; groupKey?: string; sourceKey?: string; now: number }): AdmissionLimiterDecision {
    const now = params.now;
    if (this.stopped) return { allowed: false, reason: "INTAKE_STOPPED" };
    const inv = this.db
      .prepare("SELECT cooldown_until_ms FROM rate_limits WHERE scope_key = ?")
      .get(this.scopeKey(params.domain_id, "invalid", params.actorKey)) as { cooldown_until_ms: number } | undefined;
    if (inv && inv.cooldown_until_ms > now) return { allowed: false, reason: "INVALID_URL_COOLDOWN" };

    const burst = this.db
      .prepare("SELECT counter, window_start_ms FROM rate_limits WHERE scope_key = ?")
      .get(this.scopeKey(params.domain_id, "burst", params.actorKey)) as { counter: number; window_start_ms: number } | undefined;
    if (burst && now - burst.window_start_ms < this.options.burstWindowMs && burst.counter >= this.options.maxActorBurst) {
      return { allowed: false, reason: "ACTOR_BURST_LIMIT" };
    }

    if (params.groupKey) {
      const grp = this.db
        .prepare("SELECT counter FROM rate_limits WHERE scope_key = ?")
        .get(this.scopeKey(params.domain_id, "group", params.groupKey)) as { counter: number } | undefined;
      if (grp && grp.counter >= this.options.maxGroupActive) return { allowed: false, reason: "GROUP_ACTIVE_LIMIT" };
    }
    if (params.sourceKey) {
      const src = this.db
        .prepare("SELECT counter FROM rate_limits WHERE scope_key = ?")
        .get(this.scopeKey(params.domain_id, "source", params.sourceKey)) as { counter: number } | undefined;
      if (src && src.counter >= this.options.maxSourceQueue) return { allowed: false, reason: "SOURCE_QUEUE_LIMIT" };
    }
    return { allowed: true };
  }

  private recordUnlocked(params: { domain_id: string; actorKey: string; groupKey?: string; sourceKey?: string; now: number }): void {
    const now = params.now;
    const nowIso = new Date(now).toISOString();
    const burstKey = this.scopeKey(params.domain_id, "burst", params.actorKey);
    const existing = this.db
      .prepare("SELECT counter, window_start_ms FROM rate_limits WHERE scope_key = ?")
      .get(burstKey) as { counter: number; window_start_ms: number } | undefined;
    if (!existing || now - existing.window_start_ms >= this.options.burstWindowMs) {
      this.db
        .prepare(
          `INSERT INTO rate_limits (scope_key, domain_id, bucket, counter, window_start_ms, cooldown_until_ms, updated_at)
           VALUES (?, ?, 'actor_burst', 1, ?, 0, ?)
           ON CONFLICT(scope_key)
           DO UPDATE SET counter = 1, window_start_ms = excluded.window_start_ms, updated_at = excluded.updated_at`
        )
        .run(burstKey, params.domain_id, now, nowIso);
    } else {
      this.db
        .prepare("UPDATE rate_limits SET counter = counter + 1, updated_at = ? WHERE scope_key = ?")
        .run(nowIso, burstKey);
    }
    if (params.groupKey) {
      const k = this.scopeKey(params.domain_id, "group", params.groupKey);
      this.db
        .prepare(
          `INSERT INTO rate_limits (scope_key, domain_id, bucket, counter, window_start_ms, cooldown_until_ms, updated_at)
           VALUES (?, ?, 'group_active', 1, ?, 0, ?)
           ON CONFLICT(scope_key) DO UPDATE SET counter = counter + 1, updated_at = excluded.updated_at`
        )
        .run(k, params.domain_id, now, nowIso);
    }
    if (params.sourceKey) {
      const k = this.scopeKey(params.domain_id, "source", params.sourceKey);
      this.db
        .prepare(
          `INSERT INTO rate_limits (scope_key, domain_id, bucket, counter, window_start_ms, cooldown_until_ms, updated_at)
           VALUES (?, ?, 'source_queue', 1, ?, 0, ?)
           ON CONFLICT(scope_key) DO UPDATE SET counter = counter + 1, updated_at = excluded.updated_at`
        )
        .run(k, params.domain_id, now, nowIso);
    }
  }

  check(params: { domain_id: string; actorKey: string; groupKey?: string; sourceKey?: string; now?: number }): AdmissionLimiterDecision {
    return this.checkUnlocked({ ...params, now: params.now ?? Date.now() });
  }

  recordAccepted(params: { domain_id: string; actorKey: string; groupKey?: string; sourceKey?: string; now?: number }): void {
    this.runInTx(() => this.recordUnlocked({ ...params, now: params.now ?? Date.now() }));
  }

  /**
   * Atomically checks all limits and records acceptance in a single IMMEDIATE transaction.
   */
  consume(params: { domain_id: string; actorKey: string; groupKey?: string; sourceKey?: string; now?: number }): AdmissionLimiterDecision {
    const now = params.now ?? Date.now();
    return this.runInTx(() => {
      const decision = this.checkUnlocked({ ...params, now });
      if (!decision.allowed) return decision;
      this.recordUnlocked({ ...params, now });
      return decision;
    });
  }

  release(params: { domain_id: string; groupKey?: string; sourceKey?: string; now?: number }): void {
    const nowIso = new Date(params.now ?? Date.now()).toISOString();
    this.runInTx(() => {
      if (params.groupKey) {
        this.db
          .prepare("UPDATE rate_limits SET counter = MAX(0, counter - 1), updated_at = ? WHERE scope_key = ?")
          .run(nowIso, this.scopeKey(params.domain_id, "group", params.groupKey));
      }
      if (params.sourceKey) {
        this.db
          .prepare("UPDATE rate_limits SET counter = MAX(0, counter - 1), updated_at = ? WHERE scope_key = ?")
          .run(nowIso, this.scopeKey(params.domain_id, "source", params.sourceKey));
      }
    });
  }
}

export interface QueueDispatch {
  work_id: string;
  generation: number;
  lease_token: string;
  attempt: number;
  lease_until: string;
  event_key: string;
}

export class QueueScheduler {
  constructor(private readonly ledger: LocalD1Ledger) {}

  dispatch(params: {
    domain_id: string;
    worker_id: string;
    kinds?: Array<"skill_scan" | "ai_review" | "publish" | "video_render">;
    ttlSeconds?: number;
    now?: Date;
  }): QueueDispatch | null {
    const lease = this.ledger.acquireLease(params);
    if (!lease) return null;
    return {
      ...lease,
      event_key: `work.${lease.work_id}.generation.${lease.generation}`
    };
  }

  heartbeat(params: Parameters<LocalD1Ledger["heartbeatLease"]>[0]): ReturnType<LocalD1Ledger["heartbeatLease"]> {
    return this.ledger.heartbeatLease(params);
  }

  reconcile(now?: Date): ReturnType<LocalD1Ledger["reconcile"]> {
    return this.ledger.reconcile(now);
  }
}

export interface AdmissionLimiterOptions {
  maxGroupActive?: number;
  maxActorBurst?: number;
  burstWindowMs?: number;
  invalidCooldownMs?: number;
  maxSourceQueue?: number;
}

export interface AdmissionLimiterDecision {
  allowed: boolean;
  reason?: "GROUP_ACTIVE_LIMIT" | "ACTOR_BURST_LIMIT" | "INVALID_URL_COOLDOWN" | "SOURCE_QUEUE_LIMIT" | "INTAKE_STOPPED";
}

/** In-memory front-door limiter. The durable quota remains in LocalD1Ledger. */
export class AdmissionRateLimiter {
  private readonly actorEvents = new Map<string, number[]>();
  private readonly invalidUntil = new Map<string, number>();
  private readonly groupActive = new Map<string, number>();
  private readonly sourceQueue = new Map<string, number>();
  private stopped = false;
  private readonly options: Required<AdmissionLimiterOptions>;

  constructor(options: AdmissionLimiterOptions = {}) {
    this.options = {
      maxGroupActive: options.maxGroupActive ?? 8,
      maxActorBurst: options.maxActorBurst ?? 5,
      burstWindowMs: options.burstWindowMs ?? 60_000,
      invalidCooldownMs: options.invalidCooldownMs ?? 5 * 60_000,
      maxSourceQueue: options.maxSourceQueue ?? 100
    };
  }

  setStopped(stopped: boolean): void {
    this.stopped = stopped;
  }

  markInvalid(actorKey: string, now = Date.now()): void {
    this.invalidUntil.set(actorKey, now + this.options.invalidCooldownMs);
  }

  check(params: { actorKey: string; groupKey?: string; sourceKey?: string; now?: number }): AdmissionLimiterDecision {
    const now = params.now ?? Date.now();
    if (this.stopped) return { allowed: false, reason: "INTAKE_STOPPED" };
    if ((this.invalidUntil.get(params.actorKey) ?? 0) > now) return { allowed: false, reason: "INVALID_URL_COOLDOWN" };
    const events = (this.actorEvents.get(params.actorKey) ?? []).filter((at) => at > now - this.options.burstWindowMs);
    if (events.length >= this.options.maxActorBurst) return { allowed: false, reason: "ACTOR_BURST_LIMIT" };
    if (params.groupKey && (this.groupActive.get(params.groupKey) ?? 0) >= this.options.maxGroupActive) return { allowed: false, reason: "GROUP_ACTIVE_LIMIT" };
    if (params.sourceKey && (this.sourceQueue.get(params.sourceKey) ?? 0) >= this.options.maxSourceQueue) return { allowed: false, reason: "SOURCE_QUEUE_LIMIT" };
    return { allowed: true };
  }

  recordAccepted(params: { actorKey: string; groupKey?: string; sourceKey?: string; now?: number }): void {
    const now = params.now ?? Date.now();
    this.actorEvents.set(params.actorKey, [...(this.actorEvents.get(params.actorKey) ?? []), now]);
    if (params.groupKey) this.groupActive.set(params.groupKey, (this.groupActive.get(params.groupKey) ?? 0) + 1);
    if (params.sourceKey) this.sourceQueue.set(params.sourceKey, (this.sourceQueue.get(params.sourceKey) ?? 0) + 1);
  }

  release(params: { groupKey?: string; sourceKey?: string }): void {
    if (params.groupKey) this.groupActive.set(params.groupKey, Math.max(0, (this.groupActive.get(params.groupKey) ?? 0) - 1));
    if (params.sourceKey) this.sourceQueue.set(params.sourceKey, Math.max(0, (this.sourceQueue.get(params.sourceKey) ?? 0) - 1));
  }
}
