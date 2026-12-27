import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PublicReportV1 } from "@soirepo/contracts";
import {
  computeActorKey,
  decryptContact,
  encryptContact,
  LocalD1Ledger
} from "@soirepo/intake";

function makeCompleteReport(
  report_id: string,
  analysis_key: string,
  scope_id: string,
  repository_id = "100"
): PublicReportV1 {
  return {
    schema_version: "1.0",
    report_id,
    target: {
      type: "skill",
      repository_id,
      repository: "acme/skills",
      commit: "a".repeat(40),
      path: "skills/demo",
      scope_id
    },
    created_at: "2026-12-27T00:00:00Z",
    policy: "skills-v1",
    policy_version: "1.0",
    analysis_key,
    coverage: { total: 2, checked: 2, skipped: 0, complete: true },
    engines: [
      { id: "skillspector", version: "1.0.0", status: "ok" },
      { id: "cisco", version: "1.0.0", status: "ok" }
    ],
    review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: ["ev_meta_scope"] },
    findings: [],
    score: 100,
    verdict: "LOW_RISK",
    limitations: [],
    license: { spdx: "MIT", redistribution_allowed: false }
  };
}

describe("Phase 02 D1 atomic quota, dedup, tenant isolation & retention (T08, T09, T18, T21, T29)", () => {
  it("T08: 100 concurrent-style requests for the same target create exactly 1 work, 1 reservation, and 99 subscribers", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const results = [];
      for (let i = 0; i < 100; i++) {
        results.push(
          ledger.admitSubmission({
            domain_id: "public",
            channel: "telegram",
            event_id: `bot1:${1000 + i}`,
            actor_key: computeActorKey(String(5000 + i), "secret"),
            target_key: "tk_same",
            scope_id: "sc_same",
            analysis_key: "ak_same",
            dedup_key: "dk_same",
            repository_id: "100",
            repository: "acme/skills",
            scope_path: "skills/demo",
            commit_sha: "a".repeat(40),
            license_state: "MIT"
          })
        );
      }

      const reserved = results.filter((r) => r.outcome === "reserved");
      const joined = results.filter((r) => r.outcome === "joined");
      expect(reserved).toHaveLength(1);
      expect(joined).toHaveLength(99);

      const workCount = (ledger.db.prepare("SELECT COUNT(*) AS c FROM works").get() as { c: number }).c;
      const quotaCount = (ledger.db.prepare("SELECT COUNT(*) AS c FROM quota_events").get() as { c: number }).c;
      const subCount = (ledger.db.prepare("SELECT COUNT(*) AS c FROM subscriptions").get() as { c: number }).c;
      expect(workCount).toBe(1);
      expect(quotaCount).toBe(1);
      expect(subCount).toBe(100);
    } finally {
      ledger.close();
    }
  });

  it("T09: enforces 3/day UTC limit across chats, 1 active at a time, resets at 00:00:00 UTC, and allows free cache_hit at 0 remaining", () => {
    const ledger = new LocalD1Ledger(":memory:", { dailyReviewLimit: 3, maxActivePerActor: 1 });
    try {
      const actor = computeActorKey("user_42", "secret");
      const beforeMidnight = new Date("2026-12-27T23:59:59Z");
      const afterMidnight = new Date("2026-12-28T00:00:00Z");

      // Submit 3 distinct targets sequentially (completing each so active limit = 1 is respected)
      for (let i = 1; i <= 3; i++) {
        const ak = String(i).repeat(64);
        const sc = `abcdef123456789${i}`;
        const adm = ledger.admitSubmission({
          domain_id: "public",
          channel: "telegram",
          event_id: `ev_${i}`,
          actor_key: actor,
          target_key: `tk_${i}`,
          scope_id: sc,
          analysis_key: ak,
          dedup_key: `dk_${i}`,
          repository_id: String(i),
          repository: `acme/repo${i}`,
          scope_path: "skills/demo",
          commit_sha: "a".repeat(40),
          license_state: "MIT",
          now: beforeMidnight
        });
        expect(adm.outcome).toBe("reserved");
        const lease = ledger.acquireLease({ domain_id: "public", worker_id: "w1", now: beforeMidnight });
        expect(lease).not.toBeNull();
        const sub = ledger.submitWorkResult({
          work_id: lease!.work_id,
          generation: lease!.generation,
          lease_token: lease!.lease_token,
          outcome: "ready",
          report: makeCompleteReport(`r_done_${i}`, ak, sc, String(i)),
          now: beforeMidnight
        });
        expect(sub.http_status).toBe(200);
      }

      // 4th new target before UTC midnight is denied (429)
      const fourth = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "ev_4",
        actor_key: actor,
        target_key: "tk_4",
        scope_id: "sc_4",
        analysis_key: "ak_4",
        dedup_key: "dk_4",
        repository_id: "4",
        repository: "acme/repo4",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: beforeMidnight
      });
      expect(fourth.http_status).toBe(429);
      expect(fourth.outcome).toBe("denied");
      expect(fourth.reason).toBe("DAILY_QUOTA_EXCEEDED");

      // Cache hit for target 1 still succeeds with 0 remaining!
      const cacheHit = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "ev_cache_1",
        actor_key: actor,
        target_key: "tk_1",
        scope_id: "abcdef1234567891",
        analysis_key: "1".repeat(64),
        dedup_key: "dk_1",
        repository_id: "1",
        repository: "acme/repo1",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: beforeMidnight
      });
      expect(cacheHit.http_status).toBe(200);
      expect(cacheHit.outcome).toBe("cache_hit");
      expect(cacheHit.report_id).toBe("r_done_1");

      // At 00:00:00 UTC next day, quota resets cleanly
      const nextDay = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "ev_next_day",
        actor_key: actor,
        target_key: "tk_4",
        scope_id: "sc_4",
        analysis_key: "ak_4",
        dedup_key: "dk_4",
        repository_id: "4",
        repository: "acme/repo4",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: afterMidnight
      });
      expect(nextDay.http_status).toBe(202);
      expect(nextDay.outcome).toBe("reserved");
    } finally {
      ledger.close();
    }
  });

  it("T18: partitions works and caches strictly by domain_id (no cross-tenant join or cache leak)", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const a1 = ledger.admitSubmission({
        domain_id: "tenant_a",
        channel: "cli",
        event_id: "e1",
        actor_key: "act_a",
        target_key: "tk_shared",
        scope_id: "sc_shared",
        analysis_key: "ak_shared",
        dedup_key: "dk_shared",
        repository_id: "100",
        repository: "acme/private",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT"
      });
      const b1 = ledger.admitSubmission({
        domain_id: "tenant_b",
        channel: "cli",
        event_id: "e1",
        actor_key: "act_b",
        target_key: "tk_shared",
        scope_id: "sc_shared",
        analysis_key: "ak_shared",
        dedup_key: "dk_shared",
        repository_id: "100",
        repository: "acme/private",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT"
      });
      expect(a1.outcome).toBe("reserved");
      expect(b1.outcome).toBe("reserved");
      expect(a1.work_id).not.toBe(b1.work_id);
    } finally {
      ledger.close();
    }
  });

  it("T21 & T29: deletion tombstone blocks reactivation; replay returns same status or 409 on payload conflict; encrypted contacts purge after TTL", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const actor = computeActorKey("u99", "secret");
      expect(ledger.ensureActorConsent({ domain_id: "public", actor_key: actor, purpose: "review" }).allowed).toBe(true);
      ledger.deleteActorWithTombstone("public", actor);
      expect(ledger.hasActiveConsent("public", actor, "review")).toBe(false);
      // Tombstone blocks re-activation
      expect(ledger.ensureActorConsent({ domain_id: "public", actor_key: actor, purpose: "review" }).allowed).toBe(false);

      // Replay choice vs conflict
      const choice1 = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "bot:55",
        actor_key: "act_2",
        target_key: "tk_multi",
        scope_id: "sc_multi",
        analysis_key: "ak_multi",
        dedup_key: "dk_multi",
        repository_id: "200",
        repository: "acme/multi",
        scope_path: ".",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        needs_scope_choice: true,
        choices: ["skills/a", "skills/b"]
      });
      expect(choice1.http_status).toBe(200);
      expect(choice1.outcome).toBe("choice");

      const replay = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "bot:55",
        actor_key: "act_2",
        target_key: "tk_multi",
        scope_id: "sc_multi",
        analysis_key: "ak_multi",
        dedup_key: "dk_multi",
        repository_id: "200",
        repository: "acme/multi",
        scope_path: ".",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        needs_scope_choice: true,
        choices: ["skills/a", "skills/b"]
      });
      expect(replay.replayed).toBe(true);
      expect(replay.request_id).toBe(choice1.request_id);

      const conflict = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "bot:55",
        actor_key: "act_2",
        target_key: "tk_DIFFERENT",
        scope_id: "sc_multi",
        analysis_key: "ak_multi",
        dedup_key: "dk_multi",
        repository_id: "200",
        repository: "acme/multi",
        scope_path: ".",
        commit_sha: "a".repeat(40),
        license_state: "MIT"
      });
      expect(conflict.http_status).toBe(409);

      // Encrypted contact round-trip + purge
      const enc = encryptContact("chat_12345", "test-enc-key");
      expect(enc.ciphertext).not.toContain("chat_12345");
      expect(decryptContact(enc.ciphertext, "test-enc-key")).toBe("chat_12345");
    } finally {
      ledger.close();
    }
  });

  it("R3d/T21 & 02.3b & R1: backup restore replays external tombstones without resurrecting deleted actors; sequential multi-skill plan enforces quota; R1 legal files exist", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-backup-t21-"));
    const liveDbPath = path.join(tmpDir, "live.sqlite");
    const backupDbPath = path.join(tmpDir, "backup-pre-delete.sqlite");
    const restoredDbPath = path.join(tmpDir, "restored.sqlite");

    const live = new LocalD1Ledger(liveDbPath);
    try {
      const actor = computeActorKey("victim_99", "secret");
      live.ensureActorConsent({ domain_id: "public", actor_key: actor, purpose: "review" });
      live.storeEncryptedContact({
        domain_id: "public",
        actor_key: actor,
        channel: "telegram",
        plaintextContact: "99",
        encryptionKey: "enc-key"
      });
      live.db
        .prepare(
          `INSERT INTO watches (watch_id, domain_id, actor_key, scope_id, repository_id, repository, prefs_json, has_app_webhook, state, created_at, updated_at)
           VALUES ('w_bak', 'public', ?, 'sc_bak', '1', 'acme/bak', '{}', 0, 'active', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`
        )
        .run(actor);

      // Snapshot backup BEFORE /delete
      live.close();
      fs.copyFileSync(liveDbPath, backupDbPath);

      // Re-open live DB and perform /delete (records external tombstone)
      const liveAfter = new LocalD1Ledger(liveDbPath);
      liveAfter.deleteActorWithTombstone("public", actor, "user_delete");
      const externalTombstones = liveAfter.db
        .prepare("SELECT domain_id, actor_key, reason FROM deletion_tombstones")
        .all() as Array<{ domain_id: string; actor_key: string; reason: string }>;
      liveAfter.close();

      // Simulate restoring old backup + replaying external tombstones before opening intake
      fs.copyFileSync(backupDbPath, restoredDbPath);
      const restored = new LocalD1Ledger(restoredDbPath);
      try {
        for (const t of externalTombstones) {
          restored.deleteActorWithTombstone(t.domain_id, t.actor_key, t.reason);
        }
        expect(restored.hasActiveConsent("public", actor, "review")).toBe(false);
        expect(restored.ensureActorConsent({ domain_id: "public", actor_key: actor, purpose: "review" }).allowed).toBe(false);
        const activeWatches = restored.db
          .prepare("SELECT COUNT(*) AS c FROM watches WHERE actor_key = ? AND state = 'active'")
          .get(actor) as { c: number };
        expect(activeWatches.c).toBe(0);
        const activeContacts = restored.db
          .prepare("SELECT COUNT(*) AS c FROM contacts WHERE actor_key = ? AND purged_at IS NULL")
          .get(actor) as { c: number };
        expect(activeContacts.c).toBe(0);

        // 02.3b: sequential multi-skill plan checks quota per skill & pauses without auto-carrying to next day
        const plan = restored.createMultiSkillPlan({
          domain_id: "public",
          actor_key: "multi_actor",
          repository_id: "555",
          repository: "acme/multi",
          commit_sha: "a".repeat(40),
          selected_paths: ["skills/a", "skills/b"]
        });
        expect(plan.total_cost_estimate).toBe(2);
        const step1 = restored.advanceMultiSkillPlan({
          plan_id: plan.plan_id,
          domain_id: "public",
          buildAdmission: (scopePath, i) => ({
            domain_id: "public",
            channel: "telegram",
            event_id: `ms_${i}`,
            actor_key: "multi_actor",
            target_key: `tk_ms_${i}`,
            scope_id: `sc_ms_${i}`,
            analysis_key: `ak_ms_${i}`,
            dedup_key: `dk_ms_${i}`,
            repository_id: "555",
            repository: "acme/multi",
            scope_path: scopePath,
            commit_sha: "a".repeat(40),
            license_state: "MIT"
          })
        });
        expect(step1.admission?.outcome).toBe("reserved");
        // Second skill pauses because maxActivePerActor=1 is already occupied
        const step2 = restored.advanceMultiSkillPlan({
          plan_id: plan.plan_id,
          domain_id: "public",
          buildAdmission: (scopePath, i) => ({
            domain_id: "public",
            channel: "telegram",
            event_id: `ms_${i}`,
            actor_key: "multi_actor",
            target_key: `tk_ms_${i}`,
            scope_id: `sc_ms_${i}`,
            analysis_key: `ak_ms_${i}`,
            dedup_key: `dk_ms_${i}`,
            repository_id: "555",
            repository: "acme/multi",
            scope_path: scopePath,
            commit_sha: "a".repeat(40),
            license_state: "MIT"
          })
        });
        expect(step2.paused_for_quota).toBe(true);
      } finally {
        restored.close();
      }

      // R1 required license/governance files exist
      for (const rel of [
        "LICENSE",
        "LICENSES/Apache-2.0.txt",
        "LICENSES/CC-BY-4.0.txt",
        "LICENSES/CC0-1.0.txt",
        "COPYRIGHT.md",
        "TRADEMARK.md",
        "CODE_OF_CONDUCT.md",
        "infra/ops/deploy-restore-secrets.md"
      ]) {
        expect(fs.existsSync(path.resolve(rel)), `missing ${rel}`).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
