import fs from "node:fs";
import path from "node:path";
import {
  assertPublishableReport,
  canonicalSerialize,
  getTargetCommitOrDigest,
  sha256Hex,
  validatePublicReport,
  type PublicReportV1,
  type RightsDecisionV1,
  type TargetKind
} from "@soirepo/contracts";
import { renderReportMarkdown } from "@soirepo/reports";
import { canPublishReportForTarget } from "@soirepo/rights";

export interface RegistryLatestPointer {
  scope_id: string;
  kind?: TargetKind;
  repository_id: string;
  repository: string;
  path: string;
  report_id: string;
  commit: string;
  verdict: PublicReportV1["verdict"];
  score: number | null;
  policy: string;
  complete: boolean;
  created_at: string;
  revision: number;
  payload_digest: string;
}

export interface RegistryIndex {
  schema_version: "1.0";
  generated_at: string;
  suppression_version: string;
  total_scopes: number;
  recommended_scopes: string[];
  scopes: RegistryLatestPointer[];
}

export interface PublishInput {
  report: PublicReportV1;
  rights: RightsDecisionV1;
  suppressed?: boolean;
  hasUnreviewedSensitiveFinding?: boolean;
  moderatorConfirmedBlock?: boolean;
  expectedParentSha?: string;
  currentHeadSha?: string;
  revision?: number;
}

export interface PublishResult {
  ok: boolean;
  reason?: string;
  report_path?: string;
  payload_digest?: string;
  release_id?: string;
  latest_updated?: boolean;
}

export interface ContributionManifestV1 {
  schema_version: "1.0";
  contribution_id: string;
  repository_id: string;
  repository: string;
  canonical_url: string;
  commit?: string;
  path: string;
  kind: TargetKind;
  digest?: string;
  policy: string;
}

export function validateContributionManifest(manifest: ContributionManifestV1): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (manifest.schema_version !== "1.0") errors.push("SCHEMA_VERSION_UNSUPPORTED");
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(manifest.contribution_id)) errors.push("INVALID_CONTRIBUTION_ID");
  if (!/^\d+$/.test(manifest.repository_id)) errors.push("INVALID_REPOSITORY_ID");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(manifest.repository)) errors.push("INVALID_REPOSITORY");
  const canonicalUrlOk = manifest.kind === "package"
    ? /^https:\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~:@%+,-]+)+$/.test(manifest.canonical_url)
    : /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(manifest.canonical_url);
  if (!canonicalUrlOk) errors.push("INVALID_CANONICAL_URL");
  if (manifest.kind === "package") {
    if (!manifest.digest || !/^(sha256|sha512):[a-f0-9]{32,128}$/.test(manifest.digest)) errors.push("PACKAGE_DIGEST_REQUIRED");
  } else if (!manifest.commit || !/^[a-f0-9]{40}$/.test(manifest.commit)) {
    errors.push("INVALID_COMMIT");
  }
  if (!manifest.path || manifest.path.startsWith("/") || manifest.path.split("/").some((part) => !part || part === "." || part === ".." || /[\u0000-\u001f\u007f]/.test(part))) errors.push("INVALID_SCOPE_PATH");
  if (!["skill", "repository", "mcp", "plugin", "pull_request", "package"].includes(manifest.kind)) errors.push("INVALID_TARGET_KIND");
  if (!manifest.policy || manifest.policy.length > 64) errors.push("INVALID_POLICY");
  if (manifest.digest && !/^(sha256|sha512):[a-f0-9]{32,128}$/.test(manifest.digest)) errors.push("INVALID_DIGEST");
  return { valid: errors.length === 0, errors };
}

export interface PublicationReconciliationResult {
  state: "published" | "missing" | "digest_conflict" | "invalid_report";
  report_path: string;
  expected_digest: string;
  actual_digest?: string;
  reasons?: string[];
}

