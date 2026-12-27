import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import {
  hashCanonical,
  type Locale,
  type PublicEngineSummaryV1,
  type PublicFindingV1,
  type ReviewV1
} from "@soirepo/contracts";
import type { SkillSnapshot } from "@soirepo/source";

export type ReviewerProviderId =
  | "fixture"
  | "codex_cli"
  | "claude_cli"
  | "openai_responses"
  | "openai_chat"
  | "anthropic_messages";

export interface EvidenceItem {
  evidence_id: string;
  kind: "finding" | "metadata" | "coverage";
  summary: string;
}

export interface RedactedEvidenceBundle {
  schema_version: "1.0";
  repository: string;
  commit: string;
  path: string;
  license_spdx: string;
  file_count: number;
  skipped_count: number;
  missing_essential: string[];
  engines: Array<{ id: string; status: string; issue_count: number }>;
  items: EvidenceItem[];
  evidence_hash: string;
}

/**
 * Builds a strictly redacted, structured evidence bundle for AI review.
 * Never includes raw source file contents, Telegram messages, user IDs, tokens, or config files.
 */
export function buildEvidenceBundle(params: {
  snapshot: SkillSnapshot;
  engines: PublicEngineSummaryV1[];
  findings: PublicFindingV1[];
}): RedactedEvidenceBundle {
  const items: EvidenceItem[] = [
    {
      evidence_id: "ev_meta_scope",
      kind: "metadata",
      summary: `Skill ${params.snapshot.path} at commit ${params.snapshot.commit.slice(0, 12)}, ${params.snapshot.files.length} files, license ${params.snapshot.license_spdx}.`
    },
    {
      evidence_id: "ev_cov_summary",
      kind: "coverage",
      summary: `Checked ${params.snapshot.files.length} files, skipped ${params.snapshot.skipped_files.length}, missing essential: ${params.snapshot.missing_essential.length}.`
    }
  ];

  for (const f of params.findings) {
    items.push({
      evidence_id: f.finding_id,
      kind: "finding",
      summary: `[${f.severity}/${f.category}] ${f.file}: ${f.evidence_summary}`
    });
  }

  const base = {
    schema_version: "1.0" as const,
    repository: params.snapshot.repository,
    commit: params.snapshot.commit,
    path: params.snapshot.path,
    license_spdx: params.snapshot.license_spdx,
    file_count: params.snapshot.files.length,
    skipped_count: params.snapshot.skipped_files.length,
    missing_essential: params.snapshot.missing_essential,
    engines: params.engines.map((e) => ({
      id: e.id,
      status: e.status,
      issue_count: e.issue_count ?? 0
    })),
    items
  };

  return {
    ...base,
    evidence_hash: hashCanonical("evidence-v1", base)
  };
}

export interface ModelPricing {
  input_microusd_per_1k: number;
  output_microusd_per_1k: number;
}

export type BudgetBucket = "review" | "video";

export interface BudgetReservation {
  reservation_id: string;
  utc_day: string;
  provider: ReviewerProviderId;
  bucket?: BudgetBucket;
  held_microusd: number;
  settled: boolean;
}

export interface BudgetLedgerLike {
  reserve(params: {
    reservation_id: string;
    utc_day: string;
    provider: ReviewerProviderId;
    bucket?: BudgetBucket;
    model: string;
    max_input_tokens: number;
    max_output_tokens: number;
  }): { ok: true; reservation: BudgetReservation } | { ok: false; reason: string };
  settle(params: {
    reservation_id: string;
    actual_input_tokens?: number;
    actual_output_tokens?: number;
    model?: string;
    unknown_usage_timeout?: boolean;
  }): void;
}

function assertFiniteNonNegativeInt(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`INVALID_BUDGET_VALUE:${name}`);
  }
}

function assertValidPrice(price: ModelPricing): void {
  assertFiniteNonNegativeInt(price.input_microusd_per_1k, "input_microusd_per_1k");
  assertFiniteNonNegativeInt(price.output_microusd_per_1k, "output_microusd_per_1k");
}

const DEFAULT_ALLOWED_PROVIDER_ORIGINS = new Set([
  "https://api.openai.com",
  "https://api.anthropic.com"
]);

export function assertAllowedProviderEndpoint(endpointStr: string, allowedGatewayOrigins?: string[]): URL {
  const url = new URL(endpointStr);
  if (url.protocol !== "https:") {
    throw new Error("PROVIDER_ENDPOINT_MUST_USE_HTTPS");
  }
  const allowed = new Set<string>(DEFAULT_ALLOWED_PROVIDER_ORIGINS);
  for (const raw of allowedGatewayOrigins ?? []) {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") {
      throw new Error("ALLOWED_GATEWAY_ORIGIN_MUST_USE_HTTPS");
    }
    allowed.add(parsed.origin);
  }
  if (!allowed.has(url.origin)) {
    throw new Error(`PROVIDER_ENDPOINT_NOT_ALLOWLISTED:${url.origin}`);
  }
  return url;
}

/**
 * Tracks AI spending per UTC day in integer micro-USD (1 USD = 1_000_000 micro-USD).
 * Reserves max cost before call, settles actual usage, refunds unused only.
 * Unknown-usage timeouts remain spent until manual reconciliation.
 */
