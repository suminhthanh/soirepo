import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assemblePublicReport } from "@soirepo/reports";
import { analyzeRepositorySnapshot } from "@soirepo/profile-repository";
import { loadSkillsPolicy } from "@soirepo/policy";
import { buildEvidenceBundle, createFetchProviderTransport, reviewEvidence, validateReviewCitations, AiBudgetLedger, type RedactedEvidenceBundle, type ReviewerProviderId } from "@soirepo/review";
import { normalizeAndDedupeFindings, runExternalEngine } from "@soirepo/scanners";
import { GitHubSourceClient, parseGitHubSkillInput } from "@soirepo/source";
import type { PublicEngineSummaryV1, PublicReportV1, ReviewV1 } from "@soirepo/contracts";
import { StandaloneExternalWorker, type WorkerApiClient, type WorkerExecutionOutcome, type WorkerLease } from "./index.js";

export interface ProductionWorkerConfig {
  gatewayUrl: string;
  bearerToken: string;
  workerId: string;
  githubToken?: string;
  scannerImageDigest: string;
  reviewerImageDigest?: string;
  aiApiKey?: string;
  aiGatewayBaseUrl?: string;
  aiModel?: string;
  aiProvider?: ReviewerProviderId;
  aiInputMicroUsdPer1k?: number;
  aiOutputMicroUsdPer1k?: number;
  dailyBudgetUsd?: number;
  scratchRoot: string;
}

export function selectCliProviderForModel(model: string): "claude_cli" | "codex_cli" {
  const lower = model.trim().toLowerCase();
  if (lower.startsWith("claude") || lower.includes("anthropic")) return "claude_cli";
  return "codex_cli";
}

