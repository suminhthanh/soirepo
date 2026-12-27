import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * 05.3e: Isolated media worker concurrency & review-SLO protector.
 * - Enforces VIDEO_MAX_PARALLEL=2 on an independent pool (never takes review slots).
 * - Automatically pauses video intake if review P95 latency degrades > 10% above baseline.
 */
export class MediaWorkerPool {
  private activeRenders = 0;
  private readonly maxParallel: number;
  private readonly baselineReviewP95Ms: number;
  private currentReviewP95Ms: number;

  constructor(options: { maxParallel?: number; baselineReviewP95Ms?: number } = {}) {
    this.maxParallel = options.maxParallel ?? 2;
    this.baselineReviewP95Ms = options.baselineReviewP95Ms ?? 60_000;
    this.currentReviewP95Ms = this.baselineReviewP95Ms;
  }

  updateReviewP95(p95Ms: number): void {
    this.currentReviewP95Ms = p95Ms;
  }

  isPausedForReviewSlo(): boolean {
    return this.currentReviewP95Ms > this.baselineReviewP95Ms * 1.1;
  }

  acquireRenderSlot(): { acquired: boolean; reason?: string } {
    if (this.isPausedForReviewSlo()) {
      return { acquired: false, reason: "VIDEO_PAUSED_REVIEW_P95_DEGRADED" };
    }
    if (this.activeRenders >= this.maxParallel) {
      return { acquired: false, reason: "VIDEO_MAX_PARALLEL_REACHED" };
    }
    this.activeRenders++;
    return { acquired: true };
  }

  releaseRenderSlot(): void {
    if (this.activeRenders > 0) this.activeRenders--;
  }

  getActiveCount(): number {
    return this.activeRenders;
  }
}

export interface VideoStaleView {
  stale: boolean;
  label_vi: string;
  allow_regenerate: boolean;
}

export function evaluateVideoStaleness(videoReportRevision: number, latestReportRevision: number): VideoStaleView {
  const stale = videoReportRevision < latestReportRevision;
  return {
    stale,
    label_vi: stale
      ? `Video thuộc phiên bản báo cáo cũ (rev ${videoReportRevision} < rev ${latestReportRevision})`
      : `Video khớp phiên bản báo cáo hiện tại (rev ${videoReportRevision})`,
    allow_regenerate: stale
  };
}

/**
 * 05.3e: Independent video link delivery retry queue backed by D1 `video_deliveries`.
 * Bot delivery errors NEVER invalidate a published video; retries happen separately with backoff.
 */
export class VideoDeliveryRetryQueue {
  constructor(private readonly db: DatabaseSync) {}

  enqueue(params: {
    domain_id: string;
    video_key: string;
    actor_key: string;
    chat_ref: string;
    video_url: string;
    now?: Date;
  }): string {
    const nowIso = (params.now ?? new Date()).toISOString();
    const id = `vd_${crypto.randomBytes(6).toString("hex")}`;
    this.db
      .prepare(
        `INSERT INTO video_deliveries (delivery_id, domain_id, video_key, actor_key, chat_ref, video_url, state, attempts, next_retry_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
      )
      .run(id, params.domain_id, params.video_key, params.actor_key, params.chat_ref, params.video_url, nowIso, nowIso, nowIso);
    return id;
  }

  async processDue(
    sender: (row: { delivery_id: string; chat_ref: string; video_url: string }) => Promise<{ ok: boolean; error?: string }>,
    options: { maxAttempts?: number; now?: Date; leaseSeconds?: number } = {}
  ): Promise<{ sent: number; retried: number; failed: number }> {
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const maxAttempts = options.maxAttempts ?? 3;
    const leaseUntil = new Date(now.getTime() + (options.leaseSeconds ?? 120) * 1000).toISOString();

    // Atomically claim due deliveries by advancing next_retry_at to a short lease window and bumping attempts via CAS
    const claimed: Array<{ delivery_id: string; chat_ref: string; video_url: string; attempts: number }> = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const candidates = this.db
        .prepare(
          `SELECT delivery_id, chat_ref, video_url, attempts FROM video_deliveries
           WHERE state IN ('pending', 'retry_wait') AND next_retry_at <= ?`
        )
        .all(nowIso) as Array<{ delivery_id: string; chat_ref: string; video_url: string; attempts: number }>;

      for (const row of candidates) {
        const nextAttempt = row.attempts + 1;
        const cas = this.db
          .prepare(
            `UPDATE video_deliveries
             SET state = 'retry_wait', attempts = ?, next_retry_at = ?, updated_at = ?
             WHERE delivery_id = ? AND state IN ('pending', 'retry_wait') AND attempts = ? AND next_retry_at <= ?`
          )
          .run(nextAttempt, leaseUntil, nowIso, row.delivery_id, row.attempts, nowIso);
        if (cas.changes === 1) {
          claimed.push({ ...row, attempts: nextAttempt });
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    let sent = 0;
    let retried = 0;
    let failed = 0;
    for (const row of claimed) {
      const res = await sender(row);
      if (res.ok) {
        this.db
          .prepare(
            "UPDATE video_deliveries SET state = 'sent', last_error = NULL, updated_at = ? WHERE delivery_id = ? AND attempts = ?"
          )
          .run(nowIso, row.delivery_id, row.attempts);
        sent++;
      } else if (row.attempts >= maxAttempts) {
        this.db
          .prepare(
            "UPDATE video_deliveries SET state = 'failed', last_error = ?, updated_at = ? WHERE delivery_id = ? AND attempts = ?"
          )
          .run(res.error ?? "DELIVERY_FAILED", nowIso, row.delivery_id, row.attempts);
        failed++;
      } else {
        const nextRetry = new Date(now.getTime() + 60_000 * row.attempts).toISOString();
        this.db
          .prepare(
            "UPDATE video_deliveries SET state = 'retry_wait', next_retry_at = ?, last_error = ?, updated_at = ? WHERE delivery_id = ? AND attempts = ?"
          )
          .run(nextRetry, res.error ?? "TRANSIENT_DELIVERY_ERROR", nowIso, row.delivery_id, row.attempts);
        retried++;
      }
    }
    return { sent, retried, failed };
  }
}
