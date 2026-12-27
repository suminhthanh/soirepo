import { sha256Hex, type VideoBriefV1 } from "@soirepo/contracts";
import {
  AI_DISCLOSURE_MARKER,
  computeVideoKey,
  type RenderAssetManifest,
  type RenderedVideoArtifact,
  type RenderProfile,
  type VideoRendererAdapter
} from "@soirepo/video";

function formatVttTimestamp(ms: number): string {
  const secs = Math.floor(ms / 1000);
  const remMs = ms % 1000;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return `00:${String(mins).padStart(2, "0")}:${String(remSecs).padStart(2, "0")}.${String(remMs).padStart(3, "0")}`;
}

export function buildVttFromBrief(brief: VideoBriefV1): string {
  const lines = ["WEBVTT", ""];
  for (const s of brief.scenes) {
    lines.push(`${formatVttTimestamp(s.start_ms)} --> ${formatVttTimestamp(s.end_ms)}`);
    lines.push(s.caption);
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * 05.2a–05.2b: Isolated offline LumReels deterministic template adapter.
 * - Consumes ONLY filtered internal VideoBriefV1 (never raw target repo or LR_REPO/--clobber).
 * - Runs with sandbox_isolated=true, network_disabled=true, no online TTS fallback or voice cloning.
 */
export class LumReelsRendererAdapter implements VideoRendererAdapter {
  readonly id = "lumreels" as const;
  readonly digest: string;

  constructor(
    private readonly options: {
      digest?: string;
      simulateFailure?: "timeout" | "missing_tts" | "strip_ai_marker" | "truncate_captions" | "black_frame";
    } = {}
  ) {
    this.digest =
      options.digest ?? "sha256:1111111111111111111111111111111111111111111111111111111111111111";
  }

  async render(
    brief: VideoBriefV1,
    assets: RenderAssetManifest,
    profile: RenderProfile
  ): Promise<RenderedVideoArtifact> {
    if (!profile.sandbox_isolated || !profile.network_disabled) {
      throw new Error("SANDBOX_ISOLATION_REQUIRED_FAIL_CLOSED");
    }
    if (this.options.simulateFailure === "timeout") {
      throw new Error("RENDER_TIMEOUT");
    }
    if (this.options.simulateFailure === "missing_tts" && profile.require_audio) {
      throw new Error("LOCAL_TTS_UNAVAILABLE_NO_ONLINE_FALLBACK");
    }

    const width = profile.aspect_ratio === "9:16" ? 1080 : 1920;
    const height = profile.aspect_ratio === "9:16" ? 1920 : 1080;
    const durationMs = brief.scenes[brief.scenes.length - 1]?.end_ms ?? 60000;
    const vtt = buildVttFromBrief(brief);

    const includeMarker = this.options.simulateFailure !== "strip_ai_marker";
    const mp4Body = [
      "FTYPMP42_SOIREPO_DETERMINISTIC_LUMREELS",
      `report=${brief.report_id}`,
      `rev=${brief.report_revision}`,
      `res=${width}x${height}@${profile.fps}`,
      `codec=${profile.codec}`,
      includeMarker ? `${AI_DISCLOSURE_MARKER}:${brief.ai_disclosure_label}` : "NO_MARKER"
    ].join("|");
    const mp4 = Buffer.from(mp4Body, "utf8");

    const videoKey = computeVideoKey({
      domain_id: profile.domain_id ?? "public",
      report_id: brief.report_id,
      revision: brief.report_revision,
      language: brief.locale,
      aspect_ratio: brief.aspect_ratio,
      renderer_digest: this.digest,
      approved_template_version: profile.template_version,
      voice_id: profile.voice_id,
      asset_rights_digest: sha256Hex(JSON.stringify(assets.assets)),
      script_version: "brief-v1"
    });

    return {
      mp4,
      captions_vtt: vtt,
      provenance: {
        schema_version: "1.0",
        video_key: videoKey,
        report_id: brief.report_id,
        report_revision: brief.report_revision,
        renderer: "lumreels",
        renderer_digest: this.digest,
        template_version: profile.template_version,
        voice_id: profile.voice_id,
        source_commit_or_digest: brief.source_ref,
        ai_disclosure_embedded: includeMarker,
        ai_disclosure_marker: AI_DISCLOSURE_MARKER,
        asset_licenses: assets.assets,
        generated_at: new Date().toISOString()
      },
      checks: {
        duration_ms: durationMs,
        width,
        height,
        fps: profile.fps,
        codec: profile.codec,
        has_audio: profile.voice_id !== null,
        size_bytes: mp4.length,
        frames_sampled: 6,
        black_frames: this.options.simulateFailure === "black_frame" ? 1 : 0,
        caption_overflow: false,
        caption_truncated: this.options.simulateFailure === "truncate_captions",
        ai_marker_embedded: includeMarker
      }
    };
  }
}