export function reconcilePublishedReport(
  rootDir: string,
  reportPath: string,
  expectedDigest: string,
  options: { rights?: RightsDecisionV1 } = {}
): PublicationReconciliationResult {
  const fullPath = path.resolve(rootDir, reportPath);
  const root = path.resolve(rootDir);
  if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) throw new Error("PUBLICATION_PATH_ESCAPE");
  if (!fs.existsSync(fullPath)) return { state: "missing", report_path: reportPath, expected_digest: expectedDigest };
  let report: PublicReportV1;
  try {
    report = JSON.parse(fs.readFileSync(fullPath, "utf8")) as PublicReportV1;
  } catch {
    return { state: "invalid_report", report_path: reportPath, expected_digest: expectedDigest, reasons: ["INVALID_JSON"] };
  }
  const schema = validatePublicReport(report);
  if (!schema.valid) {
    return { state: "invalid_report", report_path: reportPath, expected_digest: expectedDigest, reasons: schema.errors };
  }
  const pubCheck = assertPublishableReport(report);
  if (!pubCheck.publishable) {
    return { state: "invalid_report", report_path: reportPath, expected_digest: expectedDigest, reasons: pubCheck.reasons };
  }
  if (options.rights) {
    const rightsCheck = canPublishReportForTarget(options.rights, report.target);
    if (!rightsCheck.allowed) {
      return {
        state: "invalid_report",
        report_path: reportPath,
        expected_digest: expectedDigest,
        reasons: [rightsCheck.reason ?? "RIGHTS_PUBLICATION_DENIED"]
      };
    }
  }
  const actual = `sha256:${sha256Hex(canonicalSerialize(report))}`;
  return {
    state: actual === expectedDigest ? "published" : "digest_conflict",
    report_path: reportPath,
    expected_digest: expectedDigest,
    actual_digest: actual
  };
}

function assertSafeSegment(seg: string, name: string): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(seg) || seg === "." || seg === "..") {
    throw new Error(`INVALID_REGISTRY_SEGMENT:${name}`);
  }
}

function getRegistryCategoryDir(kind: TargetKind): "skills" | "repos" | "mcp" | "packages" {
  switch (kind) {
    case "skill":
      return "skills";
    case "repository":
    case "pull_request":
      return "repos";
    case "mcp":
    case "plugin":
      return "mcp";
    case "package":
      return "packages";
  }
}

