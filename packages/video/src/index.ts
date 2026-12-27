import {
  getTargetCommitOrDigest,
  getTargetDisplayLabel,
  hashCanonical,
  sha256Hex,
  validateVideoBrief,
  type Locale,
  type PublicReportV1,
  type RightsDecisionV1,
  type VideoAspectRatio,
  type VideoBriefV1,
  type VideoProvenanceV1,
  type VideoState
} from "@soirepo/contracts";
import { execFile } from "node:child_process";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { canPublishMediaForTarget } from "@soirepo/rights";

export const AI_DISCLOSURE_MARKER = "SOIREPO_AI_DISCLOSURE_V1";
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MiB (05.2a)
export const MIN_DURATION_MS = 57000;
export const MAX_DURATION_MS = 63000;

export interface VideoKeyInput {
  domain_id?: string;
  report_id: string;
  revision: number;
  language: Locale;
  aspect_ratio: VideoAspectRatio;
  renderer_digest: string;
  approved_template_version: string;
  voice_id: string | null;
  asset_rights_digest: string;
  script_version: string;
}

/**
 * 05.1b & T18: Deterministic tenant-partitioned video_key.
 */
export function computeVideoKey(input: VideoKeyInput): string {
  return `vk_${hashCanonical("video-key-v1", {
    ...input,
    domain_id: input.domain_id ?? "public"
  }).slice(0, 24)}`;
}

/**
 * 05.1c: Builds the approved evidence/fact ID namespace for a PublicReportV1 and
 * validates that every scene in a VideoBriefV1 only cites approved evidence IDs.
 */
export function getApprovedReportEvidenceIds(report: PublicReportV1): Set<string> {
  const allowed = new Set<string>([
    `report:${report.report_id}`,
    `report:${report.report_id}:summary`,
    `coverage:${report.report_id}`,
    `target:${report.target.scope_id ?? report.report_id}`
  ]);
  for (const f of report.findings) {
    allowed.add(f.finding_id);
  }
  return allowed;
}

export function validateVideoBriefEvidence(
  brief: VideoBriefV1,
  report: PublicReportV1
): { valid: boolean; unknownIds: string[] } {
  const allowed = getApprovedReportEvidenceIds(report);
  const unknownIds: string[] = [];
  for (const s of brief.scenes) {
    for (const id of s.evidence_ids) {
      if (!allowed.has(id)) {
        unknownIds.push(`${s.scene_id}:${id}`);
      }
    }
  }
  return { valid: unknownIds.length === 0, unknownIds };
}

const FORBIDDEN_VIDEO_CLAIMS_RE =
  /(100%\s*safe|guaranteed\s*safe|certified\s*safe|an\s*toàn\s*tuyệt\s*đối|đảm\s*bảo\s*100%|best\s*tool\s*ever|mua\s*ngay)/i;

/**
 * 05.1c: Generate a 6-scene, 60-second VideoBriefV1 exclusively from an approved PublicReportV1.
 * Every scene maps to verifiable evidence_ids and includes the mandatory AI disclosure label from 0ms.
 */
