import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalSerialize, sha256Hex, type PublicReportV1 } from "@soirepo/contracts";

export interface WorkerLeaseSpec {
  domain_id: string;
  work_kind: string;
  target_key: string;
  scope_id: string;
  analysis_key: string;
  snapshot_hash: string;
  repository_id: string;
  repository: string;
  target_kind: string;
  scope_path: string;
  commit_sha: string;
  base_commit: string | null;
  package_digest: string | null;
  license_state: string;
}

export interface WorkerLease {
  work_id: string;
  lease_token: string;
  generation: number;
  attempt: number;
  lease_until: string;
  spec?: WorkerLeaseSpec;
}

export interface WorkerExecutionOutcome {
  outcome: "ready" | "held" | "failed";
  report?: PublicReportV1;
  error_code?: string;
}

export interface WorkerApiClient {
  acquireLease(pool: "review" | "publish" | "video"): Promise<WorkerLease | null>;
  heartbeat(workId: string, generation: number, leaseToken: string): Promise<{ http_status: number }>;
  submitResult(params: {
    work_id: string;
    generation: number;
    lease_token: string;
    outcome: "ready" | "held" | "failed";
    report?: PublicReportV1;
    expected_digest?: string;
    error_code?: string;
  }): Promise<{ http_status: number; quota_status?: string; reason?: string }>;
}

export function createHttpWorkerApiClient(params: {
  baseUrl: string;
  bearerToken: string;
  workerId?: string;
  domainId?: string;
  fetchImpl?: typeof fetch;
}): WorkerApiClient {
  const baseUrl = params.baseUrl.replace(/\/$/, "");
  const fetchImpl = params.fetchImpl ?? fetch;
  const authHeader = { Authorization: `Bearer ${params.bearerToken}`, "Content-Type": "application/json" };

  return {
    async acquireLease(pool) {
      const res = await fetchImpl(`${baseUrl}/internal/v1/leases`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ pool, domain_id: params.domainId ?? "public", worker_id: params.workerId ?? "external-worker" })
      });
      if (res.status === 204) return null;
      if (!res.ok) throw new Error(`LEASE_ACQUIRE_HTTP_${res.status}`);
      return (await res.json()) as WorkerLease;
    },
    async heartbeat(workId, generation, leaseToken) {
      const res = await fetchImpl(`${baseUrl}/internal/v1/jobs/${encodeURIComponent(workId)}/heartbeat`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ generation, lease_token: leaseToken, worker_id: params.workerId ?? "external-worker" })
      });
      return { http_status: res.status };
    },
    async submitResult(payload) {
      const res = await fetchImpl(`${baseUrl}/internal/v1/jobs/${encodeURIComponent(payload.work_id)}/result`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ ...payload, worker_id: params.workerId ?? "external-worker" })
      });
      return (await res.json()) as { http_status: number; quota_status?: string; reason?: string };
    }
  };
}

const VALID_WORK_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

/**
 * 02.4a–02.4b & R3c: Standalone external worker process (runs outside GitHub Actions).
 * - Pulls leases over authenticated internal HTTP API.
 * - Isolates every attempt in its own mktemp scratch directory and always cleans up on exit/error.
 * - Sends periodic heartbeats during execution and aborts submission on 409/410 stale/canceled leases.
 */
export class StandaloneExternalWorker {
  private readonly scratchDirsCreated: string[] = [];

  constructor(
    private readonly client: WorkerApiClient,
    private readonly pool: "review" | "publish" | "video",
    private readonly executor: (
      lease: WorkerLease,
      attemptDir: string,
      signal: AbortSignal
    ) => Promise<WorkerExecutionOutcome>,
    private readonly scratchRoot = os.tmpdir(),
    private readonly options: { heartbeatIntervalMs?: number } = {}
  ) {}

  getCreatedScratchDirs(): string[] {
    return [...this.scratchDirsCreated];
  }