function getTargetRegistryKeys(report: PublicReportV1): {
  categoryDir: "skills" | "repos" | "mcp" | "packages";
  ownerKey: string;
  scopeId: string;
  versionOrSha: string;
  displayRepo: string;
  displayPath: string;
} {
  const t = report.target;
  const categoryDir = getRegistryCategoryDir(t.type);
  const scopeId = t.scope_id;
  if (!scopeId || !/^[a-f0-9]{16,64}$/.test(scopeId)) {
    throw new Error("MISSING_OR_INVALID_SCOPE_ID");
  }
  if (t.type === "package") {
    const ownerKey = `${t.ecosystem}-${t.registry.replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const versionOrSha = t.version.replace(/[^A-Za-z0-9._-]/g, "_");
    return {
      categoryDir,
      ownerKey,
      scopeId,
      versionOrSha,
      displayRepo: `${t.ecosystem}:${t.canonical_name}`,
      displayPath: t.version
    };
  }
  const versionOrSha = t.type === "pull_request" ? t.head_commit : t.commit;
  return {
    categoryDir,
    ownerKey: t.repository_id,
    scopeId,
    versionOrSha,
    displayRepo: t.repository,
    displayPath: t.path
  };
}

export function getReportRelativePath(report: PublicReportV1): string {
  const keys = getTargetRegistryKeys(report);
  const reportId = report.report_id;
  assertSafeSegment(keys.ownerKey, "owner_key");
  assertSafeSegment(keys.scopeId, "scope_id");
  assertSafeSegment(keys.versionOrSha, "commit_or_version");
  assertSafeSegment(reportId, "report_id");
  return `registry/${keys.categoryDir}/${keys.ownerKey}/${keys.scopeId}/reports/${keys.versionOrSha}/${reportId}.json`;
}

export interface PublicQueueEntry {
  work_id: string;
  scope_id: string;
  kind: TargetKind;
  state: "queued" | "running" | "validating" | "pending_review";
  updated_at: string;
}

export interface BatchReleaseManifestV1 {
  schema_version: "1.0";
  release_id: string;
  generated_at: string;
  suppression_version: string;
  total_scopes: number;
  report_digests: Record<string, string>;
  payload_digest: string;
}

export interface StagingPromotionDecision {
  promoted: boolean;
  reason?: string;
  public_view: "full" | "pending_only" | "blocked_redacted" | "incomplete_labeled";
  allow_recommended: boolean;
}

/**
 * 03.1d: Enforces staging -> public promotion rules:
 * - Sensitive/unreviewed findings show pending_only until cleared
 * - Incomplete reports may publish with explicit label but never enter recommendations
 * - BLOCKED publishes only after moderator confirmation with harmful evidence stripped
 */
export function evaluateStagingPromotion(params: {
  report: PublicReportV1;
  rights: RightsDecisionV1;
  suppressed?: boolean;
  hasUnreviewedSensitiveFinding?: boolean;
  moderatorConfirmedBlock?: boolean;
}): StagingPromotionDecision {
  if (params.suppressed) {
    return { promoted: false, reason: "TARGET_SUPPRESSED", public_view: "pending_only", allow_recommended: false };
  }
  const rightsCheck = canPublishReportForTarget(params.rights, params.report.target);
  if (!rightsCheck.allowed) {
    return {
      promoted: false,
      reason: rightsCheck.reason ?? "RIGHTS_HELD",
      public_view: "pending_only",
      allow_recommended: false
    };
  }
  if (params.hasUnreviewedSensitiveFinding) {
    return {
      promoted: false,
      reason: "SENSITIVE_FINDING_PENDING_REVIEW",
      public_view: "pending_only",
      allow_recommended: false
    };
  }
  if (params.report.verdict === "BLOCKED") {
    if (!params.moderatorConfirmedBlock) {
      return {
        promoted: false,
        reason: "BLOCKED_REQUIRES_MODERATOR_CONFIRMATION",
        public_view: "pending_only",
        allow_recommended: false
      };
    }
    return { promoted: true, public_view: "blocked_redacted", allow_recommended: false };
  }
  if (params.report.verdict === "INCOMPLETE" || !params.report.coverage.complete) {
    return { promoted: true, public_view: "incomplete_labeled", allow_recommended: false };
  }
  const allowRecommended =
    params.report.target.type === "skill" &&
    params.report.score !== null &&
    params.report.score >= 75 &&
    (params.report.verdict === "LOW_RISK" || params.report.verdict === "CAUTION");
  return { promoted: true, public_view: "full", allow_recommended: allowRecommended };
}

export class RegistryPublisher {
  constructor(private readonly rootDir: string) {}

  getRootDir(): string {
    return this.rootDir;
  }

  publishReport(input: PublishInput): PublishResult {
    // 1. Optimistic parent SHA check (03.1e: prevent lost updates, no force push)
    if (
      input.expectedParentSha &&
      input.currentHeadSha &&
      input.expectedParentSha !== input.currentHeadSha
    ) {
      return { ok: false, reason: "PARENT_SHA_MISMATCH_REBASE_REQUIRED" };
    }

    // 2. Suppression, bound Rights, & staging promotion moderation gate (03.1d, R2)
    const promotion = evaluateStagingPromotion({
      report: input.report,
      rights: input.rights,
      suppressed: input.suppressed,
      hasUnreviewedSensitiveFinding: input.hasUnreviewedSensitiveFinding,
      moderatorConfirmedBlock: input.moderatorConfirmedBlock
    });
    if (!promotion.promoted) {
      return { ok: false, reason: promotion.reason ?? "STAGING_PROMOTION_BLOCKED" };
    }

    // 3. Schema + fixture rejection + scope_id gate (01.1c, 03.1d, 04.2d)
    const check = assertPublishableReport(input.report);
    if (!check.publishable) {
      return { ok: false, reason: check.reasons.join("; ") };
    }
    if (!input.report.target.scope_id || !/^[a-f0-9]{16,64}$/.test(input.report.target.scope_id)) {
      return { ok: false, reason: "MISSING_OR_INVALID_SCOPE_ID" };
    }

    const relJsonPath = getReportRelativePath(input.report);
    const fullJsonPath = path.join(this.rootDir, relJsonPath);
    const fullMdPath = fullJsonPath.replace(/\.json$/, ".md");
    const serialized = JSON.stringify(input.report, null, 2) + "\n";
    const payloadDigest = `sha256:${sha256Hex(canonicalSerialize(input.report))}`;

    // 4. Immutability conflict check (03.1f): same report_id with different digest -> STOP & conflict
    if (fs.existsSync(fullJsonPath)) {
      const existing = JSON.parse(fs.readFileSync(fullJsonPath, "utf8")) as PublicReportV1;
      const existingDigest = `sha256:${sha256Hex(canonicalSerialize(existing))}`;
      if (existingDigest !== payloadDigest) {
        return { ok: false, reason: "OBJECT_DIGEST_CONFLICT" };
      }
      // Idempotent re-publish of identical report
      return {
        ok: true,
        report_path: relJsonPath,
        payload_digest: payloadDigest,
        release_id: `rel_${sha256Hex(payloadDigest).slice(0, 12)}`,
        latest_updated: false
      };
    }

    // Atomic staging + rename for all publication artifacts (03.1e, Round 2 Finding 8)
    const keys = getTargetRegistryKeys(input.report);
    const scopeDir = path.join(this.rootDir, "registry", keys.categoryDir, keys.ownerKey, keys.scopeId);
    const latestPath = path.join(scopeDir, "latest.json");
    const historyPath = path.join(scopeDir, "history.json");
    const metaPath = path.join(scopeDir, "metadata.json");

    const pointer: RegistryLatestPointer = {
      scope_id: keys.scopeId,
      kind: input.report.target.type,
      repository_id: keys.ownerKey,
      repository: keys.displayRepo,
      path: keys.displayPath,
      report_id: input.report.report_id,
      commit: getTargetCommitOrDigest(input.report.target),
      verdict: input.report.verdict,
      score: input.report.score,
      policy: input.report.policy,
      complete: input.report.coverage.complete,
      created_at: input.report.created_at,
      revision: input.revision ?? 1,
      payload_digest: payloadDigest
    };

    const history: RegistryLatestPointer[] = fs.existsSync(historyPath)
      ? (JSON.parse(fs.readFileSync(historyPath, "utf8")) as RegistryLatestPointer[])
      : [];
    const historyUpdated = !history.some((h) => h.report_id === pointer.report_id);
    if (historyUpdated) {
      history.push(pointer);
      history.sort((a, b) => (a.created_at > b.created_at ? -1 : 1));
    }

    let latestUpdated = false;
    if (!fs.existsSync(latestPath)) {
      latestUpdated = true;
    } else {
      const currentLatest = JSON.parse(fs.readFileSync(latestPath, "utf8")) as RegistryLatestPointer;
      latestUpdated =
        pointer.created_at > currentLatest.created_at ||
        (pointer.created_at === currentLatest.created_at && pointer.revision > currentLatest.revision);
    }

    const stagedWrites: Array<{ tmp: string; dest: string; content: string }> = [
      { tmp: `${fullJsonPath}.tmp-${process.pid}-${Date.now()}`, dest: fullJsonPath, content: serialized },
      {
        tmp: `${fullMdPath}.tmp-${process.pid}-${Date.now()}`,
        dest: fullMdPath,
        content: renderReportMarkdown(input.report, "vi") + "\n"
      },
      {
        tmp: `${metaPath}.tmp-${process.pid}-${Date.now()}`,
        dest: metaPath,
        content:
          JSON.stringify(
            {
              scope_id: keys.scopeId,
              repository_id: keys.ownerKey,
              repository: keys.displayRepo,
              path: keys.displayPath,
              kind: input.report.target.type
            },
            null,
            2
          ) + "\n"
      }
    ];
    if (historyUpdated) {
      stagedWrites.push({
        tmp: `${historyPath}.tmp-${process.pid}-${Date.now()}`,
        dest: historyPath,
        content: JSON.stringify(history, null, 2) + "\n"
      });
    }
    if (latestUpdated) {
      stagedWrites.push({
        tmp: `${latestPath}.tmp-${process.pid}-${Date.now()}`,
        dest: latestPath,
        content: JSON.stringify(pointer, null, 2) + "\n"
      });
    }

    fs.mkdirSync(path.dirname(fullJsonPath), { recursive: true });
    fs.mkdirSync(scopeDir, { recursive: true });
    try {
      for (const w of stagedWrites) {
        fs.writeFileSync(w.tmp, w.content, "utf8");
      }
      for (const w of stagedWrites) {
        fs.renameSync(w.tmp, w.dest);
      }
    } catch (err) {
      for (const w of stagedWrites) {
        if (fs.existsSync(w.tmp)) fs.rmSync(w.tmp, { force: true });
      }
      throw err;
    }

    return {
      ok: true,
      report_path: relJsonPath,
      payload_digest: payloadDigest,
      release_id: `rel_${sha256Hex(`${relJsonPath}:${payloadDigest}`).slice(0, 12)}`,
      latest_updated: latestUpdated
    };
  }

  buildIndex(options: {
    suppressedScopes?: Set<string>;
    suppressedReports?: Set<string>;
    suppressedRepos?: Set<string>;
    suppressionVersion?: string;
    publicQueue?: PublicQueueEntry[];
    now?: Date;
  } = {}): RegistryIndex & { release_manifest: BatchReleaseManifestV1 } {
    const categoryDirs: Array<"skills" | "repos" | "mcp" | "packages"> = [
      "skills",
      "repos",
      "mcp",
      "packages"
    ];
    const scopes: RegistryLatestPointer[] = [];

    for (const cat of categoryDirs) {
      const catRoot = path.join(this.rootDir, "registry", cat);
      if (!fs.existsSync(catRoot)) continue;
      if (fs.lstatSync(catRoot).isSymbolicLink()) {
        throw new Error(`REGISTRY_SYMLINK_REJECTED:${catRoot}`);
      }
      for (const ownerKey of fs.readdirSync(catRoot).sort()) {
        const ownerDir = path.join(catRoot, ownerKey);
        const ownerStat = fs.lstatSync(ownerDir);
        if (ownerStat.isSymbolicLink()) throw new Error(`REGISTRY_SYMLINK_REJECTED:${ownerDir}`);
        if (!ownerStat.isDirectory()) continue;
        for (const scopeId of fs.readdirSync(ownerDir).sort()) {
          const scopeDir = path.join(ownerDir, scopeId);
          const scopeStat = fs.lstatSync(scopeDir);
          if (scopeStat.isSymbolicLink()) throw new Error(`REGISTRY_SYMLINK_REJECTED:${scopeDir}`);
          if (!scopeStat.isDirectory()) continue;
          if (options.suppressedScopes?.has(scopeId)) continue;
          const latestFile = path.join(scopeDir, "latest.json");
          if (!fs.existsSync(latestFile)) continue;
          if (fs.lstatSync(latestFile).isSymbolicLink()) {
            throw new Error(`REGISTRY_SYMLINK_REJECTED:${latestFile}`);
          }
          const ptr = JSON.parse(fs.readFileSync(latestFile, "utf8")) as RegistryLatestPointer;
          if (options.suppressedReports?.has(ptr.report_id)) continue;
          if (options.suppressedRepos?.has(ptr.repository)) continue;

          // Verify actual canonical report bytes exist, are non-symlink, valid, publishable, and match pointer digest
          assertSafeSegment(ptr.repository_id, "repository_id");
          assertSafeSegment(ptr.scope_id, "scope_id");
          assertSafeSegment(ptr.report_id, "report_id");
          const versionOrSha =
            ptr.kind === "package" ? ptr.path.replace(/[^A-Za-z0-9._-]/g, "_") : ptr.commit;
          assertSafeSegment(versionOrSha, "commit_or_version");
          const expectedReportPath = path.join(
            this.rootDir,
            "registry",
            cat,
            ptr.repository_id,
            ptr.scope_id,
            "reports",
            versionOrSha,
            `${ptr.report_id}.json`
          );
          if (!fs.existsSync(expectedReportPath)) {
            throw new Error(`REGISTRY_MISSING_REPORT_FILE:${ptr.report_id}`);
          }
          if (fs.lstatSync(expectedReportPath).isSymbolicLink()) {
            throw new Error(`REGISTRY_SYMLINK_REJECTED:${expectedReportPath}`);
          }
          const report = JSON.parse(fs.readFileSync(expectedReportPath, "utf8")) as PublicReportV1;
          const schemaCheck = validatePublicReport(report);
          if (!schemaCheck.valid) {
            throw new Error(`REGISTRY_INVALID_REPORT:${ptr.report_id}:${schemaCheck.errors.join(",")}`);
          }
          const pubCheck = assertPublishableReport(report);
          if (!pubCheck.publishable) {
            throw new Error(`REGISTRY_UNPUBLISHABLE_REPORT:${ptr.report_id}:${pubCheck.reasons.join(",")}`);
          }
          if (
            report.report_id !== ptr.report_id ||
            report.target.scope_id !== ptr.scope_id ||
            getTargetCommitOrDigest(report.target) !== ptr.commit ||
            ptr.scope_id !== scopeId ||
            ptr.repository_id !== ownerKey
          ) {
            throw new Error(`REGISTRY_POINTER_TARGET_MISMATCH:${ptr.report_id}`);
          }
          const actualDigest = `sha256:${sha256Hex(canonicalSerialize(report))}`;
          if (actualDigest !== ptr.payload_digest) {
            throw new Error(`REGISTRY_REPORT_DIGEST_MISMATCH:${ptr.report_id}`);
          }
          scopes.push({ ...ptr, payload_digest: actualDigest });
        }
      }
    }

    // Recommended list: ONLY calibrated skill scopes that are complete, scored >= 75, and LOW_RISK or CAUTION
    const recommended_scopes = scopes
      .filter(
        (s) =>
          s.complete &&
          s.score !== null &&
          s.score >= 75 &&
          (s.kind === undefined || s.kind === "skill") &&
          (s.verdict === "LOW_RISK" || s.verdict === "CAUTION")
      )
      .map((s) => s.scope_id);

    const generatedAt = (options.now ?? new Date()).toISOString();
    const suppressionVersion = options.suppressionVersion ?? "sup-v1";
    const index: RegistryIndex = {
      schema_version: "1.0",
      generated_at: generatedAt,
      suppression_version: suppressionVersion,
      total_scopes: scopes.length,
      recommended_scopes,
      scopes
    };

    const reportDigests: Record<string, string> = {};
    for (const s of scopes) {
      reportDigests[s.report_id] = s.payload_digest;
    }
    const manifestPayload = {
      schema_version: "1.0" as const,
      suppression_version: suppressionVersion,
      total_scopes: scopes.length,
      report_digests: reportDigests
    };
    const payloadDigest = `sha256:${sha256Hex(canonicalSerialize(manifestPayload))}`;
    const releaseId = `rel_${sha256Hex(payloadDigest).slice(0, 12)}`;
    const releaseManifest: BatchReleaseManifestV1 = {
      schema_version: "1.0",
      release_id: releaseId,
      generated_at: generatedAt,
      suppression_version: suppressionVersion,
      total_scopes: scopes.length,
      report_digests: reportDigests,
      payload_digest: payloadDigest
    };

    const filteredQueue = (options.publicQueue ?? []).filter(
      (q) => !options.suppressedScopes?.has(q.scope_id)
    );

    const regDir = path.join(this.rootDir, "registry");
    const releasesDir = path.join(regDir, "releases");
    fs.mkdirSync(releasesDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, "index.json"), JSON.stringify(index, null, 2) + "\n", "utf8");
    fs.writeFileSync(
      path.join(regDir, "stats.json"),
      JSON.stringify(
        {
          generated_at: index.generated_at,
          cutoff_date: index.generated_at.slice(0, 10),
          total_scopes: index.total_scopes,
          complete_count: scopes.filter((s) => s.complete).length,
          incomplete_count: scopes.filter((s) => !s.complete).length,
          verdict_counts: scopes.reduce<Record<string, number>>((acc, s) => {
            acc[s.verdict] = (acc[s.verdict] ?? 0) + 1;
            return acc;
          }, {})
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(regDir, "queue.json"),
      JSON.stringify(
        {
          schema_version: "1.0",
          generated_at: generatedAt,
          suppression_version: suppressionVersion,
          items: filteredQueue
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(releasesDir, `${releaseId}.json`),
      JSON.stringify(releaseManifest, null, 2) + "\n",
      "utf8"
    );

    return { ...index, release_manifest: releaseManifest };
  }
}