export class AiBudgetLedger {
  private readonly ceilingMicroUsd: number;
  private readonly unlimited: boolean;
  private readonly pricing = new Map<string, ModelPricing>();
  private readonly dailyHeld = new Map<string, number>();
  private readonly dailySpent = new Map<string, number>();
  private readonly reservations = new Map<string, BudgetReservation>();

  constructor(dailyCeilingUsd = 5) {
    if (!Number.isFinite(dailyCeilingUsd) || dailyCeilingUsd < 0) {
      throw new Error("INVALID_DAILY_CEILING_USD");
    }
    this.ceilingMicroUsd = Math.round(dailyCeilingUsd * 1_000_000);
    this.unlimited = dailyCeilingUsd === 0;
  }

  registerPrice(provider: ReviewerProviderId, model: string, price: ModelPricing): void {
    assertValidPrice(price);
    this.pricing.set(`${provider}:${model}`, price);
  }

  getDailyTotals(utcDay: string): { held_microusd: number; spent_microusd: number; remaining_microusd: number } {
    const held = this.dailyHeld.get(utcDay) ?? 0;
    const spent = this.dailySpent.get(utcDay) ?? 0;
    return {
      held_microusd: held,
      spent_microusd: spent,
      remaining_microusd: this.unlimited ? Number.MAX_SAFE_INTEGER : Math.max(0, this.ceilingMicroUsd - held - spent)
    };
  }

  reserve(params: {
    reservation_id: string;
    utc_day: string;
    provider: ReviewerProviderId;
    bucket?: BudgetBucket;
    model: string;
    max_input_tokens: number;
    max_output_tokens: number;
  }): { ok: true; reservation: BudgetReservation } | { ok: false; reason: string } {
    if (
      !Number.isSafeInteger(params.max_input_tokens) ||
      params.max_input_tokens < 0 ||
      !Number.isSafeInteger(params.max_output_tokens) ||
      params.max_output_tokens < 0
    ) {
      return { ok: false, reason: "INVALID_TOKEN_BUDGET" };
    }
    if (this.reservations.has(params.reservation_id)) {
      return { ok: false, reason: "DUPLICATE_RESERVATION_ID" };
    }
    if (params.provider === "fixture") {
      const res: BudgetReservation = {
        reservation_id: params.reservation_id,
        utc_day: params.utc_day,
        provider: params.provider,
        held_microusd: 0,
        settled: false
      };
      this.reservations.set(params.reservation_id, res);
      return { ok: true, reservation: res };
    }

    const price = this.pricing.get(`${params.provider}:${params.model}`);
    if (!price) {
      return { ok: false, reason: "MISSING_PRICE_TABLE_PAID_PROVIDER_BLOCKED" };
    }

    const maxCost =
      Math.ceil((params.max_input_tokens / 1000) * price.input_microusd_per_1k) +
      Math.ceil((params.max_output_tokens / 1000) * price.output_microusd_per_1k);

    const totals = this.getDailyTotals(params.utc_day);
    if (!this.unlimited && totals.held_microusd + totals.spent_microusd + maxCost > this.ceilingMicroUsd) {
      return { ok: false, reason: "DAILY_AI_BUDGET_EXCEEDED" };
    }

    this.dailyHeld.set(params.utc_day, totals.held_microusd + maxCost);
    const res: BudgetReservation = {
      reservation_id: params.reservation_id,
      utc_day: params.utc_day,
      provider: params.provider,
      held_microusd: maxCost,
      settled: false
    };
    this.reservations.set(params.reservation_id, res);
    return { ok: true, reservation: res };
  }

  settle(params: {
    reservation_id: string;
    actual_input_tokens?: number;
    actual_output_tokens?: number;
    model?: string;
    unknown_usage_timeout?: boolean;
  }): void {
    const res = this.reservations.get(params.reservation_id);
    if (!res || res.settled) return;
    res.settled = true;

    const held = this.dailyHeld.get(res.utc_day) ?? 0;
    this.dailyHeld.set(res.utc_day, Math.max(0, held - res.held_microusd));

    let spentDelta = res.held_microusd;
    if (!params.unknown_usage_timeout && res.provider !== "fixture" && params.model) {
      const price = this.pricing.get(`${res.provider}:${params.model}`);
      if (
        price &&
        params.actual_input_tokens !== undefined &&
        params.actual_output_tokens !== undefined &&
        Number.isSafeInteger(params.actual_input_tokens) &&
        params.actual_input_tokens >= 0 &&
        Number.isSafeInteger(params.actual_output_tokens) &&
        params.actual_output_tokens >= 0
      ) {
        const computed =
          Math.ceil((params.actual_input_tokens / 1000) * price.input_microusd_per_1k) +
          Math.ceil((params.actual_output_tokens / 1000) * price.output_microusd_per_1k);
        spentDelta = Math.min(res.held_microusd, computed);
      }
    } else if (res.provider === "fixture") {
      spentDelta = 0;
    }

    const spent = this.dailySpent.get(res.utc_day) ?? 0;
    this.dailySpent.set(res.utc_day, spent + spentDelta);
  }
}

/**
 * 01.4e: D1/SQLite-backed AI budget ledger enforcing both total daily ceiling ($5 default)
 * and separate video sub-budget ceiling ($2 default) persistently across restarts.
 */
