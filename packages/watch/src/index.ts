import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@soirepo/contracts";

export interface WatchPreferences {
  new_commit: boolean;
  release: boolean;
  permission_increase: boolean;
  license_change: boolean;
  risk_downgrade: boolean;
}

export type WatchState = "active" | "revoked" | "stopped_private" | "stopped_takedown" | "unwatched";

export interface WatchSubscription {
  watch_id: string;
  domain_id: string;
  actor_key: string;
  scope_id: string;
  repository_id: string;
  repository: string;
  prefs: WatchPreferences;
  has_app_webhook: boolean;
  state: WatchState;
  created_at: string;
  updated_at: string;
}

export interface TargetHeadState {
  scope_id: string;
  repository: string;
  last_sha: string;
  last_etag: string | null;
  stale: boolean;
  backoff_until_ms: number;
}

export interface WatchNotification {
  notification_id: string;
  domain_id: string;
  actor_key: string;
  scope_id: string;
  event_type: keyof WatchPreferences;
  old_sha: string;
  new_sha: string;
  rescan_scheduled: boolean;
  inspect_url: string;
  user_quota_charged: false;
}

export interface PollTargetResult {
  scope_id: string;
  polled: boolean;
  skipped_reason?: string;
  stale_marked: boolean;
  rescan_dedup_key?: string;
  rescan_scheduled: boolean;
  notifications: WatchNotification[];
}

export interface HeadPollResponse {
  status: 200 | 304 | 403 | 404 | 429;
  head_sha?: string;
  etag?: string;
  visibility?: "public" | "private";
  event_type?: keyof WatchPreferences;
  rate_limit_reset_ms?: number;
}

const WATCH_EVENT_TYPES = new Set<keyof WatchPreferences>([
  "new_commit",
  "release",
  "permission_increase",
  "license_change",
  "risk_downgrade"
]);

function watchMapKey(domainId: string, actorKey: string, scopeId: string): string {
  return JSON.stringify([domainId, actorKey, scopeId]);
}

function actorMapKey(domainId: string, actorKey: string): string {
  return JSON.stringify([domainId, actorKey]);
}

function targetMapKey(domainId: string, scopeId: string): string {
  return JSON.stringify([domainId, scopeId]);
}

/**
 * 04.2b & T17: Proactive /watch manager with DM consent, ETag polling, rate-limit backoff,
 * watcher coalescing (1 poll + 1 notification per change per watcher), separate maintenance
 * rescan budget (never deducts user review quota), and immediate stop on unwatch/revoke/private/takedown.
 */
export class WatchManager {
  private readonly watches = new Map<string, WatchSubscription>();
  private readonly consents = new Set<string>();
  private readonly targets = new Map<string, TargetHeadState>();
  private readonly deliveredEvents = new Set<string>(); // dedup per watcher+change
  private readonly scheduledRescans = new Set<string>(); // dedup per scope+new_sha
  private maintenanceBudgetRemaining: number;
  private readonly db?: DatabaseSync;

  constructor(options: { maintenanceBudgetDaily?: number; publicBaseUrl?: string; db?: DatabaseSync } = {}) {
    this.maintenanceBudgetRemaining = options.maintenanceBudgetDaily ?? 10;
    this.publicBaseUrl = (options.publicBaseUrl ?? "https://soirepo.dev").replace(/\/$/, "");
    this.db = options.db;
    if (this.db) {
      this.hydrateFromDb();
    }
  }