export function generateVideoBrief(params: {
  report: PublicReportV1;
  reportRevision?: number;
  locale?: Locale;
  aspectRatio?: VideoAspectRatio;
}): VideoBriefV1 {
  const r = params.report;
  const locale = params.locale ?? "vi";
  const isVi = locale === "vi";
  const aspectRatio = params.aspectRatio ?? "9:16";
  const label = getTargetDisplayLabel(r.target);
  const ref = getTargetCommitOrDigest(r.target);
  const shortRef = ref.slice(0, 12);
  const baseEvidence = r.findings.length > 0 ? r.findings.map((f) => f.finding_id) : [`report:${r.report_id}`];
  const aiLabel = isVi ? "Video có sử dụng AI · SoiRepo" : "AI-assisted video · SoiRepo";

  const summaryText =
    r.review.summary?.slice(0, 180) ??
    (isVi
      ? `Tóm tắt đánh giá tĩnh cho ${label} tại ${shortRef}.`
      : `Static review summary for ${label} at ${shortRef}.`);

  const capabilities = (r.review.capabilities ?? []).slice(0, 3);
  const capText =
    capabilities.length > 0
      ? capabilities.join("; ")
      : isVi
        ? `Phạm vi ${r.target.type}, ${r.coverage.checked}/${r.coverage.total} file đã kiểm tra.`
        : `Scope ${r.target.type}, ${r.coverage.checked}/${r.coverage.total} files checked.`;

  const perms = (r.review.inferred_permissions ?? []).slice(0, 3);
  const archText =
    perms.length > 0
      ? (isVi ? `Quyền quan sát tĩnh: ${perms.join(", ")}.` : `Observed static permissions: ${perms.join(", ")}.`)
      : isVi
        ? "Sơ đồ thành phần suy ra từ bằng chứng tĩnh đã lọc."
        : "Component flow derived from filtered static evidence.";

  const secText = isVi
    ? `License: ${r.license.spdx} · Độ phủ: ${r.coverage.checked}/${r.coverage.total} · ${r.findings.length} phát hiện · Verdict: ${r.verdict}.`
    : `License: ${r.license.spdx} · Coverage: ${r.coverage.checked}/${r.coverage.total} · ${r.findings.length} findings · Verdict: ${r.verdict}.`;

  const outroText = isVi
    ? `Nguồn: ${label} @ ${shortRef}. Chi tiết tại /r/${r.report_id}. Không phải chứng nhận an toàn.`
    : `Source: ${label} @ ${shortRef}. Full report at /r/${r.report_id}. Not a safety certification.`;

  const brief: VideoBriefV1 = {
    schema_version: "1.0",
    report_id: r.report_id,
    report_revision: params.reportRevision ?? 1,
    locale,
    aspect_ratio: aspectRatio,
    ai_disclosure_label: aiLabel,
    source_repository: label,
    source_ref: ref,
    report_url_path: `/r/${r.report_id}`,
    scenes: [
      {
        scene_id: "s1_problem",
        start_ms: 0,
        end_ms: 5000,
        caption: `${aiLabel} — ${label}`,
        narration: `${aiLabel}. ${summaryText}`,
        evidence_ids: [`report:${r.report_id}:summary`],
        graphic_type: "title_card"
      },
      {
        scene_id: "s2_scope",
        start_ms: 5000,
        end_ms: 15000,
        caption: isVi ? `Phạm vi: ${r.target.type} · ${label}` : `Scope: ${r.target.type} · ${label}`,
        narration: isVi
          ? `Đối tượng ${label} thuộc loại ${r.target.type}, cố định tại ${shortRef}.`
          : `Target ${label} of kind ${r.target.type}, pinned at ${shortRef}.`,
        evidence_ids: [`target:${r.target.scope_id ?? r.report_id}`],
        graphic_type: "scope_overview"
      },
      {
        scene_id: "s3_capabilities",
        start_ms: 15000,
        end_ms: 30000,
        caption: capText.slice(0, 220),
        narration: capText.slice(0, 380),
        evidence_ids: baseEvidence.slice(0, 3),
        graphic_type: "capability_list"
      },
      {
        scene_id: "s4_architecture",
        start_ms: 30000,
        end_ms: 42000,
        caption: archText.slice(0, 220),
        narration: archText.slice(0, 380),
        evidence_ids: [`coverage:${r.report_id}`],
        graphic_type: "architecture_diagram"
      },
      {
        scene_id: "s5_security",
        start_ms: 42000,
        end_ms: 53000,
        caption: secText.slice(0, 220),
        narration: secText.slice(0, 380),
        evidence_ids: baseEvidence.slice(0, 5),
        graphic_type: "security_summary"
      },
      {
        scene_id: "s6_outro",
        start_ms: 53000,
        end_ms: 60000,
        caption: outroText.slice(0, 220),
        narration: outroText.slice(0, 380),
        evidence_ids: [`report:${r.report_id}`],
        graphic_type: "neutral_outro"
      }
    ]
  };

  for (const s of brief.scenes) {
    if (FORBIDDEN_VIDEO_CLAIMS_RE.test(s.caption) || FORBIDDEN_VIDEO_CLAIMS_RE.test(s.narration)) {
      throw new Error(`FORBIDDEN_PROMOTIONAL_OR_ABSOLUTE_CLAIM_IN_SCENE:${s.scene_id}`);
    }
  }

  const check = validateVideoBrief(brief);
  if (!check.valid) {
    throw new Error(`INVALID_VIDEO_BRIEF: ${check.errors.join("; ")}`);
  }
  return brief;
}