export class D1AiBudgetLedger implements BudgetLedgerLike {
  private readonly totalCeilingMicroUsd: number;
  private readonly videoCeilingMicroUsd: number;
  private readonly totalUnlimited: boolean;
  private readonly videoUnlimited: boolean;
  private readonly pricing = new Map<string, ModelPricing>();

  constructor(
    private readonly db: DatabaseSync,
    options: { dailyCeilingUsd?: number; videoSubBudgetUsd?: number } = {}
  ) {
    const dailyCeilingUsd = options.dailyCeilingUsd ?? 5;
    const videoSubBudgetUsd = options.videoSubBudgetUsd ?? 2;
    if (!Number.isFinite(dailyCeilingUsd) || dailyCeilingUsd < 0 || !Number.isFinite(videoSubBudgetUsd) || videoSubBudgetUsd < 0) {
      throw new Error("INVALID_DAILY_CEILING_USD");
    }
    this.totalCeilingMicroUsd = Math.round(dailyCeilingUsd * 1_000_000);
    this.videoCeilingMicroUsd = Math.round(videoSubBudgetUsd * 1_000_000);
    this.totalUnlimited = dailyCeilingUsd === 0;
    this.videoUnlimited = videoSubBudgetUsd === 0;
  }

  registerPrice(provider: ReviewerProviderId, model: string, price: ModelPricing): void {
    assertValidPrice(price);
    this.pricing.set(`${provider}:${model}`, price);
  }

  getDailyTotals(utcDay: string, bucket?: BudgetBucket): {
    held_microusd: number;
    spent_microusd: number;
    remaining_microusd: number;
  } {
    const row = bucket
      ? (this.db
          .prepare(
            "SELECT COALESCE(SUM(held_microusd), 0) AS held, COALESCE(SUM(spent_microusd), 0) AS spent FROM budget_buckets WHERE utc_day = ? AND bucket = ?"
          )
          .get(utcDay, bucket) as { held: number; spent: number })
      : (this.db
          .prepare(
            "SELECT COALESCE(SUM(held_microusd), 0) AS held, COALESCE(SUM(spent_microusd), 0) AS spent FROM budget_buckets WHERE utc_day = ?"
          )
          .get(utcDay) as { held: number; spent: number });
    const ceiling = bucket === "video" ? this.videoCeilingMicroUsd : this.totalCeilingMicroUsd;
    return {
      held_microusd: row.held,
      spent_microusd: row.spent,
      remaining_microusd:
        (bucket === "video" ? this.videoUnlimited : this.totalUnlimited)
          ? Number.MAX_SAFE_INTEGER
          : Math.max(0, ceiling - row.held - row.spent)
    };
  }

