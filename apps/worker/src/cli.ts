import os from "node:os";
import path from "node:path";
import { createHttpWorkerApiClient } from "./index.js";
import { createProductionWorker, runProductionWorkerLoop } from "./production.js";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING_${name}`);
  return value;
};

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
process.once("SIGINT", () => controller.abort());

const workerId = process.env.WORKER_ID ?? "github-actions-worker";
const scratchRoot = process.env.WORKER_SCRATCH_ROOT ?? path.join(os.tmpdir(), "soirepo-worker");
const client = createHttpWorkerApiClient({ baseUrl: required("GATEWAY_INTERNAL_BASE_URL"), bearerToken: required("WORKER_AUTH_TOKEN"), workerId, domainId: process.env.WORKER_DOMAIN_ID ?? "public" });
const worker = createProductionWorker(client, {
  gatewayUrl: required("GATEWAY_INTERNAL_BASE_URL"),
  bearerToken: required("WORKER_AUTH_TOKEN"),
  workerId,
  githubToken: process.env.GITHUB_API_TOKEN,
  scannerImageDigest: required("SCANNER_IMAGE_DIGEST"),
  reviewerImageDigest: process.env.REVIEWER_IMAGE_DIGEST,
  aiApiKey: process.env.AI_API_KEY,
  aiGatewayBaseUrl: process.env.AI_GATEWAY_BASE_URL,
  aiModel: process.env.AI_MODEL,
  aiProvider: (process.env.AI_REVIEWER as "openai_responses" | "codex_cli" | "claude_cli" | undefined) ?? "openai_responses",
  aiInputMicroUsdPer1k: process.env.AI_INPUT_MICROUSD_PER_1K ? Number(process.env.AI_INPUT_MICROUSD_PER_1K) : undefined,
  aiOutputMicroUsdPer1k: process.env.AI_OUTPUT_MICROUSD_PER_1K ? Number(process.env.AI_OUTPUT_MICROUSD_PER_1K) : undefined,
  dailyBudgetUsd: process.env.DAILY_AI_BUDGET_USD ? Number(process.env.DAILY_AI_BUDGET_USD) : 0,
  scratchRoot
});
const oneShot = process.env.WORKER_ONE_SHOT === "true";
const maxJobs = process.env.WORKER_MAX_JOBS ? Number(process.env.WORKER_MAX_JOBS) : 5;
await runProductionWorkerLoop({ worker, pollMs: Number(process.env.WORKER_POLL_MS ?? 5_000), oneShot, maxJobs, signal: controller.signal });
