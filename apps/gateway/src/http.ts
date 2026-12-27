import crypto from "node:crypto";
import http from "node:http";
import type { PublicReportV1 } from "@soirepo/contracts";
import type { AdmissionRequest, LocalD1Ledger } from "@soirepo/intake";
import type { SoiRepoGateway } from "./index.js";

export interface WorkerTokenIdentity {
  worker_id: string;
  allowed_pools: Array<"review" | "publish" | "video">;
  allowed_domains?: string[];
}

export interface IntakeTokenIdentity {
  allowed_domains: string[];
  allowed_channels?: Array<"telegram" | "cli" | "web">;
}

export interface InternalAuthConfig {
  workerTokens: Record<string, WorkerTokenIdentity>;
  intakeToken: string;
  intakeTokens?: Record<string, IntakeTokenIdentity>;
}

function resolveIntakeToken(
  authHeader: string | undefined,
  auth: InternalAuthConfig,
  defaultDomain: string
): IntakeTokenIdentity | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const supplied = authHeader.slice("Bearer ".length);
  if (auth.intakeTokens) {
    for (const [token, identity] of Object.entries(auth.intakeTokens)) {
      const a = Buffer.from(supplied);
      const b = Buffer.from(token);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return identity;
      }
    }
  }
  if (safeBearerMatch(authHeader, auth.intakeToken)) {
    return { allowed_domains: [defaultDomain] };
  }
  return null;
}

function isWorkerAllowedForWorkKind(worker: WorkerTokenIdentity, workKind: string): boolean {
  return worker.allowed_pools.some((pool) => (POOL_TO_KINDS[pool] as string[]).includes(workKind));
}

function safeBearerMatch(authHeader: string | undefined, expected: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const supplied = authHeader.slice("Bearer ".length);
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function resolveWorkerToken(
  authHeader: string | undefined,
  tokens: InternalAuthConfig["workerTokens"]
): WorkerTokenIdentity | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const supplied = authHeader.slice("Bearer ".length);
  for (const [token, identity] of Object.entries(tokens)) {
    const a = Buffer.from(supplied);
    const b = Buffer.from(token);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return identity;
    }
  }
  return null;
}

function isWorkerAllowedForDomain(worker: WorkerTokenIdentity, requestedDomain: string, defaultDomain: string): boolean {
  const allowed = worker.allowed_domains && worker.allowed_domains.length > 0 ? worker.allowed_domains : [defaultDomain];
  return allowed.includes(requestedDomain);
}