  reserve(params: {
    reservation_id: string;
    utc_day: string;
    provider: ReviewerProviderId;
    bucket?: BudgetBucket;
    model: string;
    max_input_tokens: number;
    max_output_tokens: number;
  }): { ok: true; reservation: BudgetReservation } | { ok: false; reason: string } {
    const bucket: BudgetBucket = params.bucket ?? "review";
    if (
      !Number.isSafeInteger(params.max_input_tokens) ||
      params.max_input_tokens < 0 ||
      !Number.isSafeInteger(params.max_output_tokens) ||
      params.max_output_tokens < 0
    ) {
      return { ok: false, reason: "INVALID_TOKEN_BUDGET" };
    }
    const nowIso = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT 1 FROM budget_reservations WHERE reservation_id = ?")
      .get(params.reservation_id);
    if (existing) {
      return { ok: false, reason: "DUPLICATE_RESERVATION_ID" };
    }

    if (params.provider === "fixture") {
      this.db
        .prepare(
          `INSERT INTO budget_reservations (reservation_id, utc_day, provider, bucket, model, held_microusd, spent_microusd, settled, unknown_usage_timeout, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`
        )
        .run(params.reservation_id, params.utc_day, params.provider, bucket, params.model, nowIso, nowIso);
      return {
        ok: true,
        reservation: {
          reservation_id: params.reservation_id,
          utc_day: params.utc_day,
          provider: params.provider,
          bucket,
          held_microusd: 0,
          settled: false
        }
      };
    }

    const price = this.pricing.get(`${params.provider}:${params.model}`);
    if (!price) {
      return { ok: false, reason: "MISSING_PRICE_TABLE_PAID_PROVIDER_BLOCKED" };
    }

    const maxCost =
      Math.ceil((params.max_input_tokens / 1000) * price.input_microusd_per_1k) +
      Math.ceil((params.max_output_tokens / 1000) * price.output_microusd_per_1k);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const total = this.getDailyTotals(params.utc_day);
      if (!this.totalUnlimited && total.held_microusd + total.spent_microusd + maxCost > this.totalCeilingMicroUsd) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "DAILY_AI_BUDGET_EXCEEDED" };
      }
      if (bucket === "video") {
        const videoTotal = this.getDailyTotals(params.utc_day, "video");
        if (!this.videoUnlimited && videoTotal.held_microusd + videoTotal.spent_microusd + maxCost > this.videoCeilingMicroUsd) {
          this.db.exec("ROLLBACK");
          return { ok: false, reason: "DAILY_VIDEO_SUBBUDGET_EXCEEDED" };
        }
      }

      const bucketCeiling = bucket === "video" ? this.videoCeilingMicroUsd : this.totalCeilingMicroUsd;
      this.db
        .prepare(
          `INSERT INTO budget_buckets (utc_day, provider, bucket, held_microusd, spent_microusd, ceiling_microusd, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)
           ON CONFLICT(utc_day, provider, bucket)
           DO UPDATE SET held_microusd = held_microusd + excluded.held_microusd, updated_at = excluded.updated_at`
        )
        .run(params.utc_day, params.provider, bucket, maxCost, bucketCeiling, nowIso);

      // Keep legacy budgets table synchronized as aggregate across buckets
      this.db
        .prepare(
          `INSERT INTO budgets (utc_day, provider, held_microusd, spent_microusd, ceiling_microusd)
           VALUES (?, ?, ?, 0, ?)
           ON CONFLICT(utc_day, provider)
           DO UPDATE SET held_microusd = held_microusd + excluded.held_microusd`
        )
        .run(params.utc_day, params.provider, maxCost, this.totalCeilingMicroUsd);

      this.db
        .prepare(
          `INSERT INTO budget_reservations (reservation_id, utc_day, provider, bucket, model, held_microusd, spent_microusd, settled, unknown_usage_timeout, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`
        )
        .run(params.reservation_id, params.utc_day, params.provider, bucket, params.model, maxCost, nowIso, nowIso);

      this.db.exec("COMMIT");
      return {
        ok: true,
        reservation: {
          reservation_id: params.reservation_id,
          utc_day: params.utc_day,
          provider: params.provider,
          bucket,
          held_microusd: maxCost,
          settled: false
        }
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  settle(params: {
    reservation_id: string;
    actual_input_tokens?: number;
    actual_output_tokens?: number;
    model?: string;
    unknown_usage_timeout?: boolean;
  }): void {
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT utc_day, provider, bucket, model, held_microusd, settled FROM budget_reservations WHERE reservation_id = ?"
        )
        .get(params.reservation_id) as
        | { utc_day: string; provider: ReviewerProviderId; bucket: BudgetBucket; model: string; held_microusd: number; settled: number }
        | undefined;

      if (!row || row.settled === 1) {
        this.db.exec("COMMIT");
        return;
      }

      let spentDelta = row.held_microusd;
      const modelKey = params.model ?? row.model;
      if (!params.unknown_usage_timeout && row.provider !== "fixture") {
        const price = this.pricing.get(`${row.provider}:${modelKey}`);
        if (
          price &&
          params.actual_input_tokens !== undefined &&
          params.actual_output_tokens !== undefined &&
          Number.isSafeInteger(params.actual_input_tokens) &&
          params.actual_input_tokens >= 0 &&
          Number.isSafeInteger(params.actual_output_tokens) &&
          params.actual_output_tokens >= 0
        ) {
          const computed =
            Math.ceil((params.actual_input_tokens / 1000) * price.input_microusd_per_1k) +
            Math.ceil((params.actual_output_tokens / 1000) * price.output_microusd_per_1k);
          spentDelta = Math.min(row.held_microusd, computed);
        }
      } else if (row.provider === "fixture") {
        spentDelta = 0;
      }

      this.db
        .prepare(
          `UPDATE budget_reservations
           SET settled = 1, spent_microusd = ?, unknown_usage_timeout = ?, updated_at = ?
           WHERE reservation_id = ?`
        )
        .run(spentDelta, params.unknown_usage_timeout ? 1 : 0, nowIso, params.reservation_id);

      if (row.provider !== "fixture") {
        this.db
          .prepare(
            `UPDATE budget_buckets
             SET held_microusd = MAX(0, held_microusd - ?), spent_microusd = spent_microusd + ?, updated_at = ?
             WHERE utc_day = ? AND provider = ? AND bucket = ?`
          )
          .run(row.held_microusd, spentDelta, nowIso, row.utc_day, row.provider, row.bucket);

        this.db
          .prepare(
            `UPDATE budgets
             SET held_microusd = MAX(0, held_microusd - ?), spent_microusd = spent_microusd + ?
             WHERE utc_day = ? AND provider = ?`
          )
          .run(row.held_microusd, spentDelta, row.utc_day, row.provider);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

export function validateReviewCitations(review: ReviewV1, bundle: RedactedEvidenceBundle): {
  valid: boolean;
  invalid_ids: string[];
} {
  if (review.status !== "ok") {
    return { valid: false, invalid_ids: [] };
  }
  const allowed = new Set(bundle.items.map((i) => i.evidence_id));
  const cited = review.evidence_ids ?? [];
  if (cited.length === 0) {
    return { valid: false, invalid_ids: ["<empty>"] };
  }
  const invalid = cited.filter((id) => !allowed.has(id));
  return { valid: invalid.length === 0, invalid_ids: invalid };
}

export interface CliSubprocessRequest {
  provider: "codex_cli" | "claude_cli";
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  timeoutMs: number;
}

export interface CliSubprocessOutput {
  stdout: string;
  stderr: string;
  exit_code: number;
  timed_out: boolean;
}

export interface CliSubprocessRunner {
  run(request: CliSubprocessRequest): Promise<CliSubprocessOutput>;
}

const MAX_CLI_OUTPUT_BYTES = 512 * 1024;

function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

export function createDefaultCliSubprocessRunner(): CliSubprocessRunner {
  return {
    run(request) {
      return new Promise((resolve) => {
        const child = spawn(request.command, request.args, {
          cwd: request.cwd,
          env: request.env,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"]
        });
        let stdout = "";
        let stderr = "";
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let overflowed = false;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          killProcessGroup(child.pid);
        }, request.timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > MAX_CLI_OUTPUT_BYTES) {
            overflowed = true;
            killProcessGroup(child.pid);
            return;
          }
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderrBytes += chunk.length;
          if (stderrBytes > MAX_CLI_OUTPUT_BYTES) {
            overflowed = true;
            killProcessGroup(child.pid);
            return;
          }
          stderr += chunk.toString("utf8");
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          resolve({ stdout, stderr: `${stderr}${err.message}`, exit_code: 127, timed_out: timedOut });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({
            stdout: overflowed ? "" : stdout,
            stderr: overflowed ? `${stderr}\nCLI_OUTPUT_LIMIT_EXCEEDED` : stderr,
            exit_code: overflowed ? 137 : (code ?? 1),
            timed_out: timedOut
          });
        });
        child.stdin.write(request.stdin);
        child.stdin.end();
      });
    }
  };
}