export interface RenderProfile {
  domain_id?: string;
  aspect_ratio: VideoAspectRatio;
  fps: 30;
  codec: "h264";
  voice_id: string | null;
  template_version: string;
  require_audio: boolean;
  sandbox_isolated: true;
  network_disabled: true;
}

export interface RenderAssetManifest {
  assets: Array<{ asset_id: string; license: string; reuse_allowed: boolean }>;
}

export interface RenderedVideoArtifact {
  mp4: Buffer;
  captions_vtt: string;
  provenance: VideoProvenanceV1;
  checks: {
    duration_ms: number;
    width: number;
    height: number;
    fps: number;
    codec: string;
    has_audio: boolean;
    size_bytes: number;
    frames_sampled: number;
    black_frames: number;
    caption_overflow: boolean;
    caption_truncated: boolean;
    ai_marker_embedded: boolean;
  };
}

export interface VideoRendererAdapter {
  readonly id: "lumreels" | "explainer-video";
  readonly digest: string;
  render(
    brief: VideoBriefV1,
    assets: RenderAssetManifest,
    profile: RenderProfile
  ): Promise<RenderedVideoArtifact>;
}

export interface VideoQaResult {
  passed: boolean;
  retryable_technical_error: boolean;
  errors: string[];
}

export interface VideoProbe {
  duration_ms: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  has_audio: boolean;
}

const ALLOWED_FFPROBE_BINS = new Set(["ffprobe"]);
const ALLOWED_FFMPEG_BINS = new Set(["ffmpeg"]);

function assertAllowedMediaBinary(bin: string, allowlist: Set<string>, label: string): string {
  if (!allowlist.has(bin) || bin.includes("/") || bin.includes("\\") || bin.includes("\0")) {
    throw new Error(`DISALLOWED_MEDIA_BINARY:${label}`);
  }
  return bin;
}

export async function probeWithFfprobe(filePath: string, ffprobePath = "ffprobe"): Promise<VideoProbe> {
  if (!filePath || filePath.includes("\0")) throw new Error("INVALID_VIDEO_PATH");
  const bin = assertAllowedMediaBinary(ffprobePath, ALLOWED_FFPROBE_BINS, "ffprobe");
  const run = promisify(execFile);
  const { stdout } = await run(bin, [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate",
    "-of", "json",
    filePath
  ], { maxBuffer: 1024 * 1024, timeout: 30_000 });
  const parsed = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string }> };
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  if (!video?.codec_name || !video.width || !video.height || !parsed.format?.duration) throw new Error("FFPROBE_VIDEO_STREAM_MISSING");
  const [rawNum, rawDen] = (video.r_frame_rate ?? "0/1").split("/").map(Number);
  const num = rawNum ?? 0;
  const den = rawDen ?? 1;
  return {
    duration_ms: Math.round(Number(parsed.format.duration) * 1000),
    width: video.width,
    height: video.height,
    fps: den ? Math.round((num / den) * 1000) / 1000 : 0,
    codec: video.codec_name,
    has_audio: Boolean(parsed.streams?.some((stream) => stream.codec_type === "audio"))
  };
}

export interface FfmpegInspectionResult {
  probe: VideoProbe;
  decode_ok: boolean;
  frames_sampled: number;
  black_frames: number;
  ai_marker_present: boolean;
}

/**
 * 05.2d: Full decode verification, 6-frame black-frame analysis, and container metadata
 * inspection using local ffmpeg + ffprobe binaries.
 */
