import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PublicReportV1 } from "@soirepo/contracts";
import { D1AdmissionRateLimiter, LocalD1Ledger } from "@soirepo/intake";
import { FakeTelegramTransport } from "@soirepo/notifications";
import {
  createHttpWorkerApiClient,
  StandaloneExternalWorker,
  sweepOrphanAttemptDirs
} from "@soirepo/worker";
import { createGatewayFetchHandler, SoiRepoGateway } from "../../apps/gateway/src/index.js";

const incompleteReport: PublicReportV1 = {
  schema_version: "1.0",
  report_id: "r_inc_0001",
  target: {
    type: "skill",
    repository_id: "100",
    repository: "acme/skills",
    commit: "a".repeat(40),
    path: "skills/demo",
    scope_id: "abcdef1234567890"
  },
  created_at: "2026-12-27T00:00:00Z",
  policy: "skills-v1",
  analysis_key: "1".repeat(64),
  coverage: { total: 2, checked: 1, skipped: 1, complete: false },
  engines: [
    { id: "skillspector", version: "1.0.0", status: "ok" },
    { id: "cisco", version: "1.0.0", status: "timeout" }
  ],
  review: { status: "skipped", reason: "budget_exceeded" },
  findings: [],
  score: null,
  verdict: "INCOMPLETE",
  limitations: ["Engine timeout"],
  license: { spdx: "MIT", redistribution_allowed: false }
};