export interface ProviderAdapterOptions {
  provider: ReviewerProviderId;
  model?: string;
  locale?: Locale;
  gatewayUrl?: string;
  allowedGatewayOrigins?: string[];
  apiKey?: string;
  budget?: BudgetLedgerLike;
  budgetBucket?: BudgetBucket;
  utcDay?: string;
  reservationId?: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  toolsVerifiedDisabled?: boolean;
  sandboxVerified?: boolean;
  simulateInvalidCitation?: boolean;
  simulateTransientFailures?: number;
  transport?: ProviderTransport;
  cliRunner?: CliSubprocessRunner;
  retryBaseDelayMs?: number;
  jitterFn?: () => number;
}

export interface ProviderHttpRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ProviderHttpResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface ProviderTransport {
  send(request: ProviderHttpRequest, signal?: AbortSignal): Promise<ProviderHttpResponse>;
}

export function createFetchProviderTransport(params: {
  endpoint: string;
  apiKey: string;
  allowedGatewayOrigins?: string[];
  fetchImpl?: typeof fetch;
}): ProviderTransport {
  const endpoint = assertAllowedProviderEndpoint(params.endpoint, params.allowedGatewayOrigins);
  const fetchImpl = params.fetchImpl ?? fetch;
  return {
    async send(request, signal) {
      const requestUrl = assertAllowedProviderEndpoint(request.endpoint, params.allowedGatewayOrigins);
      if (requestUrl.origin !== endpoint.origin) throw new Error("PROVIDER_ENDPOINT_ORIGIN_MISMATCH");
      const headers = { ...request.headers };
      if (!headers.Authorization && !headers["x-api-key"]) headers.Authorization = `Bearer ${params.apiKey}`;
      const response = await fetchImpl(request.endpoint, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(request.body),
        redirect: "error",
        signal
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = await response.text();
      }
      return { status: response.status, body };
    }
  };
}

function providerRequest(
  provider: ReviewerProviderId,
  endpoint: string,
  apiKey: string,
  model: string,
  bundle: RedactedEvidenceBundle,
  locale: Locale,
  maxOutputTokens: number
): ProviderHttpRequest {
  const system = `You are a static evidence reviewer. Return raw JSON only (no markdown fences) matching ReviewV1: {"status":"ok","locale":"${locale}","summary":"string","capabilities":["string"],"inferred_permissions":["string"],"explanation":"string","evidence_ids":["string"],"limitations":["string"],"recommendations":["string"]}. Cite only evidence_id values present in the bundle. Do not infer runtime behavior.`;
  const input = JSON.stringify({ schema_version: "1.0", locale, evidence: bundle });
  const auth: Record<string, string> = provider === "anthropic_messages"
    ? { "x-api-key": apiKey }
    : { Authorization: `Bearer ${apiKey}` };
  if (provider === "anthropic_messages") {
    return { endpoint, headers: { ...auth, "anthropic-version": "2023-06-01" }, body: { model, max_tokens: maxOutputTokens, system, messages: [{ role: "user", content: input }] } };
  }
  if (provider === "openai_chat") {
    return { endpoint, headers: auth, body: { model, max_tokens: maxOutputTokens, temperature: 0, response_format: { type: "json_object" }, messages: [{ role: "system", content: system }, { role: "user", content: input }] } };
  }
  return { endpoint, headers: auth, body: { model, max_output_tokens: maxOutputTokens, input: [{ role: "system", content: [{ type: "input_text", text: system }] }, { role: "user", content: [{ type: "input_text", text: input }] }], tools: [] } };
}

function parseJsonPayload(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return JSON.parse(fenced ? fenced[1]! : trimmed);
}

function extractProviderJson(provider: ReviewerProviderId, body: unknown): unknown {
  if (!body || typeof body !== "object") return null;
  const obj = body as Record<string, unknown>;
  if (provider === "anthropic_messages") {
    const content = Array.isArray(obj.content) ? obj.content : [];
    const text = content.find((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "text") as Record<string, unknown> | undefined;
    return typeof text?.text === "string" ? parseJsonPayload(text.text) : null;
  }
  if (provider === "openai_chat") {
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const message = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>).message : null;
    const content = message && typeof message === "object" ? (message as Record<string, unknown>).content : null;
    return typeof content === "string" ? parseJsonPayload(content) : null;
  }
  const outputText = obj.output_text;
  if (typeof outputText === "string") return parseJsonPayload(outputText);
  const output = Array.isArray(obj.output) ? obj.output : [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
        return parseJsonPayload((part as Record<string, unknown>).text as string);
      }
    }
  }
  return null;
}