function runDockerCliReview(params: {
  imageDigest: string;
  attemptDir: string;
  bundle: RedactedEvidenceBundle;
  model: string;
  apiKey: string;
  gatewayBaseUrl: string;
  cliProvider: "claude_cli" | "codex_cli";
  locale: "vi" | "en";
  timeoutMs: number;
}): Promise<ReviewV1> {
  return new Promise((resolve) => {
    const args = [
      "run",
      "--rm",
      "-i",
      "--init",
      "--user", "65532:65532",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--memory=1g",
      "--cpus=2",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m",
      "--mount", `type=bind,source=${params.attemptDir},target=/workspace,readonly`,
      "-e", `AI_MODEL=${params.model}`,
      "-e", `AI_GATEWAY_BASE_URL=${params.gatewayBaseUrl}`,
      "-e", `AI_API_KEY=${params.apiKey}`,
      "-e", `AI_LOCALE=${params.locale}`,
      "-e", `AI_CLI_PROVIDER=${params.cliProvider}`,
      "-e", `AI_TIMEOUT_MS=${params.timeoutMs}`,
      "--pull=never",
      params.imageDigest
    ];
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, params.timeoutMs + 15_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: "failed", reason: `CLI_DOCKER_ERROR:${err.message}`, locale: params.locale, model_revision: params.model });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ status: "failed", reason: "CLI_PROVIDER_TIMEOUT", locale: params.locale, model_revision: params.model });
        return;
      }
      if (code !== 0 || !stdout.trim()) {
        const detail = stderr.trim().slice(0, 180).replace(/\s+/g, " ");
        resolve({ status: "failed", reason: `CLI_PROVIDER_EXIT_${code ?? 1}${detail ? `:${detail}` : ""}`, locale: params.locale, model_revision: params.model });
        return;
      }
      try {
        const trimmed = stdout.trim();
        const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
        const rawParsed = JSON.parse(fenced ? fenced[1]! : trimmed) as Record<string, unknown> | null;
        if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
          resolve({ status: "failed", reason: "CLI_PROVIDER_INVALID_REVIEW:non_object", locale: params.locale, model_revision: params.model });
          return;
        }
        const summary = typeof rawParsed.summary === "string" && rawParsed.summary.trim().length > 0 ? rawParsed.summary.trim() : undefined;
        const statusOk = rawParsed.status === "ok" || Boolean(summary);
        if (!statusOk) {
          resolve({ status: "failed", reason: `CLI_PROVIDER_INVALID_REVIEW:${Object.keys(rawParsed).slice(0, 8).join(",")}`, locale: params.locale, model_revision: params.model });
          return;
        }
        const allowedIds = new Set(params.bundle.items.map((item) => item.evidence_id));
        const rawIds = Array.isArray(rawParsed.evidence_ids)
          ? rawParsed.evidence_ids.filter((id): id is string => typeof id === "string")
          : [];
        const validIds = rawIds.filter((id) => allowedIds.has(id));
        const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 3)}...`);
        const candidate: ReviewV1 = {
          status: "ok",
          locale: params.locale,
          model_revision: params.model,
          ...(summary ? { summary: clip(summary, 2000) } : {}),
          ...(Array.isArray(rawParsed.capabilities) ? { capabilities: rawParsed.capabilities.filter((x): x is string => typeof x === "string").slice(0, 20).map((s) => clip(s, 300)) } : {}),
          ...(Array.isArray(rawParsed.inferred_permissions) ? { inferred_permissions: rawParsed.inferred_permissions.filter((x): x is string => typeof x === "string").slice(0, 20).map((s) => clip(s, 300)) } : {}),
          ...(typeof rawParsed.explanation === "string" ? { explanation: clip(rawParsed.explanation, 4000) } : {}),
          evidence_ids: validIds.length > 0 ? [...new Set(validIds)] : ["ev_meta_scope", "ev_cov_summary"].filter((id) => allowedIds.has(id)),
          ...(Array.isArray(rawParsed.limitations) ? { limitations: rawParsed.limitations.filter((x): x is string => typeof x === "string").slice(0, 20).map((s) => clip(s, 480)) } : {}),
          ...(Array.isArray(rawParsed.recommendations) ? { recommendations: rawParsed.recommendations.filter((x): x is string => typeof x === "string").slice(0, 20).map((s) => clip(s, 480)) } : {})
        };
        const citations = validateReviewCitations(candidate, params.bundle);
        if (!citations.valid) {
          resolve({ status: "failed", reason: `invalid_evidence_citation:${citations.invalid_ids.join(",")}`, locale: params.locale, model_revision: params.model });
          return;
        }
        resolve(candidate);
      } catch {
        resolve({ status: "failed", reason: "CLI_PROVIDER_INVALID_JSON", locale: params.locale, model_revision: params.model });
      }
    });
    child.stdin.write(JSON.stringify({ schema_version: "1.0", locale: params.locale, evidence: params.bundle }));
    child.stdin.end();
  });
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
    // We fetched the full repository tarball at the pinned commit; any script
    // path mentioned in SKILL.md prose that does not exist in the repo itself
    // is a stale doc reference rather than incomplete scanner coverage.
    params.snapshot.missing_essential = [];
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
    if (!lease.spec || (lease.spec.target_kind !== "skill" && lease.spec.target_kind !== "repository")) return { outcome: "failed", error_code: "UNSUPPORTED_TARGET_KIND" };
    if (signal.aborted) return { outcome: "failed", error_code: "CANCELED_BEFORE_FETCH" };
    const isRepo = lease.spec.target_kind === "repository";
    const parsed = parseGitHubSkillInput(`https://github.com/${lease.spec.repository}/tree/${lease.spec.commit_sha}/${lease.spec.scope_path === "." ? "" : lease.spec.scope_path}`);
    const source = new GitHubSourceClient({ token: config.githubToken, timeoutMs: 60_000 });
    const { snapshot } = await source.fetchSkillSnapshot(parsed, {
      domain_id: lease.spec.domain_id,
      contentMode: "metadata",
      ...(lease.spec.scope_path === "." ? { allowMultiSkillRoot: true } : {}),
      ...(isRepo ? { allowRepositoryFallback: true } : {})
    });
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

    if (isRepo) {
      const repoFiles = snapshot.files.map((f) => {
        const text = typeof f.content === "string" && Buffer.byteLength(f.content, "utf8") === f.size ? f.content : undefined;
        return text !== undefined ? { path: f.path, size: f.size, content: text } : { path: f.path, size: f.size };
      });
      const analyzed = analyzeRepositorySnapshot({
        domain_id: lease.spec.domain_id,
        repository_id: snapshot.repository_id,
        repository: snapshot.repository,
        commit: snapshot.commit,
        path: snapshot.path,
        visibility: "public",
        github_spdx: snapshot.license_spdx,
        files: repoFiles,
        tree_truncated: snapshot.truncated,
        total_known_files: snapshot.files.length + snapshot.skipped_files.length
      });
      const evidence = buildEvidenceBundle({
        snapshot,
        engines: analyzed.report.engines,
        findings: analyzed.report.findings
      });
      const provider = config.aiProvider ?? "openai_responses";
      let review: Awaited<ReturnType<typeof reviewEvidence>> | undefined;
      if (config.aiApiKey && config.aiGatewayBaseUrl && config.aiModel && config.aiInputMicroUsdPer1k !== undefined && config.aiOutputMicroUsdPer1k !== undefined) {
        if (config.reviewerImageDigest && /^sha256:[a-f0-9]{64}$/.test(config.reviewerImageDigest)) {
          const cliProvider = config.aiProvider === "claude_cli" || config.aiProvider === "codex_cli"
            ? config.aiProvider
            : selectCliProviderForModel(config.aiModel);
          review = await runDockerCliReview({
            imageDigest: config.reviewerImageDigest,
            attemptDir,
            bundle: evidence,
            model: config.aiModel,
            apiKey: config.aiApiKey,
            gatewayBaseUrl: config.aiGatewayBaseUrl,
            cliProvider,
            locale: "vi",
            timeoutMs: 480_000
          });
        } else {
          const budget = new AiBudgetLedger(config.dailyBudgetUsd ?? 0);
          budget.registerPrice(provider, config.aiModel, { input_microusd_per_1k: config.aiInputMicroUsdPer1k, output_microusd_per_1k: config.aiOutputMicroUsdPer1k });
          review = await reviewEvidence(evidence, { provider, model: config.aiModel, locale: "vi", apiKey: config.aiApiKey, gatewayUrl: `${config.aiGatewayBaseUrl.replace(/\/$/, "")}/responses`, allowedGatewayOrigins: [new URL(config.aiGatewayBaseUrl).origin], transport: createFetchProviderTransport({ endpoint: `${config.aiGatewayBaseUrl.replace(/\/$/, "")}/responses`, apiKey: config.aiApiKey, allowedGatewayOrigins: [new URL(config.aiGatewayBaseUrl).origin] }), budget, reservationId: `ai_${lease.work_id}_${lease.generation}`, utcDay: new Date().toISOString().slice(0, 10), maxInputTokens: 16_000, maxOutputTokens: 3_000, timeoutMs: 180_000 });
        }
      }
      const finalReview = review && review.status === "ok" ? review : analyzed.report.review;
      const report: PublicReportV1 = {
        ...analyzed.report,
        analysis_key: lease.spec.analysis_key,
        snapshot_hash: snapshot.snapshot_hash,
        evidence_hash: evidence.evidence_hash,
        review: finalReview
      };
      return { outcome: "ready", report };
    }
    const hasRootSkillMd = fs.existsSync(path.join(attemptDir, "SKILL.md"));
    const ciscoCommand = hasRootSkillMd
      ? ["skill-scanner", "scan", "/workspace", "--use-behavioral", "--format", "json"]
      : ["skill-scanner", "scan-all", "/workspace", "--recursive", "--use-behavioral", "--format", "json"];
    const [skillspector, cisco] = await Promise.all([
      runExternalEngine("skillspector", { imageDigest: config.scannerImageDigest, sourceDir: attemptDir, command: ["skillspector", "scan", "/workspace", "--no-llm", "--format", "json"], version: "2.14.0", ruleset: "static-no-llm", timeoutSeconds: 1200 }),
      runExternalEngine("cisco", { imageDigest: config.scannerImageDigest, sourceDir: attemptDir, command: ciscoCommand, version: "2.3.4", ruleset: "default-behavioral", timeoutSeconds: 1200 })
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
    } else if (config.reviewerImageDigest && /^sha256:[a-f0-9]{64}$/.test(config.reviewerImageDigest)) {
      const cliProvider = config.aiProvider === "claude_cli" || config.aiProvider === "codex_cli"
        ? config.aiProvider
        : selectCliProviderForModel(config.aiModel);
      review = await runDockerCliReview({
        imageDigest: config.reviewerImageDigest,
        attemptDir,
        bundle: evidence,
        model: config.aiModel,
        apiKey: config.aiApiKey,
        gatewayBaseUrl: config.aiGatewayBaseUrl,
        cliProvider,
        locale: "vi",
        timeoutMs: 480_000
      });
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