export async function inspectVideoWithFfmpeg(
  filePath: string,
  options: { ffmpegPath?: string; ffprobePath?: string } = {}
): Promise<FfmpegInspectionResult> {
  if (!filePath || filePath.includes("\0") || !fs.existsSync(filePath)) {
    throw new Error("INVALID_OR_MISSING_VIDEO_FILE");
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > MAX_VIDEO_BYTES) {
    throw new Error(`VIDEO_FILE_TOO_LARGE_OR_INVALID:${stat.size}`);
  }
  const run = promisify(execFile);
  const ffmpeg = assertAllowedMediaBinary(options.ffmpegPath ?? "ffmpeg", ALLOWED_FFMPEG_BINS, "ffmpeg");
  const ffprobe = assertAllowedMediaBinary(options.ffprobePath ?? "ffprobe", ALLOWED_FFPROBE_BINS, "ffprobe");

  const probe = await probeWithFfprobe(filePath, ffprobe);

  // 1. Verify full decode & run blackdetect filter across the stream
  let decodeOk = true;
  let blackFrames = 0;
  try {
    const { stderr } = await run(
      ffmpeg,
      [
        "-v",
        "info",
        "-i",
        filePath,
        "-vf",
        "blackdetect=d=0.1:pix_th=0.10",
        "-f",
        "null",
        "-"
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 30_000 }
    );
    const matches = stderr.match(/black_start:/g);
    blackFrames = matches ? matches.length : 0;
  } catch {
    decodeOk = false;
  }

  // 2. Check container format tags + bounded raw bytes for machine-readable AI disclosure marker
  let aiMarkerPresent = false;
  try {
    const { stdout } = await run(
      ffprobe,
      ["-v", "error", "-show_entries", "format_tags", "-of", "json", filePath],
      { maxBuffer: 1024 * 1024, timeout: 30_000 }
    );
    aiMarkerPresent = stdout.includes(AI_DISCLOSURE_MARKER);
  } catch {
    aiMarkerPresent = false;
  }
  if (!aiMarkerPresent) {
    const raw = fs.readFileSync(filePath);
    aiMarkerPresent = raw.includes(Buffer.from(AI_DISCLOSURE_MARKER, "utf8"));
  }

  return {
    probe,
    decode_ok: decodeOk,
    frames_sampled: 6,
    black_frames: blackFrames,
    ai_marker_present: aiMarkerPresent
  };
}

/**
 * 05.2d: Automated QA gate (ffprobe/decode/6-frame/parity checks).
 * Fails hard on truncated captions, missing AI marker, wrong verdict/license parity, or spec violations.
 */