async function readRequestBodyBounded(request: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    return { ok: false };
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

const POOL_TO_KINDS: Record<
  "review" | "publish" | "video",
  Array<"skill_scan" | "ai_review" | "publish" | "video_render">
> = {
  review: ["skill_scan", "ai_review"],
  publish: ["publish"],
  video: ["video_render"]
};

export interface HttpHandlerResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * 02.1a & 02.2: Cloudflare Worker Fetch-compatible & Node HTTP request handler for SoiRepo Gateway.
 * Exposes:
 * - POST /hooks/telegram
 * - POST /hooks/github
 * - GET  /status/{opaque_token}
 * - POST /internal/v1/intake
 * - POST /internal/v1/leases
 * - POST /internal/v1/jobs/{id}/heartbeat
 * - POST /internal/v1/jobs/{id}/result
 */
export function createGatewayFetchHandler(params: {
  gateway: SoiRepoGateway;
  ledger: LocalD1Ledger;
  auth: InternalAuthConfig;
  domainId?: string;
  maxBodyBytes?: number;
  nowFn?: () => Date;
}) {
  const domainId = params.domainId ?? "public";
  const maxBodyBytes = params.maxBodyBytes ?? 256 * 1024;
  const nowFn = params.nowFn ?? (() => new Date());

  async function handle(req: {
    method: string;
    pathname: string;
    headers: Record<string, string | undefined>;
    bodyText: string;
  }): Promise<HttpHandlerResponse> {
    const json = (status: number, data: unknown, extraHeaders: Record<string, string> = {}): HttpHandlerResponse => ({
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
      body: JSON.stringify(data)
    });

    if (req.method === "POST" && req.pathname === "/hooks/telegram") {
      const res = await params.gateway.handleTelegramWebhook({
        secretHeader: req.headers["x-telegram-bot-api-secret-token"],
        rawBody: req.bodyText
      });
      return json(res.http_status, res);
    }

    if (req.method === "POST" && req.pathname === "/hooks/github") {
      const check = params.gateway.verifyGitHubWebhook(req.bodyText, req.headers["x-hub-signature-256"]);
      if (!check.valid) return json(401, { ok: false, error: "INVALID_GITHUB_SIGNATURE" });
      return json(200, { ok: true, delivery_id: req.headers["x-github-delivery"] ?? null });
    }

    const statusMatch = req.pathname.match(/^\/status\/([A-Za-z0-9_-]{16,128})$/);
    if (req.method === "GET" && statusMatch) {
      const st = params.gateway.getStatus(statusMatch[1]!);
      return json(st.http_status, st.body, st.headers);
    }

    if (req.method === "POST" && req.pathname === "/internal/v1/intake") {
      const intakeIdentity = resolveIntakeToken(req.headers["authorization"], params.auth, domainId);
      if (!intakeIdentity) {
        return json(401, { ok: false, error: "UNAUTHORIZED_INTERNAL_INTAKE" });
      }
      let payload: AdmissionRequest;
      try {
        payload = JSON.parse(req.bodyText) as AdmissionRequest;
      } catch {
        return json(400, { ok: false, error: "INVALID_JSON" });
      }
      if (
        !payload ||
        typeof payload !== "object" ||
        typeof payload.domain_id !== "string" ||
        !payload.domain_id ||
        typeof payload.channel !== "string" ||
        !["telegram", "cli", "web"].includes(payload.channel) ||
        typeof payload.event_id !== "string" ||
        !payload.event_id ||
        typeof payload.actor_key !== "string" ||
        !payload.actor_key ||
        typeof payload.target_key !== "string" ||
        !payload.target_key ||
        typeof payload.scope_id !== "string" ||
        !payload.scope_id ||
        typeof payload.analysis_key !== "string" ||
        !payload.analysis_key ||
        typeof payload.dedup_key !== "string" ||
        !payload.dedup_key ||
        typeof payload.repository_id !== "string" ||
        !payload.repository_id ||
        typeof payload.repository !== "string" ||
        !payload.repository ||
        typeof payload.scope_path !== "string" ||
        !payload.scope_path ||
        typeof payload.commit_sha !== "string" ||
        !payload.commit_sha ||
        typeof payload.license_state !== "string"
      ) {
        return json(400, { ok: false, error: "INVALID_INTAKE_PAYLOAD" });
      }
      if (!intakeIdentity.allowed_domains.includes(payload.domain_id)) {
        return json(403, { ok: false, error: "INTAKE_DOMAIN_FORBIDDEN" });
      }
      if (intakeIdentity.allowed_channels && !intakeIdentity.allowed_channels.includes(payload.channel)) {
        return json(403, { ok: false, error: "INTAKE_CHANNEL_FORBIDDEN" });
      }
      const adm = params.ledger.admitSubmission({ ...payload, now: nowFn() });
      return json(adm.http_status, adm);
    }

    if (req.method === "POST" && req.pathname === "/internal/v1/leases") {
      const worker = resolveWorkerToken(req.headers["authorization"], params.auth.workerTokens);
      if (!worker) return json(401, { ok: false, error: "UNAUTHORIZED_WORKER" });
      let body: { pool?: "review" | "publish" | "video"; domain_id?: string; ttl_seconds?: number };
      try {
        body = JSON.parse(req.bodyText || "{}") as { pool?: "review" | "publish" | "video"; domain_id?: string; ttl_seconds?: number };
      } catch {
        return json(400, { ok: false, error: "INVALID_JSON" });
      }
      const pool = body.pool ?? "review";
      if (!worker.allowed_pools.includes(pool)) {
        return json(403, { ok: false, error: "WORKER_POOL_FORBIDDEN" });
      }
      const targetDomain = body.domain_id ?? domainId;
      if (!isWorkerAllowedForDomain(worker, targetDomain, domainId)) {
        return json(403, { ok: false, error: "WORKER_DOMAIN_FORBIDDEN" });
      }
      if (
        body.ttl_seconds !== undefined &&
        (typeof body.ttl_seconds !== "number" || !Number.isFinite(body.ttl_seconds) || body.ttl_seconds <= 0)
      ) {
        return json(400, { ok: false, error: "INVALID_TTL_SECONDS" });
      }
      const boundedTtl = Math.max(30, Math.min(300, Math.trunc(body.ttl_seconds ?? 120)));
      const lease = params.ledger.acquireLease({
        domain_id: targetDomain,
        worker_id: worker.worker_id,
        kinds: POOL_TO_KINDS[pool],
        ttlSeconds: boundedTtl,
        now: nowFn()
      });
      if (!lease) {
        return { status: 204, headers: {}, body: "" };
      }
      return json(200, lease);
    }

    const hbMatch = req.pathname.match(/^\/internal\/v1\/jobs\/([A-Za-z0-9_-]+)\/heartbeat$/);
    if (req.method === "POST" && hbMatch) {
      const worker = resolveWorkerToken(req.headers["authorization"], params.auth.workerTokens);
      if (!worker) return json(401, { ok: false, error: "UNAUTHORIZED_WORKER" });
      let body: { generation?: number; lease_token?: string; ttl_seconds?: number };
      try {
        body = JSON.parse(req.bodyText || "{}") as { generation?: number; lease_token?: string; ttl_seconds?: number };
      } catch {
        return json(400, { ok: false, error: "INVALID_JSON" });
      }
      if (typeof body.generation !== "number" || typeof body.lease_token !== "string") {
        return json(400, { ok: false, error: "MISSING_LEASE_FIELDS" });
      }
      if (
        body.ttl_seconds !== undefined &&
        (typeof body.ttl_seconds !== "number" || !Number.isFinite(body.ttl_seconds) || body.ttl_seconds <= 0)
      ) {
        return json(400, { ok: false, error: "INVALID_TTL_SECONDS" });
      }
      const workRow = params.ledger.db
        .prepare("SELECT domain_id, kind, lease_owner FROM works WHERE work_id = ?")
        .get(hbMatch[1]!) as { domain_id: string; kind: string; lease_owner: string | null } | undefined;
      if (workRow) {
        if (!isWorkerAllowedForDomain(worker, workRow.domain_id, domainId)) {
          return json(403, { ok: false, error: "WORKER_DOMAIN_FORBIDDEN" });
        }
        if (!isWorkerAllowedForWorkKind(worker, workRow.kind)) {
          return json(403, { ok: false, error: "WORKER_POOL_FORBIDDEN" });
        }
        if (workRow.lease_owner && workRow.lease_owner !== worker.worker_id) {
          return json(403, { ok: false, error: "WORKER_LEASE_OWNER_MISMATCH" });
        }
      }
      const boundedTtl = Math.max(30, Math.min(300, Math.trunc(body.ttl_seconds ?? 120)));
      const hb = params.ledger.heartbeatLease({
        work_id: hbMatch[1]!,
        generation: body.generation,
        lease_token: body.lease_token,
        worker_id: worker.worker_id,
        ttlSeconds: boundedTtl,
        now: nowFn()
      });
      return json(hb.http_status, hb);
    }

    const resMatch = req.pathname.match(/^\/internal\/v1\/jobs\/([A-Za-z0-9_-]+)\/result$/);
    if (req.method === "POST" && resMatch) {
      const worker = resolveWorkerToken(req.headers["authorization"], params.auth.workerTokens);
      if (!worker) return json(401, { ok: false, error: "UNAUTHORIZED_WORKER" });
      let body: {
        generation?: number;
        lease_token?: string;
        outcome?: "ready" | "held" | "failed";
        report?: PublicReportV1;
        expected_digest?: string;
        error_code?: string;
      };
      try {
        body = JSON.parse(req.bodyText || "{}") as typeof body;
      } catch {
        return json(400, { ok: false, error: "INVALID_JSON" });
      }
      if (
        typeof body.generation !== "number" ||
        typeof body.lease_token !== "string" ||
        !body.outcome
      ) {
        return json(400, { ok: false, error: "MISSING_RESULT_FIELDS" });
      }
      const workRow = params.ledger.db
        .prepare("SELECT domain_id, kind, lease_owner FROM works WHERE work_id = ?")
        .get(resMatch[1]!) as { domain_id: string; kind: string; lease_owner: string | null } | undefined;
      if (workRow) {
        if (!isWorkerAllowedForDomain(worker, workRow.domain_id, domainId)) {
          return json(403, { ok: false, error: "WORKER_DOMAIN_FORBIDDEN" });
        }
        if (!isWorkerAllowedForWorkKind(worker, workRow.kind)) {
          return json(403, { ok: false, error: "WORKER_POOL_FORBIDDEN" });
        }
        if (workRow.lease_owner && workRow.lease_owner !== worker.worker_id) {
          return json(403, { ok: false, error: "WORKER_LEASE_OWNER_MISMATCH" });
        }
      }
      const submitted = params.ledger.submitWorkResult({
        work_id: resMatch[1]!,
        generation: body.generation,
        lease_token: body.lease_token,
        worker_id: worker.worker_id,
        outcome: body.outcome,
        report: body.report,
        expected_digest: body.expected_digest,
        error_code: body.error_code,
        now: nowFn()
      });
      return json(submitted.http_status, submitted);
    }

    return json(404, { ok: false, error: "NOT_FOUND" });
  }

  return {
    handle,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const headers: Record<string, string | undefined> = {};
      request.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      let bodyText = "";
      if (request.method !== "GET" && request.method !== "HEAD") {
        const read = await readRequestBodyBounded(request, maxBodyBytes);
        if (!read.ok) {
          return new Response(JSON.stringify({ ok: false, error: "PAYLOAD_TOO_LARGE" }), {
            status: 413,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          });
        }
        bodyText = read.text;
      }
      const out = await handle({ method: request.method, pathname: url.pathname, headers, bodyText });
      return new Response(out.status === 204 ? null : out.body, { status: out.status, headers: out.headers });
    },
    createNodeServer(): http.Server {
      return http.createServer((req, res) => {
        const contentLength = Number(req.headers["content-length"] ?? 0);
        if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "PAYLOAD_TOO_LARGE" }));
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        let tooLarge = false;
        req.on("data", (c: Buffer) => {
          if (tooLarge) return;
          received += c.length;
          if (received > maxBodyBytes) {
            tooLarge = true;
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "PAYLOAD_TOO_LARGE" }));
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        req.on("end", () => {
          if (tooLarge) return;
          const rawUrl = new URL(req.url ?? "/", "http://127.0.0.1");
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
          }
          handle({
            method: req.method ?? "GET",
            pathname: rawUrl.pathname,
            headers,
            bodyText: Buffer.concat(chunks).toString("utf8")
          })
            .then((out) => {
              res.writeHead(out.status, out.headers);
              res.end(out.body);
            })
            .catch(() => {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "INTERNAL_ERROR" }));
            });
        });
      });
    }
  };
}
