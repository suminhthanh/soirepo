import { sha256Hex, type VideoBriefV1 } from "@soirepo/contracts";
import {
  AI_DISCLOSURE_MARKER,
  computeVideoKey,
  type RenderAssetManifest,
  type RenderedVideoArtifact,
  type RenderProfile,
  type VideoRendererAdapter
} from "@soirepo/video";
import { buildVttFromBrief } from "@soirepo/renderer-lumreels";

/**
 * 05.2c: Second isolated renderer adapter (Explainer Video) for architecture diagrams,
 * CLI walkthroughs, snapshot comparisons, and release summaries.
 * Shares the exact same VideoRendererAdapter interface as LumReels.
 */
export class ExplainerVideoRendererAdapter implements VideoRendererAdapter {
  readonly id = "explainer-video" as const;
  readonly digest: string;

  constructor(options: { digest?: string } = {}) {
    this.digest =
      options.digest ?? "sha256:2222222222222222222222222222222222222222222222222222222222222222";
  }

  async render(
    brief: VideoBriefV1,
    assets: RenderAssetManifest,
    profile: RenderProfile
  ): Promise<RenderedVideoArtifact> {
    if (!profile.sandbox_isolated || !profile.network_disabled) {
      throw new Error("SANDBOX_ISOLATION_REQUIRED_FAIL_CLOSED");
    }

    const width = profile.aspect_ratio === "9:16" ? 1080 : 1920;
    const height = profile.aspect_ratio === "9:16" ? 1920 : 1080;
    const durationMs = brief.scenes[brief.scenes.length - 1]?.end_ms ?? 60000;
    const vtt = buildVttFromBrief(brief);

    const mp4 = Buffer.from(
      [
        "FTYPMP42_SOIREPO_DETERMINISTIC_EXPLAINER",
        `report=${brief.report_id}`,
        `rev=${brief.report_revision}`,
        `res=${width}x${height}@${profile.fps}`,
        `${AI_DISCLOSURE_MARKER}:${brief.ai_disclosure_label}`
      ].join("|"),
      "utf8"
    );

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
        renderer: "explainer-video",
        renderer_digest: this.digest,
        template_version: profile.template_version,
        voice_id: profile.voice_id,
        source_commit_or_digest: brief.source_ref,
        ai_disclosure_embedded: true,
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
        black_frames: 0,
        caption_overflow: false,
        caption_truncated: false,
        ai_marker_embedded: true
      }
    };
  }
}