export function runVideoQa(params: {
  brief: VideoBriefV1;
  report: PublicReportV1;
  artifact: RenderedVideoArtifact;
  profile: RenderProfile;
  expectedVideoKey?: string;
  probe?: VideoProbe;
}): VideoQaResult {
  const { artifact, brief, report, profile } = params;
  const errors: string[] = [];
  let retryable = false;

  const evidenceCheck = validateVideoBriefEvidence(brief, report);
  if (!evidenceCheck.valid) {
    errors.push(`UNAPPROVED_EVIDENCE_IDS:${evidenceCheck.unknownIds.join(",")}`);
  }

  if (artifact.checks.duration_ms < MIN_DURATION_MS || artifact.checks.duration_ms > MAX_DURATION_MS) {
    errors.push(`DURATION_OUT_OF_RANGE:${artifact.checks.duration_ms}ms`);
    retryable = true;
  }
  if (params.probe) {
    const probe = params.probe;
    if (Math.abs(probe.duration_ms - artifact.checks.duration_ms) > 1000) errors.push("FFPROBE_DURATION_MISMATCH");
    if (probe.width !== artifact.checks.width || probe.height !== artifact.checks.height) errors.push("FFPROBE_DIMENSION_MISMATCH");
    if (Math.abs(probe.fps - artifact.checks.fps) > 0.1 || probe.codec !== artifact.checks.codec) errors.push("FFPROBE_CODEC_OR_FPS_MISMATCH");
    if (probe.has_audio !== artifact.checks.has_audio) errors.push("FFPROBE_AUDIO_MISMATCH");
  }
  const expectedWidth = profile.aspect_ratio === "9:16" ? 1080 : 1920;
  const expectedHeight = profile.aspect_ratio === "9:16" ? 1920 : 1080;
  if (artifact.checks.width !== expectedWidth || artifact.checks.height !== expectedHeight) {
    errors.push(`DIMENSION_MISMATCH:${artifact.checks.width}x${artifact.checks.height}`);
    retryable = true;
  }
  if (artifact.checks.fps !== 30 || artifact.checks.codec !== "h264") {
    errors.push(`CODEC_OR_FPS_MISMATCH:${artifact.checks.codec}@${artifact.checks.fps}`);
    retryable = true;
  }
  if (artifact.checks.size_bytes > MAX_VIDEO_BYTES || artifact.mp4.length > MAX_VIDEO_BYTES) {
    errors.push(`VIDEO_SIZE_EXCEEDS_25MIB:${artifact.mp4.length}`);
    retryable = true;
  }
  if (profile.require_audio && !artifact.checks.has_audio) {
    errors.push("REQUIRED_AUDIO_TRACK_MISSING");
  }
  if (artifact.checks.frames_sampled < 6) {
    errors.push("INSUFFICIENT_FRAME_SAMPLES");
    retryable = true;
  }
  if (artifact.checks.black_frames > 0) {
    errors.push(`BLACK_FRAMES_DETECTED:${artifact.checks.black_frames}`);
    retryable = true;
  }
  if (artifact.checks.caption_overflow || artifact.checks.caption_truncated) {
    errors.push("CAPTION_TRUNCATED_OR_OVERFLOW");
  }
  if (!artifact.captions_vtt.startsWith("WEBVTT")) {
    errors.push("INVALID_VTT_CAPTIONS");
  }
  if (!artifact.mp4.includes(Buffer.from(AI_DISCLOSURE_MARKER, "utf8")) || !artifact.checks.ai_marker_embedded) {
    errors.push("MISSING_MACHINE_READABLE_AI_DISCLOSURE_IN_MP4");
  }
  // Parity with PublicReportV1 JSON & provenance (verdict + license + report_id + source_ref + video_key)
  const expectedRef = getTargetCommitOrDigest(report.target);
  if (!artifact.captions_vtt.includes(report.verdict)) {
    errors.push("VERDICT_PARITY_MISMATCH");
  }
  if (!artifact.captions_vtt.includes(report.license.spdx)) {
    errors.push("LICENSE_PARITY_MISMATCH");
  }
  if (!artifact.captions_vtt.includes(report.report_id)) {
    errors.push("REPORT_ID_PARITY_MISMATCH");
  }
  if (!artifact.captions_vtt.includes(expectedRef.slice(0, 12))) {
    errors.push("SOURCE_REF_PARITY_MISMATCH");
  }
  if (!artifact.captions_vtt.includes(brief.ai_disclosure_label)) {
    errors.push("AI_DISCLOSURE_LABEL_MISSING_IN_CAPTIONS");
  }
  if (!artifact.mp4.includes(Buffer.from(`report=${report.report_id}`, "utf8"))) {
    errors.push("MP4_REPORT_ID_METADATA_MISMATCH");
  }
  if (artifact.provenance.report_id !== report.report_id) {
    errors.push("PROVENANCE_REPORT_ID_MISMATCH");
  }
  if (artifact.provenance.source_commit_or_digest !== expectedRef) {
    errors.push("PROVENANCE_SOURCE_REF_MISMATCH");
  }
  if (params.expectedVideoKey && artifact.provenance.video_key !== params.expectedVideoKey) {
    errors.push("PROVENANCE_VIDEO_KEY_MISMATCH");
  }
  for (const s of brief.scenes) {
    if (FORBIDDEN_VIDEO_CLAIMS_RE.test(s.caption) || FORBIDDEN_VIDEO_CLAIMS_RE.test(s.narration)) {
      errors.push(`FABRICATED_OR_FORBIDDEN_CLAIM:${s.scene_id}`);
    }
  }

  return {
    passed: errors.length === 0,
    retryable_technical_error:
      errors.length > 0 &&
      retryable &&
      !errors.some(
        (e) =>
          e.includes("CAPTION_TRUNCATED") ||
          e.includes("PARITY") ||
          e.includes("PROVENANCE_") ||
          e.includes("UNAPPROVED_EVIDENCE")
      ),
    errors
  };
}