describe("Phase 02 queue, leases, cancel/lease CAS, outbox reconcile & held timeout (T11, T24, T25, T26)", () => {
  it("dispatches through the ledger-owned scheduler with a generation-bound event key", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const response = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "scheduler-event",
        actor_key: "actor_scheduler",
        target_key: "target_scheduler",
        scope_id: "scope_scheduler",
        analysis_key: "analysis_scheduler",
        dedup_key: "dedup_scheduler",
        repository_id: "1",
        repository: "acme/scheduler",
        scope_path: ".",
        commit_sha: "a".repeat(40),
        license_state: "MIT"
      });
      expect(response.outcome).toBe("reserved");
      const dispatch = ledger.scheduler().dispatch({ domain_id: "public", worker_id: "worker_scheduler", kinds: ["skill_scan"] });
      expect(dispatch?.work_id).toBe(response.work_id);
      expect(dispatch?.event_key).toContain(`generation.${dispatch?.generation}`);
    } finally {
      ledger.close();
    }
  });

  it("T11 & T25: recovers expired leases, rejects stale heartbeats/results, and re-emits sent-but-unacked outbox", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const t0 = new Date("2026-12-27T01:00:00Z");
      const adm = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_q1",
        actor_key: "act_1",
        target_key: "tk_1",
        scope_id: "sc_1",
        analysis_key: "ak_1",
        dedup_key: "dk_1",
        repository_id: "100",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: t0
      });
      expect(adm.outcome).toBe("reserved");

      // Relay marks sent, consumer crashes before ack, no lease acquired -> reconciler catches after 5 min (T25)
      const outboxRow = ledger.db.prepare("SELECT event_key FROM outbox WHERE work_id = ?").get(adm.work_id!) as {
        event_key: string;
      };
      ledger.markOutboxSent(outboxRow.event_key, t0);
      const rec1 = ledger.reconcile(new Date("2026-12-27T01:06:00Z"));
      expect(rec1.reemitted_outbox).toBe(1);

      // Worker 1 acquires lease, then stalls past TTL
      const lease1 = ledger.acquireLease({
        domain_id: "public",
        worker_id: "worker-1",
        ttlSeconds: 120,
        now: new Date("2026-12-27T01:07:00Z")
      });
      expect(lease1).not.toBeNull();

      // Reconciler recovers expired lease -> back to queued
      const rec2 = ledger.reconcile(new Date("2026-12-27T01:10:00Z"));
      expect(rec2.recovered_leases).toBe(1);

      // Worker 1's stale heartbeat and stale result are rejected (409)
      const staleHb = ledger.heartbeatLease({
        work_id: lease1!.work_id,
        generation: lease1!.generation,
        lease_token: lease1!.lease_token,
        now: new Date("2026-12-27T01:10:05Z")
      });
      expect(staleHb.http_status).toBe(409);

      const staleRes = ledger.submitWorkResult({
        work_id: lease1!.work_id,
        generation: lease1!.generation,
        lease_token: lease1!.lease_token,
        outcome: "failed",
        now: new Date("2026-12-27T01:10:05Z")
      });
      expect(staleRes.http_status).toBe(409);
    } finally {
      ledger.close();
    }
  });

  it("T24: initiator cancel while another subscriber exists keeps work running unless revoked before dispatch", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const a1 = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "e_init",
        actor_key: "initiator",
        target_key: "tk_shared",
        scope_id: "sc_shared",
        analysis_key: "ak_shared",
        dedup_key: "dk_shared",
        repository_id: "100",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT"
      });
      const a2 = ledger.admitSubmission({
        domain_id: "public",
        channel: "telegram",
        event_id: "e_sub",
        actor_key: "subscriber_2",
        target_key: "tk_shared",
        scope_id: "sc_shared",
        analysis_key: "ak_shared",
        dedup_key: "dk_shared",
        repository_id: "100",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT"
      });
      expect(a2.outcome).toBe("joined");

      // Initiator withdraws notification while subscriber_2 is still active -> work stays queued, no refund
      const c1 = ledger.cancelActorSubscription({
        domain_id: "public",
        work_id: a1.work_id!,
        actor_key: "initiator"
      });
      expect(c1.work_canceled).toBe(false);
      expect(c1.refunded).toBe(false);
      expect(c1.remaining_subscribers).toBe(1);

      // Force revoking initiator before dispatch cancels work and refunds once
      const c2 = ledger.cancelActorSubscription({
        domain_id: "public",
        work_id: a1.work_id!,
        actor_key: "initiator",
        forceRevokeInitiator: true
      });
      expect(c2.work_canceled).toBe(true);
      expect(c2.refunded).toBe(true);

      // Worker cannot lease canceled work
      expect(ledger.acquireLease({ domain_id: "public", worker_id: "w1" })).toBeNull();
    } finally {
      ledger.close();
    }
  });

  it("T26: INCOMPLETE result refunds once and does not occupy cache; held > 6h expires and refunds once", () => {
    const ledger = new LocalD1Ledger(":memory:");
    try {
      const t0 = new Date("2026-12-27T02:00:00Z");
      const a1 = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_inc",
        actor_key: "act_inc",
        target_key: "tk_inc",
        scope_id: "abcdef1234567890",
        analysis_key: "1".repeat(64),
        dedup_key: "dk_inc",
        repository_id: "100",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: t0
      });
      const lease = ledger.acquireLease({ domain_id: "public", worker_id: "w1", now: t0 })!;
      const res = ledger.submitWorkResult({
        work_id: lease.work_id,
        generation: lease.generation,
        lease_token: lease.lease_token,
        outcome: "ready",
        report: incompleteReport,
        now: t0
      });
      expect(res.http_status).toBe(200);
      expect(res.quota_status).toBe("refunded");

      // Next request does NOT hit cache because INCOMPLETE is not canonical cache
      const retry = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "ev_inc_retry",
        actor_key: "act_inc",
        target_key: "tk_inc",
        scope_id: "sc_inc",
        analysis_key: "ak_inc",
        dedup_key: "dk_inc",
        repository_id: "100",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: new Date("2026-12-27T02:05:00Z")
      });
      expect(retry.outcome).toBe("reserved");

      // Move to held -> after 6h reconcile expires and refunds once
      const lease2 = ledger.acquireLease({
        domain_id: "public",
        worker_id: "w2",
        now: new Date("2026-12-27T02:05:00Z")
      })!;
      ledger.submitWorkResult({
        work_id: lease2.work_id,
        generation: lease2.generation,
        lease_token: lease2.lease_token,
        outcome: "held",
        now: new Date("2026-12-27T02:06:00Z")
      });

      const rec = ledger.reconcile(new Date("2026-12-27T08:07:00Z"));
      expect(rec.expired_held).toBe(1);
      const quotaRow = ledger.db
        .prepare("SELECT status FROM quota_events WHERE work_id = ?")
        .get(lease2.work_id) as { status: string };
      expect(quotaRow.status).toBe("refunded");
    } finally {
      ledger.close();
    }
  });

  it("02.3a–02.4c & R3c/R4c: enforces 5-min transient cooldown, video quota bucket, pseudonym dual-read, durable D1 rate limiter, standalone worker HTTP loop, scratch sweep, retention purge & ticket workflow", async () => {
    const ledger = new LocalD1Ledger(":memory:", { maxSubscribersPerWork: 2 });
    const tmpScratch = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-worker-root-"));
    try {
      const t0 = new Date("2026-12-27T10:00:00Z");

      // 1. Pseudonym rotation dual-read prevents double quota on same UTC day
      ledger.registerActorKeyRotation("public", "v2_actor", "v1_actor", t0);
      const vid1 = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "vid_ev_1",
        actor_key: "v1_actor",
        target_key: "tk_v1",
        scope_id: "abcdef1234567890",
        analysis_key: "2".repeat(64),
        dedup_key: "dk_vid_1",
        repository_id: "200",
        repository: "acme/vid",
        scope_path: "skills/v",
        commit_sha: "b".repeat(40),
        license_state: "MIT",
        quota_bucket: "video",
        now: t0
      });
      expect(vid1.outcome).toBe("reserved");
      // Rotated key on same day hits 1/day video quota limit!
      const vid2 = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "vid_ev_2",
        actor_key: "v2_actor",
        target_key: "tk_v2",
        scope_id: "abcdef1234567891",
        analysis_key: "3".repeat(64),
        dedup_key: "dk_vid_2",
        repository_id: "201",
        repository: "acme/vid2",
        scope_path: "skills/v2",
        commit_sha: "c".repeat(40),
        license_state: "MIT",
        quota_bucket: "video",
        now: t0
      });
      expect(vid2.http_status).toBe(429);
      expect(vid2.reason).toBe("DAILY_VIDEO_QUOTA_EXCEEDED");

      // 2. StandaloneExternalWorker via Gateway HTTP Fetch handler + immediate scratch cleanup
      const rev1 = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "rev_ev_1",
        actor_key: "act_worker",
        target_key: "tk_rev_1",
        scope_id: "abcdef1234567890",
        analysis_key: "1".repeat(64),
        dedup_key: "dk_rev_1",
        repository_id: "100",
        repository: "acme/skills",
        scope_path: "skills/demo",
        commit_sha: "a".repeat(40),
        license_state: "MIT",
        now: t0
      });
      expect(rev1.outcome).toBe("reserved");

      const gateway = new SoiRepoGateway(
        {
          bot_id: "b1",
          webhook_secret: "s1",
          hmac_secret: "hmac_secret_worker_test",
          contact_encryption_key: "contact_enc_key_worker_test",
          github_webhook_secret: "g1",
          public_base_url: "https://soirepo.dev"
        },
        ledger,
        new FakeTelegramTransport()
      );
      const handler = createGatewayFetchHandler({
        gateway,
        ledger,
        nowFn: () => t0,
        auth: {
          intakeToken: "int_secret",
          workerTokens: { wrk_secret: { worker_id: "ext-vm-1", allowed_pools: ["review"] } }
        }
      });
      const client = createHttpWorkerApiClient({
        baseUrl: "https://internal.soirepo.local",
        bearerToken: "wrk_secret",
        fetchImpl: (input, init) => handler.fetch(new Request(input, init))
      });

      const worker = new StandaloneExternalWorker(
        client,
        "review",
        async (_lease, attemptDir) => {
          fs.writeFileSync(path.join(attemptDir, "scratch.tmp"), "untrusted");
          return {
            outcome: "ready",
            report: {
              ...incompleteReport,
              report_id: "r_worker_ok_01",
              coverage: { total: 2, checked: 2, skipped: 0, complete: true },
              engines: [
                { id: "skillspector", version: "1.0.0", status: "ok" },
                { id: "cisco", version: "1.0.0", status: "ok" }
              ],
              review: { status: "ok", locale: "vi", summary: "OK", evidence_ids: ["ev_meta_scope"] },
              score: 98,
              verdict: "LOW_RISK",
              limitations: []
            }
          };
        },
        tmpScratch
      );

      const ran = await worker.runOnce();
      expect(ran.processed).toBe(true);
      expect(ran.submit_status).toBe(200);
      // Verify per-attempt scratch dir was deleted immediately
      for (const dir of worker.getCreatedScratchDirs()) {
        expect(fs.existsSync(dir)).toBe(false);
      }

      // Orphan scratch sweep (>60 min)
      const orphanDir = path.join(tmpScratch, "soirepo-attempt-old-g1-abc");
      fs.mkdirSync(orphanDir, { recursive: true });
      const oldTime = new Date(Date.now() - 120 * 60 * 1000);
      fs.utimesSync(orphanDir, oldTime, oldTime);
      expect(sweepOrphanAttemptDirs(tmpScratch, 60)).toContain("soirepo-attempt-old-g1-abc");

      // 3. Transient failure 5-min cooldown + durable D1 rate limiter + retention purge + tickets
      ledger.recordFailureCooldown({
        domain_id: "public",
        analysis_key: "9".repeat(64),
        error_kind: "transient",
        reason_code: "UPSTREAM_503",
        cooldownMinutes: 5,
        now: t0
      });
      const blockedCooldown = ledger.admitSubmission({
        domain_id: "public",
        channel: "cli",
        event_id: "cd_1",
        actor_key: "act_cd",
        target_key: "tk_cd",
        scope_id: "abcdef1234567899",
        analysis_key: "9".repeat(64),
        dedup_key: "dk_cd",
        repository_id: "900",
        repository: "acme/cd",
        scope_path: "skills/cd",
        commit_sha: "d".repeat(40),
        license_state: "MIT",
        now: new Date("2026-12-27T10:02:00Z")
      });
      expect(blockedCooldown.http_status).toBe(429);
      expect(blockedCooldown.reason).toContain("TRANSIENT_FAILURE_COOLDOWN");

      const d1Limiter = new D1AdmissionRateLimiter(ledger.db, { maxActorBurst: 1 });
      expect(d1Limiter.check({ domain_id: "public", actorKey: "a1", now: 1000 }).allowed).toBe(true);
      d1Limiter.recordAccepted({ domain_id: "public", actorKey: "a1", now: 1000 });
      expect(d1Limiter.check({ domain_id: "public", actorKey: "a1", now: 1005 }).reason).toBe("ACTOR_BURST_LIMIT");

      const purge = ledger.runRetentionPurge(new Date("2027-01-05T00:00:00Z"));
      expect(purge.purged_inbox).toBeGreaterThanOrEqual(1);

      const tkt = ledger.createTicket({
        domain_id: "public",
        ticket_type: "appeal",
        actor_ref: "act_appeal",
        report_id: "r_worker_ok_01",
        summary: "Disputed finding",
        now: t0
      });
      expect(ledger.transitionTicket({ ticket_id: tkt.ticket_id, domain_id: "public", next_state: "triage", reviewer: "rev1", actor_role: "reviewer", now: t0 }).ok).toBe(true);
      expect(ledger.transitionTicket({ ticket_id: tkt.ticket_id, domain_id: "public", next_state: "reviewed", reviewer: "rev1", actor_role: "reviewer", now: t0 }).ok).toBe(true);
      // Same reviewer cannot self-approve a disputed correction
      expect(
        ledger.transitionTicket({ ticket_id: tkt.ticket_id, domain_id: "public", next_state: "corrected", reviewer: "rev1", actor_role: "reviewer", second_reviewer: "rev1", now: t0 }).ok
      ).toBe(false);
      // Distinct second reviewer succeeds
      expect(
        ledger.transitionTicket({ ticket_id: tkt.ticket_id, domain_id: "public", next_state: "corrected", reviewer: "rev1", actor_role: "moderator", second_reviewer: "rev2", now: t0 }).ok
      ).toBe(true);
    } finally {
      ledger.close();
      fs.rmSync(tmpScratch, { recursive: true, force: true });
    }
  });
});