function normalizeGatewayReview(candidate: unknown, bundle: RedactedEvidenceBundle, locale: Locale, model: string): ReviewV1 | null {
  if (!candidate || typeof candidate !== "object") return null;
  const value = candidate as Record<string, unknown>;
  if (value.status === "ok") return value as unknown as ReviewV1;
  if (value.schema_version === "ReviewV1" && typeof value.summary === "string" && Array.isArray(value.findings)) {
    const cited = value.findings.flatMap((finding) => {
      if (!finding || typeof finding !== "object") return [];
      const ids = (finding as Record<string, unknown>).evidence_ids;
      return Array.isArray(ids) ? ids.filter((item): item is string => typeof item === "string") : [];
    });
    if (cited.length === 0) return null;
    return {
      status: "ok",
      locale,
      model_revision: model,
      summary: value.summary,
      evidence_ids: [...new Set(cited)],
      limitations: Array.isArray(value.limitations) ? value.limitations.filter((item): item is string => typeof item === "string") : [],
      recommendations: ["Đối chiếu findings tại commit đã khóa trước khi cài đặt."]
    };
  }
  if (typeof value.result !== "string" || !value.summary || typeof value.summary !== "object") return null;
  const summary = value.summary as Record<string, unknown>;
  const cited = Array.isArray(summary.evidence)
    ? summary.evidence.filter((item): item is string => typeof item === "string")
    : [];
  if (cited.length === 0) return null;
  const findingCount = typeof summary.findings === "number" ? summary.findings : Array.isArray(value.findings) ? value.findings.length : 0;
  const highest = typeof summary.highest_severity === "string" ? summary.highest_severity : "unknown";
  const checked = typeof summary.files_checked === "number" ? summary.files_checked : bundle.file_count;
  return {
    status: "ok",
    locale,
    model_revision: model,
    summary: `Gateway review: ${findingCount} finding(s), highest severity ${highest}, ${checked} file(s) checked.`,
    explanation: "Đánh giá được chuẩn hóa từ envelope của AI Gateway và chỉ dùng bằng chứng tĩnh đã lọc.",
    evidence_ids: cited,
    limitations: ["AI Gateway envelope được chuẩn hóa về ReviewV1 trước khi sử dụng."],
    recommendations: ["Đối chiếu findings tại commit đã khóa trước khi cài đặt."]
  };
}

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

async function reviewThroughCli(
  bundle: RedactedEvidenceBundle,
  options: ProviderAdapterOptions,
  model: string,
  locale: Locale
): Promise<ReviewV1> {
  if (!options.cliRunner) {
    return { status: "skipped", reason: "cli_runner_unconfigured_fallback_required", locale, model_revision: model };
  }
  const provider = options.provider as "codex_cli" | "claude_cli";
  const gatewayUrl =
    options.gatewayUrl ??
    (provider === "codex_cli" ? "https://api.openai.com/v1" : "https://api.anthropic.com");
  const isolation = buildCliIsolationConfig(provider, gatewayUrl, options.allowedGatewayOrigins);
  const emptyWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-cli-work-"));
  const tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-cli-home-"));
  try {
    const env: Record<string, string> = {
      HOME: tempHomeDir,
      PATH: "/usr/bin:/bin",
      ...(provider === "codex_cli"
        ? { OPENAI_API_KEY: options.apiKey!, OPENAI_BASE_URL: gatewayUrl }
        : { ANTHROPIC_API_KEY: options.apiKey!, ANTHROPIC_BASE_URL: gatewayUrl })
    };
    const args =
      provider === "codex_cli"
        ? ["exec", "--model", model, "--sandbox", "read-only", "--disable-tools", "--json"]
        : ["--print", "--model", model, "--tools", "", "--strict-mcp-config", "--output-format", "json"];
    const stdin = JSON.stringify({ schema_version: "1.0", locale, evidence: bundle, allowed_egress: isolation.allowedEgressHost });
    const out = await options.cliRunner.run({
      provider,
      command: provider === "codex_cli" ? "codex" : "claude",
      args,
      cwd: emptyWorkDir,
      env,
      stdin,
      timeoutMs: options.timeoutMs ?? 180_000
    });
    if (out.timed_out) {
      return { status: "failed", reason: "CLI_PROVIDER_TIMEOUT", locale, model_revision: model };
    }
    if (out.exit_code !== 0 || !out.stdout.trim()) {
      return { status: "failed", reason: `CLI_PROVIDER_EXIT_${out.exit_code}`, locale, model_revision: model };
    }
    let parsed: ReviewV1;
    try {
      parsed = JSON.parse(out.stdout) as ReviewV1;
    } catch {
      return { status: "failed", reason: "CLI_PROVIDER_INVALID_JSON", locale, model_revision: model };
    }
    if (!parsed || parsed.status !== "ok") {
      return { status: "failed", reason: "CLI_PROVIDER_INVALID_REVIEW", locale, model_revision: model };
    }
    const citations = validateReviewCitations(parsed, bundle);
    if (!citations.valid) {
      return {
        status: "failed",
        reason: `invalid_evidence_citation:${citations.invalid_ids.join(",")}`,
        locale,
        model_revision: model
      };
    }
    return { ...parsed, locale, model_revision: parsed.model_revision ?? model };
  } finally {
    fs.rmSync(emptyWorkDir, { recursive: true, force: true });
    fs.rmSync(tempHomeDir, { recursive: true, force: true });
  }
}