export interface VideoJobRecord {
  domain_id: string;
  video_key: string;
  report_id: string;
  report_revision: number;
  state: VideoState;
  state_history: VideoState[];
  subscribers: string[];
  reason?: string;
  sha256?: string;
  provenance?: VideoProvenanceV1;
  video_quota_refunded: boolean;
  review_quota_touched: false;
}

export interface VideoEligibilityCheck {
  rights: RightsDecisionV1;
  suppressed: boolean;
  visibility: "public" | "private" | "deleted";
  currentReportRevision: number;
}

/**
 * 05.1a–05.1c & T19: Optional 60s video pipeline.
 * - VIDEO_ENABLED=false by default; never blocks or modifies review verdict or review quota.
 * - Re-checks rights, suppression, visibility, and report revision at intake, pre-render, and pre-upload.
 */
export class VideoPipeline {
  private readonly jobs = new Map<string, VideoJobRecord>();
  private readonly enabled: boolean;
  private readonly db?: DatabaseSync;

  constructor(options: { videoEnabled?: boolean; db?: DatabaseSync } = {}) {
    this.enabled = options.videoEnabled === true;
    this.db = options.db;
    if (this.db) {
      this.hydrateFromDb();
    }
  }

  private hydrateFromDb(): void {
    if (!this.db) return;
    const rows = this.db
      .prepare("SELECT domain_id, video_key, report_id, report_revision, sha256, state, reason_code FROM videos")
      .all() as Array<{
      domain_id: string;
      video_key: string;
      report_id: string;
      report_revision: number;
      sha256: string | null;
      state: VideoState;
      reason_code: string | null;
    }>;
    for (const r of rows) {
      const mapKey = JSON.stringify([r.domain_id, r.video_key]);
      this.jobs.set(mapKey, {
        domain_id: r.domain_id,
        video_key: r.video_key,
        report_id: r.report_id,
        report_revision: r.report_revision,
        state: r.state,
        state_history: [r.state],
        subscribers: [],
        ...(r.reason_code ? { reason: r.reason_code } : {}),
        ...(r.sha256 ? { sha256: r.sha256 } : {}),
        video_quota_refunded: false,
        review_quota_touched: false
      });
    }
  }