  private hydrateFromDb(): void {
    if (!this.db) return;
    // Hydrate watch consent strictly from durable consents table excluding deletion tombstones
    const consentRows = this.db
      .prepare(
        `SELECT c.domain_id, c.actor_key
         FROM consents c
         WHERE c.purpose = 'watch' AND c.revoked_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM deletion_tombstones t
             WHERE t.domain_id = c.domain_id AND t.actor_key = c.actor_key
           )`
      )
      .all() as Array<{ domain_id: string; actor_key: string }>;
    for (const c of consentRows) {
      this.consents.add(actorMapKey(c.domain_id, c.actor_key));
    }

    const rows = this.db
      .prepare("SELECT watch_id, domain_id, actor_key, scope_id, repository_id, repository, prefs_json, has_app_webhook, last_known_sha, last_etag, state, created_at, updated_at FROM watches")
      .all() as Array<{
      watch_id: string;
      domain_id: string;
      actor_key: string;
      scope_id: string;
      repository_id: string;
      repository: string;
      prefs_json: string;
      has_app_webhook: number;
      last_known_sha: string | null;
      last_etag: string | null;
      state: WatchState;
      created_at: string;
      updated_at: string;
    }>;
    for (const r of rows) {
      const key = watchMapKey(r.domain_id, r.actor_key, r.scope_id);
      this.watches.set(key, {
        watch_id: r.watch_id,
        domain_id: r.domain_id,
        actor_key: r.actor_key,
        scope_id: r.scope_id,
        repository_id: r.repository_id,
        repository: r.repository,
        prefs: JSON.parse(r.prefs_json) as WatchPreferences,
        has_app_webhook: r.has_app_webhook === 1,
        state: r.state,
        created_at: r.created_at,
        updated_at: r.updated_at
      });
      const tKey = targetMapKey(r.domain_id, r.scope_id);
      if (!this.targets.has(tKey) && r.last_known_sha) {
        this.targets.set(tKey, {
          scope_id: r.scope_id,
          repository: r.repository,
          last_sha: r.last_known_sha,
          last_etag: r.last_etag,
          stale: false,
          backoff_until_ms: 0
        });
      }
    }
  }