async function reviewThroughProvider(bundle: RedactedEvidenceBundle, options: ProviderAdapterOptions, model: string, locale: Locale): Promise<ReviewV1> {
  if (!options.transport) return { status: "skipped", reason: "provider_transport_unconfigured", locale };
  const maxInputTokens = options.maxInputTokens ?? 16_000;
  const maxOutputTokens = Math.min(options.maxOutputTokens ?? 3_000, 3_000);
  const serializedEvidence = JSON.stringify({ schema_version: "1.0", locale, evidence: bundle });
  if (estimateTokens(serializedEvidence) > maxInputTokens) {
    return { status: "failed", reason: "PROVIDER_INPUT_TOKEN_LIMIT_EXCEEDED", locale, model_revision: model };
  }

  const endpoint = options.gatewayUrl ?? (
    options.provider === "anthropic_messages"
      ? "https://api.anthropic.com/v1/messages"
      : options.provider === "openai_chat"
        ? "https://api.openai.com/v1/chat/completions"
        : "https://api.openai.com/v1/responses"
  );
  assertAllowedProviderEndpoint(endpoint, options.allowedGatewayOrigins);
  const request = providerRequest(options.provider, endpoint, options.apiKey!, model, bundle, locale, maxOutputTokens);
  const maxRetries = 2;
  let lastReason = "PROVIDER_REQUEST_FAILED";
  const jitterFn = options.jitterFn ?? Math.random;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let response: ProviderHttpResponse;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      const timeoutPromise = new Promise<ProviderHttpResponse>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          reject(new Error("PROVIDER_TIMEOUT"));
        }, options.timeoutMs ?? 180_000);
      });
      response = await Promise.race([options.transport.send(request, controller.signal), timeoutPromise]);
    } catch (error) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      return { status: "failed", reason: error instanceof Error ? error.message : "PROVIDER_TIMEOUT", locale, model_revision: model };
    }
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (response.status >= 200 && response.status < 300) {
      try {
        const candidate = normalizeGatewayReview(extractProviderJson(options.provider, response.body), bundle, locale, model);
        if (!candidate || candidate.status !== "ok") return { status: "failed", reason: "PROVIDER_INVALID_REVIEW", locale, model_revision: model };
        const citations = validateReviewCitations(candidate, bundle);
        if (!citations.valid) return { status: "failed", reason: `invalid_evidence_citation:${citations.invalid_ids.join(",")}`, locale, model_revision: model };
        return { ...candidate, locale, model_revision: candidate.model_revision ?? model };
      } catch {
        return { status: "failed", reason: "PROVIDER_INVALID_JSON", locale, model_revision: model };
      }
    }
    lastReason = `PROVIDER_HTTP_${response.status}`;
    if (![408, 409, 429, 500, 502, 503, 504].includes(response.status) || attempt === maxRetries) break;
    const baseDelay = (options.retryBaseDelayMs ?? 100) * 2 ** attempt;
    const jitter = Math.floor(Math.max(0, Math.min(1, jitterFn())) * Math.max(1, Math.floor(baseDelay * 0.25)));
    await new Promise((resolve) => setTimeout(resolve, baseDelay + jitter));
  }
  return { status: "failed", reason: lastReason, locale, model_revision: model };
}

export function buildCliIsolationConfig(
  provider: "codex_cli" | "claude_cli",
  gatewayUrl: string,
  allowedGatewayOrigins?: string[]
): {
  allowedEgressHost: string;
  envAllowlist: string[];
  toolsDisabled: boolean;
  emptyWorkspace: true;
  tempHome: true;
} {
  const url = assertAllowedProviderEndpoint(gatewayUrl, allowedGatewayOrigins);
  return {
    allowedEgressHost: url.host,
    envAllowlist: provider === "codex_cli" ? ["OPENAI_API_KEY", "OPENAI_BASE_URL"] : ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
    toolsDisabled: true,
    emptyWorkspace: true,
    tempHome: true
  };
}