  async runOnce(): Promise<{ processed: boolean; work_id?: string; submit_status?: number; scratch_cleaned?: boolean }> {
    const lease = await this.client.acquireLease(this.pool);
    if (!lease) return { processed: false };

    if (!VALID_WORK_ID_RE.test(lease.work_id)) {
      throw new Error(`INVALID_LEASE_WORK_ID:${lease.work_id}`);
    }
    if (!Number.isSafeInteger(lease.generation) || lease.generation <= 0) {
      throw new Error(`INVALID_LEASE_GENERATION:${lease.generation}`);
    }

    fs.mkdirSync(this.scratchRoot, { recursive: true, mode: 0o755 });
    const realScratchRoot = fs.realpathSync(this.scratchRoot);
    const attemptDir = fs.mkdtempSync(
      path.join(realScratchRoot, `soirepo-attempt-${lease.work_id}-g${lease.generation}-`)
    );
    const realAttemptDir = fs.realpathSync(attemptDir);
    if (
      realAttemptDir === realScratchRoot ||
      !realAttemptDir.startsWith(`${realScratchRoot}${path.sep}`)
    ) {
      fs.rmSync(attemptDir, { recursive: true, force: true });
      throw new Error("SCRATCH_DIR_CONTAINMENT_VIOLATION");
    }
    // Container scanners run as unprivileged UID 65532:65532 with a read-only bind mount;
    // mkdtempSync defaults to 0o700 which blocks UID 65532 on Linux.
    fs.chmodSync(realAttemptDir, 0o755);
    this.scratchDirsCreated.push(realAttemptDir);

    const controller = new AbortController();
    let abortedStatus: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    try {
      const hb = await this.client.heartbeat(lease.work_id, lease.generation, lease.lease_token);
      if (hb.http_status !== 200) {
        return { processed: true, work_id: lease.work_id, submit_status: hb.http_status, scratch_cleaned: true };
      }

      const hbInterval = this.options.heartbeatIntervalMs ?? 30_000;
      if (hbInterval > 0) {
        timer = setInterval(() => {
          void this.client
            .heartbeat(lease.work_id, lease.generation, lease.lease_token)
            .then((res) => {
              if (res.http_status !== 200) {
                abortedStatus = res.http_status;
                controller.abort();
              }
            })
            .catch(() => {
              abortedStatus = 503;
              controller.abort();
            });
        }, hbInterval);
      }

      const execResult = await this.executor(lease, realAttemptDir, controller.signal);
      if (controller.signal.aborted || abortedStatus !== undefined) {
        return {
          processed: true,
          work_id: lease.work_id,
          submit_status: abortedStatus ?? 409,
          scratch_cleaned: true
        };
      }

      const finalHb = await this.client.heartbeat(lease.work_id, lease.generation, lease.lease_token);
      if (finalHb.http_status !== 200) {
        return {
          processed: true,
          work_id: lease.work_id,
          submit_status: finalHb.http_status,
          scratch_cleaned: true
        };
      }

      const digest =
        execResult.report !== undefined
          ? `sha256:${sha256Hex(canonicalSerialize(execResult.report))}`
          : undefined;
      const submitted = await this.client.submitResult({
        work_id: lease.work_id,
        generation: lease.generation,
        lease_token: lease.lease_token,
        outcome: execResult.outcome,
        report: execResult.report,
        expected_digest: digest,
        error_code: execResult.error_code
      });
      return {
        processed: true,
        work_id: lease.work_id,
        submit_status: submitted.http_status,
        scratch_cleaned: true
      };
    } finally {
      if (timer) clearInterval(timer);
      // R3c: Immediately purge source/scene/scratch directory owned by this attempt
      fs.rmSync(realAttemptDir, { recursive: true, force: true });
    }
  }
}

/**
 * R3c: Watchdog sweeping orphaned attempt scratch directories older than maxAgeMinutes (default 60m).
 */
export function sweepOrphanAttemptDirs(scratchRoot: string, maxAgeMinutes = 60, nowMs = Date.now()): string[] {
  const removed: string[] = [];
  if (!fs.existsSync(scratchRoot)) return removed;
  const cutoffMs = nowMs - maxAgeMinutes * 60 * 1000;
  for (const name of fs.readdirSync(scratchRoot)) {
    if (!name.startsWith("soirepo-attempt-")) continue;
    const full = path.join(scratchRoot, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory() && stat.mtimeMs <= cutoffMs) {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}
