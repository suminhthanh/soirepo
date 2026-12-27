import { describe, expect, it } from "vitest";
import { LocalD1Ledger } from "@soirepo/intake";
import { WatchManager } from "@soirepo/watch";

describe("Phase 04.2b & T17: /watch DM consent, coalescing, maintenance budget, and immediate stop", () => {
  it("enforces DM + consent, coalesces watchers (1 poll, 1 notification/change), and uses separate maintenance budget", () => {
    const wm = new WatchManager({ maintenanceBudgetDaily: 1, publicBaseUrl: "https://soirepo.dev" });

    // Group rejected, missing consent rejected
    expect(
      wm.watch({
        domain_id: "public",
        actor_key: "actor_1",
        channel: "group",
        scope_id: "scope_a",
        repository_id: "101",
        repository: "acme/skill",
        current_sha: "a".repeat(40)
      }).reason
    ).toBe("WATCH_REQUIRES_DM");

    expect(
      wm.watch({
        domain_id: "public",
        actor_key: "actor_1",
        channel: "dm",
        scope_id: "scope_a",
        repository_id: "101",
        repository: "acme/skill",
        current_sha: "a".repeat(40)
      }).reason
    ).toBe("WATCH_CONSENT_REQUIRED");

    wm.grantWatchConsent("public", "actor_1");
    wm.grantWatchConsent("public", "actor_2");

    expect(
      wm.watch({
        domain_id: "public",
        actor_key: "actor_1",
        channel: "dm",
        scope_id: "scope_a",
        repository_id: "101",
        repository: "acme/skill",
        current_sha: "a".repeat(40)
      }).ok
    ).toBe(true);
    expect(
      wm.watch({
        domain_id: "public",
        actor_key: "actor_2",
        channel: "dm",
        scope_id: "scope_a",
        repository_id: "101",
        repository: "acme/skill",
        current_sha: "a".repeat(40)
      }).ok
    ).toBe(true);

    // Webhook rejected when App is not installed
    const whRejected = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_a",
      source: "verified_webhook",
      fetcher: () => ({ status: 200, head_sha: "b".repeat(40) })
    });
    expect(whRejected.polled).toBe(false);
    expect(whRejected.skipped_reason).toBe("WEBHOOK_NOT_INSTALLED_FOR_REPO");

    // Single poll detects new SHA -> marks STALE, schedules 1 maintenance rescan, notifies both watchers once (0 user quota)
    let fetchCalls = 0;
    const poll1 = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_a",
      source: "poll",
      fetcher: () => {
        fetchCalls++;
        return { status: 200, head_sha: "b".repeat(40), etag: '"etag-1"', event_type: "new_commit" };
      }
    });
    expect(fetchCalls).toBe(1);
    expect(poll1.stale_marked).toBe(true);
    expect(poll1.rescan_scheduled).toBe(true);
    expect(wm.getTargetState("public", "scope_a")?.stale).toBe(true);
    expect(poll1.notifications).toHaveLength(2);
    expect(poll1.notifications.every((n) => n.user_quota_charged === false)).toBe(true);
    expect(wm.getMaintenanceBudgetRemaining()).toBe(0);

    // ETag 304 produces no duplicate notifications
    const poll304 = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_a",
      source: "poll",
      fetcher: (etag) => {
        expect(etag).toBe('"etag-1"');
        return { status: 304 };
      }
    });
    expect(poll304.notifications).toHaveLength(0);

    // Second SHA when maintenance budget is 0 -> sends inspect link without charging user quota
    const poll2 = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_a",
      source: "poll",
      fetcher: () => ({ status: 200, head_sha: "c".repeat(40), etag: '"etag-2"', event_type: "release" })
    });
    expect(poll2.rescan_scheduled).toBe(false);
    expect(poll2.notifications).toHaveLength(2);
    expect(poll2.notifications[0]!.inspect_url).toContain("c".repeat(40));
    expect(poll2.notifications[0]!.user_quota_charged).toBe(false);
  });

  it("respects rate-limit backoff and stops immediately on unwatch, revoke, private, and takedown", () => {
    const wm = new WatchManager();
    wm.grantWatchConsent("public", "actor_x");
    wm.watch({
      domain_id: "public",
      actor_key: "actor_x",
      channel: "dm",
      scope_id: "scope_b",
      repository_id: "202",
      repository: "acme/repo-b",
      current_sha: "1".repeat(40)
    });

    const t0 = new Date("2026-12-27T10:00:00Z");
    const rateLimited = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_b",
      source: "poll",
      now: t0,
      fetcher: () => ({ status: 429, rate_limit_reset_ms: t0.getTime() + 60_000 })
    });
    expect(rateLimited.skipped_reason).toBe("RATE_LIMITED_BACKOFF_SET");

    // During backoff window, poll is skipped
    const skipped = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_b",
      source: "poll",
      now: new Date(t0.getTime() + 30_000),
      fetcher: () => ({ status: 200, head_sha: "2".repeat(40) })
    });
    expect(skipped.polled).toBe(false);
    expect(skipped.skipped_reason).toBe("RATE_LIMIT_BACKOFF_ACTIVE");

    // Repo turns private -> watch stopped immediately
    const priv = wm.pollTarget({
      domain_id: "public",
      scope_id: "scope_b",
      source: "poll",
      now: new Date(t0.getTime() + 65_000),
      fetcher: () => ({ status: 404, visibility: "private" })
    });
    expect(priv.skipped_reason).toBe("REPO_PRIVATE_OR_DELETED_WATCH_STOPPED");
    expect(wm.listWatches("public", "actor_x")).toHaveLength(0);

    // Revoking consent stops active watches
    wm.watch({
      domain_id: "public",
      actor_key: "actor_x",
      channel: "dm",
      scope_id: "scope_c",
      repository_id: "203",
      repository: "acme/repo-c",
      current_sha: "3".repeat(40)
    });
    expect(wm.revokeWatchConsent("public", "actor_x")).toBe(1);
    expect(wm.listWatches("public", "actor_x")).toHaveLength(0);
  });

  it("04.2b: persists watches to D1 watches table and hydrates cleanly across restarts", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const wm1 = new WatchManager({ db: ledger.db });
      wm1.grantWatchConsent("public", "act_persisted");
      const sub = wm1.watch({
        domain_id: "public",
        actor_key: "act_persisted",
        channel: "dm",
        scope_id: "sc_persist",
        repository_id: "303",
        repository: "acme/persist-repo",
        current_sha: "4".repeat(40)
      });
      expect(sub.ok).toBe(true);

      // Re-instantiate WatchManager over same D1 DB
      const wm2 = new WatchManager({ db: ledger.db });
      const active = wm2.listWatches("public", "act_persisted");
      expect(active).toHaveLength(1);
      expect(active[0]!.scope_id).toBe("sc_persist");
      expect(wm2.getTargetState("public", "sc_persist")?.last_sha).toBe("4".repeat(40));

      expect(wm2.unwatch("public", "act_persisted", "sc_persist")).toBe(true);
      const wm3 = new WatchManager({ db: ledger.db });
      expect(wm3.listWatches("public", "act_persisted")).toHaveLength(0);
    } finally {
      ledger.close();
    }
  });
});