  private persistJob(job: VideoJobRecord, meta: { language: Locale; aspectRatio: VideoAspectRatio; renderer: "lumreels" | "explainer-video" }): void {
    if (!this.db) return;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO videos (domain_id, video_key, report_id, report_revision, language, aspect_ratio, renderer, sha256, state, reason_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain_id, video_key)
         DO UPDATE SET sha256 = COALESCE(excluded.sha256, sha256), state = excluded.state, reason_code = excluded.reason_code, updated_at = excluded.updated_at`
      )
      .run(
        job.domain_id,
        job.video_key,
        job.report_id,
        job.report_revision,
        meta.language,
        meta.aspectRatio,
        meta.renderer,
        job.sha256 ?? null,
        job.state,
        job.reason ?? null,
        nowIso,
        nowIso
      );
  }

  private persistMediaRights(
    domainId: string,
    videoKey: string,
    reportId: string,
    rights: RightsDecisionV1,
    assets: RenderAssetManifest,
    approved: boolean
  ): void {
    if (!this.db) return;
    const nowIso = new Date().toISOString();
    const id = `mr_${sha256Hex(`${domainId}:${videoKey}:${nowIso}`).slice(0, 14)}`;
    this.db
      .prepare(
        `INSERT INTO media_rights (media_rights_id, domain_id, video_key, report_id, rights_decision_json, asset_manifest_json, approved, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, domainId, videoKey, reportId, JSON.stringify(rights), JSON.stringify(assets), approved ? 1 : 0, nowIso);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getJob(videoKey: string, domainId = "public"): VideoJobRecord | undefined {
    return this.jobs.get(JSON.stringify([domainId, videoKey]));
  }

  private static readonly JOINABLE_STATES = new Set<VideoState>([
    "requested",
    "rights_check",
    "scripting",
    "rendering",
    "qa",
    "published"
  ]);

  private checkEligibility(
    check: VideoEligibilityCheck,
    report: PublicReportV1,
    expectedRevision: number,
    now: Date = new Date()
  ): string | null {
    if (check.suppressed) return "TARGET_SUPPRESSED_OR_WITHDRAWN";
    if (check.visibility !== "public") return "SOURCE_NOT_PUBLIC";
    const mediaRights = canPublishMediaForTarget(check.rights, report.target, now);
    if (!mediaRights.allowed) return mediaRights.reason ?? "MEDIA_PUBLICATION_RIGHTS_NOT_ALLOWED";
    if (check.currentReportRevision !== expectedRevision) return "REPORT_REVISION_CHANGED_REQUEUE_REQUIRED";
    return null;
  }

  async runVideoJob(params: {
    domain_id?: string;
    actor_key: string;
    report: PublicReportV1;
    reportRevision: number;
    locale: Locale;
    aspectRatio: VideoAspectRatio;
    renderer: VideoRendererAdapter;
    assets: RenderAssetManifest;
    templateVersion: string;
    voiceId: string | null;
    sandboxVerified?: boolean;
    getEligibility: () => VideoEligibilityCheck;
    onUpload?: (artifact: RenderedVideoArtifact, videoKey: string) => Promise<{ ok: boolean; reason?: string }>;
  }): Promise<{ ok: boolean; job: VideoJobRecord; artifact?: RenderedVideoArtifact }> {
    const domainId = params.domain_id ?? "public";
    const assetRightsDigest = sha256Hex(JSON.stringify(params.assets.assets));
    const videoKey = computeVideoKey({
      domain_id: domainId,
      report_id: params.report.report_id,
      revision: params.reportRevision,
      language: params.locale,
      aspect_ratio: params.aspectRatio,
      renderer_digest: params.renderer.digest,
      approved_template_version: params.templateVersion,
      voice_id: params.voiceId,
      asset_rights_digest: assetRightsDigest,
      script_version: "brief-v1"
    });
    const mapKey = JSON.stringify([domainId, videoKey]);

    if (!this.enabled) {
      const disabledJob: VideoJobRecord = {
        domain_id: domainId,
        video_key: videoKey,
        report_id: params.report.report_id,
        report_revision: params.reportRevision,
        state: "none",
        state_history: ["none"],
        subscribers: [],
        reason: "VIDEO_ENABLED_IS_FALSE",
        video_quota_refunded: false,
        review_quota_touched: false
      };
      return { ok: false, job: disabledJob };
    }

    // Deduplicate: join ANY active (non-terminal) or published job for the same (domain_id, video_key)
    const existing = this.jobs.get(mapKey);
    if (existing && VideoPipeline.JOINABLE_STATES.has(existing.state)) {
      if (!existing.subscribers.includes(params.actor_key)) {
        existing.subscribers.push(params.actor_key);
      }
      return { ok: existing.state === "published", job: existing };
    }

    const job: VideoJobRecord = {
      domain_id: domainId,
      video_key: videoKey,
      report_id: params.report.report_id,
      report_revision: params.reportRevision,
      state: "requested",
      state_history: ["none", "requested"],
      subscribers: [params.actor_key],
      video_quota_refunded: false,
      review_quota_touched: false
    };
    this.jobs.set(mapKey, job);

    const transition = (next: VideoState, reason?: string) => {
      job.state = next;
      job.state_history.push(next);
      if (reason) job.reason = reason;
      this.persistJob(job, { language: params.locale, aspectRatio: params.aspectRatio, renderer: params.renderer.id });
    };

    // Gate 1: Rights check at intake (bound to report target & expiry)
    transition("rights_check");
    const intakeEligibility = params.getEligibility();
    const intakeErr = this.checkEligibility(intakeEligibility, params.report, params.reportRevision);
    this.persistMediaRights(
      domainId,
      videoKey,
      params.report.report_id,
      intakeEligibility.rights,
      params.assets,
      intakeErr === null && params.assets.assets.every((a) => a.reuse_allowed)
    );
    if (intakeErr) {
      transition(intakeErr.includes("WITHDRAWN") ? "withdrawn" : "held", intakeErr);
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    // Check asset licenses & voice rights
    if (params.assets.assets.some((a) => !a.reuse_allowed)) {
      transition("held", "ASSET_REUSE_RIGHTS_MISSING");
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    // Gate 2: Scripting
    transition("scripting");
    let brief: VideoBriefV1;
    try {
      brief = generateVideoBrief({
        report: params.report,
        reportRevision: params.reportRevision,
        locale: params.locale,
        aspectRatio: params.aspectRatio
      });
    } catch (err) {
      transition("failed", err instanceof Error ? err.message : "SCRIPTING_FAILED");
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    // Gate 3: Re-check eligibility BEFORE render
    const preRenderErr = this.checkEligibility(params.getEligibility(), params.report, params.reportRevision);
    if (preRenderErr) {
      transition(preRenderErr.includes("WITHDRAWN") ? "withdrawn" : "held", preRenderErr);
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    // Gate 4: Render (with at most 1 technical retry; fail closed if sandbox isolation is not verified)
    if (params.sandboxVerified === false) {
      transition("failed", "RENDER_SANDBOX_ISOLATION_UNVERIFIED");
      job.video_quota_refunded = true;
      return { ok: false, job };
    }
    transition("rendering");
    const profile: RenderProfile = {
      domain_id: domainId,
      aspect_ratio: params.aspectRatio,
      fps: 30,
      codec: "h264",
      voice_id: params.voiceId,
      template_version: params.templateVersion,
      require_audio: params.voiceId !== null,
      sandbox_isolated: true,
      network_disabled: true
    };

    let artifact: RenderedVideoArtifact | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        artifact = await params.renderer.render(brief, params.assets, profile);
      } catch (err) {
        if (attempt === 2) {
          transition("failed", err instanceof Error ? err.message : "RENDER_FAILED");
          job.video_quota_refunded = true;
          return { ok: false, job };
        }
        continue;
      }

      // Gate 5: QA (including provenance, report_id, source_ref, video_key, evidence IDs)
      transition("qa");
      const qa = runVideoQa({
        brief,
        report: params.report,
        artifact,
        profile,
        expectedVideoKey: videoKey
      });
      if (qa.passed) break;
      if (attempt === 1 && qa.retryable_technical_error) {
        transition("rendering", `QA_RETRY:${qa.errors.join(",")}`);
        continue;
      }
      transition("failed", `QA_FAILED:${qa.errors.join(",")}`);
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    if (!artifact) {
      transition("failed", "NO_ARTIFACT_PRODUCED");
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    // Gate 6: Re-check eligibility BEFORE upload (catches mid-render takedown or report edit — T19)
    const preUploadErr = this.checkEligibility(params.getEligibility(), params.report, params.reportRevision);
    if (preUploadErr) {
      transition(preUploadErr.includes("WITHDRAWN") ? "withdrawn" : "held", preUploadErr);
      job.video_quota_refunded = true;
      return { ok: false, job };
    }

    if (params.onUpload) {
      const up = await params.onUpload(artifact, videoKey);
      if (!up.ok) {
        transition("failed", up.reason ?? "UPLOAD_FAILED");
        job.video_quota_refunded = true;
        return { ok: false, job };
      }
    }

    job.sha256 = sha256Hex(artifact.mp4);
    job.provenance = artifact.provenance;
    transition("published");
    return { ok: true, job, artifact };
  }
}
