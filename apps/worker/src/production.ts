import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assemblePublicReport } from "@soirepo/reports";
import { loadSkillsPolicy } from "@soirepo/policy";
import { buildEvidenceBundle, createFetchProviderTransport, reviewEvidence, AiBudgetLedger, type ReviewerProviderId } from "@soirepo/review";
import { normalizeAndDedupeFindings, runExternalEngine } from "@soirepo/scanners";
import { findMissingReferencedScripts, GitHubSourceClient, parseGitHubSkillInput } from "@soirepo/source";
import type { PublicEngineSummaryV1, PublicReportV1 } from "@soirepo/contracts";
import { StandaloneExternalWorker, type WorkerApiClient, type WorkerExecutionOutcome, type WorkerLease } from "./index.js";

export interface ProductionWorkerConfig {
  gatewayUrl: string;
  bearerToken: string;
  workerId: string;
  githubToken?: string;
  scannerImageDigest: string;
  aiApiKey?: string;
  aiGatewayBaseUrl?: string;
  aiModel?: string;
  aiProvider?: ReviewerProviderId;
  aiInputMicroUsdPer1k?: number;
  aiOutputMicroUsdPer1k?: number;
  dailyBudgetUsd?: number;
  scratchRoot: string;
}

async function populateSnapshotFromTarball(params: {
  owner: string;
  repo: string;
  commit: string;
  token?: string;
  attemptDir: string;
  snapshot: Awaited<ReturnType<GitHubSourceClient["fetchSkillSnapshot"]>>["snapshot"];
}): Promise<void> {
  const tarDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-tarball-"));
  const archivePath = path.join(tarDir, "repo.tar.gz");
  const extractDir = path.join(tarDir, "src");
  fs.mkdirSync(extractDir, { recursive: true });
  try {
    const headers: Record<string, string> = {
      "User-Agent": "SoiRepo/1.0 (+https://soirepo.zerobin.cc)",
      ...(params.token ? { Authorization: `Bearer ${params.token}` } : {})
    };
    const url = `https://codeload.github.com/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/tar.gz/${encodeURIComponent(params.commit)}`;
    const response = await fetch(url, { headers, redirect: "follow" });
    if (!response.ok) throw new Error(`GITHUB_TARBALL_HTTP_${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    fs.writeFileSync(archivePath, Buffer.from(arrayBuffer), { mode: 0o600 });
    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir, "--strip-components=1", "--no-same-owner", "--no-same-permissions"], { stdio: "ignore" });

    const realExtractDir = fs.realpathSync(extractDir);
    const scopePrefix = params.snapshot.path === "." ? "" : params.snapshot.path;
    for (const file of params.snapshot.files) {
      const relInRepo = scopePrefix ? path.posix.join(scopePrefix, file.path) : file.path;
      const srcPath = path.resolve(realExtractDir, relInRepo);
      if (!srcPath.startsWith(`${realExtractDir}${path.sep}`)) throw new Error("TARBALL_PATH_ESCAPE");
      if (!fs.existsSync(srcPath)) continue;
      const lstat = fs.lstatSync(srcPath);
      if (!lstat.isFile() || lstat.isSymbolicLink()) continue;
      const realSrcPath = fs.realpathSync(srcPath);
      if (!realSrcPath.startsWith(`${realExtractDir}${path.sep}`)) throw new Error("TARBALL_PATH_ESCAPE");
      const bytes = fs.readFileSync(realSrcPath);
      file.content = bytes.toString("utf8");
      const relative = file.path === "." ? "SKILL.md" : file.path;
      const destination = path.resolve(params.attemptDir, relative);
      if (!destination.startsWith(`${path.resolve(params.attemptDir)}${path.sep}`)) throw new Error("SNAPSHOT_PATH_ESCAPE");
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
      fs.writeFileSync(destination, bytes, { mode: 0o644, flag: "wx" });
    }
    params.snapshot.missing_essential = findMissingReferencedScripts(params.snapshot.files);
  } finally {
    fs.rmSync(tarDir, { recursive: true, force: true });
  }
}

function scannerSummary(summary: PublicEngineSummaryV1, snapshot: Awaited<ReturnType<GitHubSourceClient["fetchSkillSnapshot"]>>["snapshot"]): PublicEngineSummaryV1 {
  return { ...summary, files_considered: snapshot.files.length + snapshot.skipped_files.length, files_checked: snapshot.files.length, files_skipped: snapshot.skipped_files.length };
}

export function createProductionExecutor(config: ProductionWorkerConfig) {
  if (!/^sha256:[a-f0-9]{64}$/.test(config.scannerImageDigest)) throw new Error("SCANNER_IMAGE_DIGEST_REQUIRED");
  return async (lease: WorkerLease, attemptDir: string, signal: AbortSignal): Promise<WorkerExecutionOutcome> => {
    if (!lease.spec || lease.spec.target_kind !== "skill") return { outcome: "failed", error_code: "UNSUPPORTED_TARGET_KIND" };
    if (signal.aborted) return { outcome: "failed", error_code: "CANCELED_BEFORE_FETCH" };
    const parsed = parseGitHubSkillInput(`https://github.com/${lease.spec.repository}/tree/${lease.spec.commit_sha}/${lease.spec.scope_path === "." ? "" : lease.spec.scope_path}`);
    const source = new GitHubSourceClient({ token: config.githubToken, timeoutMs: 60_000 });
    const { snapshot } = await source.fetchSkillSnapshot(parsed, { domain_id: lease.spec.domain_id, contentMode: "metadata" });
    if (snapshot.commit !== lease.spec.commit_sha || snapshot.scope_id !== lease.spec.scope_id || snapshot.target_key !== lease.spec.target_key || snapshot.snapshot_hash !== lease.spec.snapshot_hash) {
      return { outcome: "failed", error_code: "FETCHED_SNAPSHOT_BINDING_MISMATCH" };
    }
    await populateSnapshotFromTarball({
      owner: parsed.owner,
      repo: parsed.repo,
      commit: snapshot.commit,
      token: config.githubToken,
      attemptDir,
      snapshot
    });
    const [skillspector, cisco] = await Promise.all([
      runExternalEngine("skillspector", { imageDigest: config.scannerImageDigest, sourceDir: attemptDir, command: ["skillspector", "scan", "/workspace", "--no-llm", "--format", "json"], version: "2.14.0", ruleset: "static-no-llm", timeoutSeconds: 300 }),
      runExternalEngine("cisco", { imageDigest: config.scannerImageDigest, sourceDir: attemptDir, command: ["skill-scanner", "scan", "/workspace", "--use-behavioral", "--format", "json"], version: "2.3.4", ruleset: "default-behavioral", timeoutSeconds: 300 })
    ]);
    if (signal.aborted) return { outcome: "failed", error_code: "CANCELED_DURING_SCAN" };
    const engineResults = [skillspector, cisco].map((result) => ({ ...result, summary: scannerSummary(result.summary, snapshot) }));
    const normalized = normalizeAndDedupeFindings(engineResults.flatMap((result) => result.findings), { repository: snapshot.repository, commit: snapshot.commit, path: snapshot.path, knownFiles: new Set(snapshot.files.map((file) => file.path)) });
    const engines = engineResults.map((result) => result.summary);
    const evidence = buildEvidenceBundle({ snapshot, engines, findings: normalized.findings });
    const provider = config.aiProvider ?? "openai_responses";
    let review: Awaited<ReturnType<typeof reviewEvidence>>;
    if (!config.aiApiKey || !config.aiGatewayBaseUrl || !config.aiModel) {
      review = { status: "skipped", reason: "missing_provider_credentials", locale: "vi", model_revision: config.aiModel ?? "unconfigured" };
    } else if (config.aiInputMicroUsdPer1k === undefined || config.aiOutputMicroUsdPer1k === undefined) {
      review = { status: "skipped", reason: "missing_price_table_paid_provider_blocked", locale: "vi", model_revision: config.aiModel };
    } else {
      const budget = new AiBudgetLedger(config.dailyBudgetUsd ?? 0);
      budget.registerPrice(provider, config.aiModel, { input_microusd_per_1k: config.aiInputMicroUsdPer1k, output_microusd_per_1k: config.aiOutputMicroUsdPer1k });
      review = await reviewEvidence(evidence, { provider, model: config.aiModel, locale: "vi", apiKey: config.aiApiKey, gatewayUrl: `${config.aiGatewayBaseUrl.replace(/\/$/, "")}/responses`, allowedGatewayOrigins: [new URL(config.aiGatewayBaseUrl).origin], transport: createFetchProviderTransport({ endpoint: `${config.aiGatewayBaseUrl.replace(/\/$/, "")}/responses`, apiKey: config.aiApiKey, allowedGatewayOrigins: [new URL(config.aiGatewayBaseUrl).origin] }), budget, reservationId: `ai_${lease.work_id}_${lease.generation}`, utcDay: new Date().toISOString().slice(0, 10), maxInputTokens: 16_000, maxOutputTokens: 3_000, timeoutMs: 180_000 });
    }
    const report = assemblePublicReport({ snapshot, policy: loadSkillsPolicy(), engines, findings: normalized.findings, review, evidence_hash: evidence.evidence_hash, redistribution_allowed: false });
    return { outcome: "ready", report: report as PublicReportV1 };
  };
}

export function createProductionWorker(client: WorkerApiClient, config: ProductionWorkerConfig): StandaloneExternalWorker {
  return new StandaloneExternalWorker(client, "review", createProductionExecutor(config), config.scratchRoot);
}

export async function runProductionWorkerLoop(params: {
  worker: { runOnce(): Promise<{ processed: boolean; submit_status?: number }> };
  pollMs?: number;
  oneShot?: boolean;
  maxJobs?: number;
  signal?: AbortSignal;
}): Promise<{ processedCount: number }> {
  const pollMs = Math.max(500, Math.min(60_000, params.pollMs ?? 5_000));
  const maxJobs = Math.max(1, Math.min(50, params.maxJobs ?? 5));
  let processedCount = 0;
  while (!params.signal?.aborted) {
    try {
      const result = await params.worker.runOnce();
      if (result.processed) {
        processedCount += 1;
        if (params.oneShot && processedCount >= maxJobs) break;
        continue;
      }
      if (params.oneShot) break;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    } catch (error) {
      if (params.oneShot) throw error;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  return { processedCount };
}