  private persistWatch(sub: WatchSubscription, lastSha?: string | null, lastEtag?: string | null): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO watches (watch_id, domain_id, actor_key, scope_id, repository_id, repository, prefs_json, has_app_webhook, last_known_sha, last_etag, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain_id, actor_key, scope_id)
         DO UPDATE SET prefs_json = excluded.prefs_json, state = excluded.state, last_known_sha = COALESCE(excluded.last_known_sha, last_known_sha), last_etag = COALESCE(excluded.last_etag, last_etag), updated_at = excluded.updated_at`
      )
      .run(
        sub.watch_id,
        sub.domain_id,
        sub.actor_key,
        sub.scope_id,
        sub.repository_id,
        sub.repository,
        JSON.stringify(sub.prefs),
        sub.has_app_webhook ? 1 : 0,
        lastSha ?? null,
        lastEtag ?? null,
        sub.state,
        sub.created_at,
        sub.updated_at
      );
  }

  private readonly publicBaseUrl: string;

  grantWatchConsent(domainId: string, actorKey: string): void {
    this.consents.add(actorMapKey(domainId, actorKey));
    if (this.db) {
      const nowIso = new Date().toISOString();
      const tomb = this.db
        .prepare("SELECT 1 FROM deletion_tombstones WHERE domain_id = ? AND actor_key = ?")
        .get(domainId, actorKey);
      if (tomb) {
        this.consents.delete(actorMapKey(domainId, actorKey));
        return;
      }
      this.db
        .prepare("INSERT OR IGNORE INTO actors (domain_id, actor_key, key_version, created_at) VALUES (?, ?, 'v1', ?)")
        .run(domainId, actorKey, nowIso);
      this.db
        .prepare(
          `INSERT INTO consents (domain_id, actor_key, purpose, version, granted_at, revoked_at)
           VALUES (?, ?, 'watch', '1.0', ?, NULL)
           ON CONFLICT(domain_id, actor_key, purpose)
           DO UPDATE SET granted_at = excluded.granted_at, revoked_at = NULL`
        )
        .run(domainId, actorKey, nowIso);
    }
  }

  revokeWatchConsent(domainId: string, actorKey: string, now: Date = new Date()): number {
    this.consents.delete(actorMapKey(domainId, actorKey));
    if (this.db) {
      this.db
        .prepare("UPDATE consents SET revoked_at = ? WHERE domain_id = ? AND actor_key = ? AND purpose = 'watch'")
        .run(now.toISOString(), domainId, actorKey);
    }
    let stopped = 0;
    for (const w of this.watches.values()) {
      if (w.domain_id === domainId && w.actor_key === actorKey && w.state === "active") {
        w.state = "revoked";
        w.updated_at = now.toISOString();
        this.persistWatch(w);
        stopped++;
      }
    }
    return stopped;
  }

  watch(params: {
    domain_id: string;
    actor_key: string;
    channel: "dm" | "group";
    scope_id: string;
    repository_id: string;
    repository: string;
    current_sha: string;
    has_app_webhook?: boolean;
    prefs?: Partial<WatchPreferences>;
    now?: Date;
  }): { ok: boolean; reason?: string; watch?: WatchSubscription } {
    if (params.channel !== "dm") {
      return { ok: false, reason: "WATCH_REQUIRES_DM" };
    }
    if (!this.consents.has(actorMapKey(params.domain_id, params.actor_key))) {
      return { ok: false, reason: "WATCH_CONSENT_REQUIRED" };
    }
    const nowIso = (params.now ?? new Date()).toISOString();
    const key = watchMapKey(params.domain_id, params.actor_key, params.scope_id);
    const existing = this.watches.get(key);
    const prefs: WatchPreferences = {
      new_commit: params.prefs?.new_commit ?? true,
      release: params.prefs?.release ?? true,
      permission_increase: params.prefs?.permission_increase ?? true,
      license_change: params.prefs?.license_change ?? true,
      risk_downgrade: params.prefs?.risk_downgrade ?? true
    };

    if (existing && existing.state === "active") {
      existing.prefs = prefs;
      existing.updated_at = nowIso;
      this.persistWatch(existing, params.current_sha);
      return { ok: true, watch: existing };
    }

    const sub: WatchSubscription = {
      watch_id: `w_${sha256Hex(`${key}:${nowIso}`).slice(0, 14)}`,
      domain_id: params.domain_id,
      actor_key: params.actor_key,
      scope_id: params.scope_id,
      repository_id: params.repository_id,
      repository: params.repository,
      prefs,
      has_app_webhook: params.has_app_webhook === true,
      state: "active",
      created_at: nowIso,
      updated_at: nowIso
    };
    this.watches.set(key, sub);
    this.persistWatch(sub, params.current_sha);

    const tKey = targetMapKey(params.domain_id, params.scope_id);
    if (!this.targets.has(tKey)) {
      this.targets.set(tKey, {
        scope_id: params.scope_id,
        repository: params.repository,
        last_sha: params.current_sha,
        last_etag: null,
        stale: false,
        backoff_until_ms: 0
      });
    }

    return { ok: true, watch: sub };
  }

  unwatch(domainId: string, actorKey: string, scopeId: string, now: Date = new Date()): boolean {
    const key = watchMapKey(domainId, actorKey, scopeId);
    const existing = this.watches.get(key);
    if (!existing || existing.state !== "active") return false;
    existing.state = "unwatched";
    existing.updated_at = now.toISOString();
    this.persistWatch(existing);
    return true;
  }

  listWatches(domainId: string, actorKey: string): WatchSubscription[] {
    return [...this.watches.values()].filter(
      (w) => w.domain_id === domainId && w.actor_key === actorKey && w.state === "active"
    );
  }

  stopTargetForReason(
    domainId: string,
    scopeId: string,
    reason: "stopped_private" | "stopped_takedown",
    now: Date = new Date()
  ): number {
    let stopped = 0;
    for (const w of this.watches.values()) {
      if (w.domain_id === domainId && w.scope_id === scopeId && w.state === "active") {
        w.state = reason;
        w.updated_at = now.toISOString();
        this.persistWatch(w);
        stopped++;
      }
    }
    return stopped;
  }

  getTargetState(domainId: string, scopeId: string): TargetHeadState | undefined {
    return this.targets.get(targetMapKey(domainId, scopeId));
  }

  getMaintenanceBudgetRemaining(): number {
    return this.maintenanceBudgetRemaining;
  }

  /**
   * Poll a single target ONCE for all coalesced active watchers.
   * Webhook-backed repos only accept verified webhook events, not polling.
   */
  pollTarget(params: {
    domain_id: string;
    scope_id: string;
    source: "poll" | "verified_webhook";
    fetcher: (etag: string | null) => HeadPollResponse;
    now?: Date;
  }): PollTargetResult {
    const now = params.now ?? new Date();
    const tKey = targetMapKey(params.domain_id, params.scope_id);
    const target = this.targets.get(tKey);
    const activeWatchers = [...this.watches.values()].filter(
      (w) =>
        w.domain_id === params.domain_id &&
        w.scope_id === params.scope_id &&
        w.state === "active" &&
        this.consents.has(actorMapKey(w.domain_id, w.actor_key))
    );

    if (!target || activeWatchers.length === 0) {
      return {
        scope_id: params.scope_id,
        polled: false,
        skipped_reason: "NO_ACTIVE_WATCHERS",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    if (params.source === "verified_webhook" && !activeWatchers.some((w) => w.has_app_webhook)) {
      return {
        scope_id: params.scope_id,
        polled: false,
        skipped_reason: "WEBHOOK_NOT_INSTALLED_FOR_REPO",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    if (params.source === "poll" && now.getTime() < target.backoff_until_ms) {
      return {
        scope_id: params.scope_id,
        polled: false,
        skipped_reason: "RATE_LIMIT_BACKOFF_ACTIVE",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    const res = params.fetcher(target.last_etag);

    if (res.status === 429 || res.status === 403) {
      target.backoff_until_ms = res.rate_limit_reset_ms ?? now.getTime() + 15 * 60 * 1000;
      return {
        scope_id: params.scope_id,
        polled: true,
        skipped_reason: "RATE_LIMITED_BACKOFF_SET",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    if (res.status === 404 || res.visibility === "private") {
      this.stopTargetForReason(params.domain_id, params.scope_id, "stopped_private", now);
      return {
        scope_id: params.scope_id,
        polled: true,
        skipped_reason: "REPO_PRIVATE_OR_DELETED_WATCH_STOPPED",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    if (res.status === 304 || !res.head_sha || res.head_sha === target.last_sha) {
      if (res.etag) target.last_etag = res.etag;
      return {
        scope_id: params.scope_id,
        polled: true,
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    if (!/^[a-f0-9]{40}$/.test(res.head_sha)) {
      return {
        scope_id: params.scope_id,
        polled: true,
        skipped_reason: "INVALID_HEAD_SHA",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }
    const rawEventType = res.event_type ?? "new_commit";
    if (!WATCH_EVENT_TYPES.has(rawEventType)) {
      return {
        scope_id: params.scope_id,
        polled: true,
        skipped_reason: "INVALID_WATCH_EVENT_TYPE",
        stale_marked: false,
        rescan_scheduled: false,
        notifications: []
      };
    }

    // New SHA detected -> mark STALE first, deduplicate maintenance rescan, notify coalesced watchers
    const oldSha = target.last_sha;
    const newSha = res.head_sha;
    target.stale = true;
    target.last_sha = newSha;
    if (res.etag) target.last_etag = res.etag;
    for (const w of activeWatchers) {
      this.persistWatch(w, newSha, target.last_etag);
    }

    const rescanKey = JSON.stringify([params.domain_id, params.scope_id, newSha]);
    let rescanScheduled = false;
    if (!this.scheduledRescans.has(rescanKey) && this.maintenanceBudgetRemaining > 0) {
      this.maintenanceBudgetRemaining -= 1;
      this.scheduledRescans.add(rescanKey);
      rescanScheduled = true;
    }

    const eventType: keyof WatchPreferences = rawEventType;
    const notifications: WatchNotification[] = [];

    for (const w of activeWatchers) {
      if (!w.prefs[eventType]) continue;
      const dedupKey = JSON.stringify([w.watch_id, eventType, newSha]);
      if (this.deliveredEvents.has(dedupKey)) continue;
      this.deliveredEvents.add(dedupKey);

      notifications.push({
        notification_id: `wn_${sha256Hex(dedupKey).slice(0, 14)}`,
        domain_id: w.domain_id,
        actor_key: w.actor_key,
        scope_id: w.scope_id,
        event_type: eventType,
        old_sha: oldSha,
        new_sha: newSha,
        rescan_scheduled: rescanScheduled,
        inspect_url: `${this.publicBaseUrl}/inspect?repo=${encodeURIComponent(w.repository)}&sha=${newSha}`,
        user_quota_charged: false
      });
    }

    return {
      scope_id: params.scope_id,
      polled: true,
      stale_marked: true,
      rescan_dedup_key: rescanKey,
      rescan_scheduled: rescanScheduled,
      notifications
    };
  }
}