export async function reviewEvidence(
  bundle: RedactedEvidenceBundle,
  options: ProviderAdapterOptions
): Promise<ReviewV1> {
  const locale: Locale = options.locale ?? "vi";
  const model = options.model ?? (options.provider === "fixture" ? "fixture-reviewer-v1" : "unconfigured");

  // Enforce tool-disabling AND sandbox verification for CLI adapters (01.4c)
  if ((options.provider === "codex_cli" || options.provider === "claude_cli") && !options.toolsVerifiedDisabled) {
    return {
      status: "skipped",
      reason: "cli_tools_disable_unverified_fallback_required",
      locale
    };
  }
  if ((options.provider === "codex_cli" || options.provider === "claude_cli") && !options.sandboxVerified) {
    return {
      status: "skipped",
      reason: "cli_sandbox_unverified_fallback_required",
      locale
    };
  }

  // Require API key for non-fixture providers
  if (options.provider !== "fixture" && !options.apiKey) {
    return {
      status: "skipped",
      reason: "missing_provider_credentials",
      locale
    };
  }

  // Budget reservation (01.4e)
  const reservationId = options.reservationId ?? `res_${Date.now()}`;
  const utcDay = options.utcDay ?? new Date().toISOString().slice(0, 10);
  if (options.budget) {
    const reserved = options.budget.reserve({
      reservation_id: reservationId,
      utc_day: utcDay,
      provider: options.provider,
      bucket: options.budgetBucket ?? "review",
      model,
      max_input_tokens: options.maxInputTokens ?? 16000,
      max_output_tokens: options.maxOutputTokens ?? 3000
    });
    if (!reserved.ok) {
      return {
        status: "skipped",
        reason: reserved.reason.toLowerCase(),
        locale
      };
    }
  }

  if (options.provider === "codex_cli" || options.provider === "claude_cli") {
    const review = await reviewThroughCli(bundle, options, model, locale);
    if (options.budget) {
      options.budget.settle({
        reservation_id: reservationId,
        model,
        unknown_usage_timeout: review.status === "failed" && review.reason === "CLI_PROVIDER_TIMEOUT"
      });
    }
    return review;
  }

  if (options.provider !== "fixture") {
    const review = await reviewThroughProvider(bundle, options, model, locale);
    if (options.budget) {
      options.budget.settle({
        reservation_id: reservationId,
        model,
        unknown_usage_timeout: review.status === "failed" && (review.reason?.startsWith("PROVIDER_HTTP_") || review.reason === "PROVIDER_TIMEOUT")
      });
    }
    return review;
  }

  // Deterministic fixture review (safe, offline, evidence-cited)
  const findingItems = bundle.items.filter((i) => i.kind === "finding");
  const citedIds = options.simulateInvalidCitation
    ? ["f_fabricated_nonexistent_id"]
    : bundle.items.map((i) => i.evidence_id);

  const inferredPermissions: string[] = [];
  for (const item of findingItems) {
    if (item.summary.includes("network") || item.summary.includes("data_exfiltration")) {
      inferredPermissions.push("network_egress");
    }
    if (item.summary.includes("command_execution")) {
      inferredPermissions.push("shell_execution");
    }
    if (item.summary.includes("credential_access")) {
      inferredPermissions.push("credential_read");
    }
    if (item.summary.includes("file_system")) {
      inferredPermissions.push("filesystem_write");
    }
  }

  const candidate: ReviewV1 = {
    status: "ok",
    locale,
    model_revision: model,
    summary:
      locale === "vi"
        ? findingItems.length === 0
          ? `Tại commit ${bundle.commit.slice(0, 8)}, không ghi nhận phát hiện tĩnh bất thường trong ${bundle.file_count} tệp đã kiểm tra.`
          : `Tại commit ${bundle.commit.slice(0, 8)}, ghi nhận ${findingItems.length} phát hiện tĩnh cần rà soát trước khi cài đặt.`
        : findingItems.length === 0
          ? `At commit ${bundle.commit.slice(0, 8)}, no static anomalies were observed across ${bundle.file_count} checked files.`
          : `At commit ${bundle.commit.slice(0, 8)}, ${findingItems.length} static findings require review prior to installation.`,
    capabilities: [
      locale === "vi"
        ? `Phạm vi gồm ${bundle.file_count} tệp tĩnh tại ${bundle.path}.`
        : `Scope includes ${bundle.file_count} static files under ${bundle.path}.`
    ],
    inferred_permissions: [...new Set(inferredPermissions)],
    explanation:
      locale === "vi"
        ? "Đánh giá chỉ dựa trên bằng chứng tĩnh đã lọc; không thực thi mã nguồn và không kiểm chứng hành vi runtime."
        : "Assessment is based solely on redacted static evidence; source code was not executed and runtime behavior was not verified.",
    evidence_ids: citedIds,
    limitations: [
      locale === "vi"
        ? "Phân tích tĩnh không bảo đảm phần mềm an toàn tuyệt đối và chưa kiểm chứng kết nối thực tế."
        : "Static analysis does not guarantee safety and does not verify runtime network connections."
    ],
    recommendations:
      findingItems.length > 0
        ? [
            locale === "vi"
              ? "Đọc kỹ các phát hiện và đối chiếu đúng commit trước khi cài đặt."
              : "Inspect each finding at the pinned commit before installing."
          ]
        : [
            locale === "vi"
              ? "Kiểm tra lại giấy phép và phiên bản commit khi sử dụng."
              : "Verify the repository license and pinned commit before use."
          ],
    uncertainty: [
      locale === "vi"
        ? "Hành vi động khi chạy trong môi trường thật chưa được xác minh."
        : "Dynamic runtime behavior has not been verified."
    ]
  };

  if (options.budget) {
    options.budget.settle({
      reservation_id: reservationId,
      actual_input_tokens: 1200,
      actual_output_tokens: 300,
      model
    });
  }

  // Validate evidence citations strictly (01.4d)
  const citationCheck = validateReviewCitations(candidate, bundle);
  if (!citationCheck.valid) {
    return {
      status: "failed",
      reason: `invalid_evidence_citation:${citationCheck.invalid_ids.join(",")}`,
      locale,
      model_revision: model
    };
  }

  return candidate;
}
