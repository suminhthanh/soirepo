import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalD1Ledger } from "@soirepo/intake";
import { evaluateVideoStaleness, MediaWorkerPool, VideoDeliveryRetryQueue } from "@soirepo/media-worker";
import { loadSkillsPolicy } from "@soirepo/policy";
import { ExplainerVideoRendererAdapter } from "@soirepo/renderer-explainer";
import { LumReelsRendererAdapter } from "@soirepo/renderer-lumreels";
import { assemblePublicReport } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import { evaluateRights } from "@soirepo/rights";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";
import {
  AI_DISCLOSURE_MARKER,
  computeVideoKey,
  generateVideoBrief,
  inspectVideoWithFfmpeg,
  VideoPipeline
} from "@soirepo/video";

async function makeFixtureReport() {
  const snapshot = loadLocalSkillSnapshot({
    dir: "tests/fixtures/skills/docs-only",
    repository_id: "901",
    repository: "acme/video-skill",
    commit: "a".repeat(40),
    license_spdx: "MIT"
  });
  const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
  const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });
  const review = await reviewEvidence(bundle, { provider: "fixture", locale: "vi" });
  const report = assemblePublicReport({
    snapshot,
    policy: loadSkillsPolicy(),
    engines: scanRes.engines,
    findings: scanRes.findings,
    review,
    evidence_hash: bundle.evidence_hash,
    fixture: false
  });
  const rights = evaluateRights({
    origin: "https://github.com/acme/video-skill",
    commit: "a".repeat(40),
    visibility: "public",
    spdx: "MIT"
  });
  rights.decisions.media_publication = "allow";
  return { report, rights };
}

describe("Phase 05.1–05.2 & T19: Optional 60s video pipeline, VideoBriefV1, isolated renderers, QA & pool", () => {
  it("defaults VIDEO_ENABLED=false, generates valid 6-scene VideoBriefV1, and deduplicates video_key", async () => {
    const { report, rights } = await makeFixtureReport();

    // Default disabled
    const disabledPipeline = new VideoPipeline();
    expect(disabledPipeline.isEnabled()).toBe(false);
    const disabledRes = await disabledPipeline.runVideoJob({
      actor_key: "u1",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: new LumReelsRendererAdapter(),
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(disabledRes.ok).toBe(false);
    expect(disabledRes.job.reason).toBe("VIDEO_ENABLED_IS_FALSE");
    expect(disabledRes.job.review_quota_touched).toBe(false);

    // Valid 6-scene brief with AI disclosure from 0ms
    const brief = generateVideoBrief({ report, reportRevision: 1, locale: "vi", aspectRatio: "9:16" });
    expect(brief.scenes).toHaveLength(6);
    expect(brief.scenes[0]!.start_ms).toBe(0);
    expect(brief.scenes[5]!.end_ms).toBe(60000);
    expect(brief.scenes[0]!.caption).toContain("Video có sử dụng AI · SoiRepo");

    // Enabled pipeline with LumReels + deduplicated second subscriber + Explainer Video second adapter
    const pipeline = new VideoPipeline({ videoEnabled: true });
    const lumreels = new LumReelsRendererAdapter();
    const res1 = await pipeline.runVideoJob({
      actor_key: "u1",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: lumreels,
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(res1.ok).toBe(true);
    expect(res1.job.state).toBe("published");
    expect(res1.artifact?.provenance.ai_disclosure_embedded).toBe(true);

    // Duplicate request joins as free subscriber
    const res2 = await pipeline.runVideoJob({
      actor_key: "u2",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: lumreels,
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(res2.ok).toBe(true);
    expect(res2.job.subscribers).toEqual(["u1", "u2"]);

    // Second renderer adapter (Explainer Video) works with identical contract
    const explainer = new ExplainerVideoRendererAdapter();
    const resExp = await pipeline.runVideoJob({
      actor_key: "u3",
      report,
      reportRevision: 1,
      locale: "en",
      aspectRatio: "16:9",
      renderer: explainer,
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(resExp.ok).toBe(true);
    expect(resExp.artifact?.checks.width).toBe(1920);
    expect(resExp.artifact?.checks.height).toBe(1080);

    // Deterministic video_key
    expect(
      computeVideoKey({
        report_id: report.report_id,
        revision: 1,
        language: "vi",
        aspect_ratio: "9:16",
        renderer_digest: lumreels.digest,
        approved_template_version: "tpl-v1",
        voice_id: null,
        asset_rights_digest: "abc",
        script_version: "brief-v1"
      })
    ).toBe(
      computeVideoKey({
        report_id: report.report_id,
        revision: 1,
        language: "vi",
        aspect_ratio: "9:16",
        renderer_digest: lumreels.digest,
        approved_template_version: "tpl-v1",
        voice_id: null,
        asset_rights_digest: "abc",
        script_version: "brief-v1"
      })
    );
  });

  it("handles timeout, missing TTS, truncated captions, mid-render takedown/revision change, and review-SLO pool pause (T19)", async () => {
    const { report, rights } = await makeFixtureReport();
    const pipeline = new VideoPipeline({ videoEnabled: true });

    // Timeout -> failed, video quota refunded, review untouched
    const timeoutRes = await pipeline.runVideoJob({
      actor_key: "u1",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: new LumReelsRendererAdapter({ simulateFailure: "timeout" }),
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.job.state).toBe("failed");
    expect(timeoutRes.job.video_quota_refunded).toBe(true);
    expect(timeoutRes.job.review_quota_touched).toBe(false);

    // Missing local TTS -> fails without online TTS fallback
    const ttsRes = await pipeline.runVideoJob({
      actor_key: "u1",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: new LumReelsRendererAdapter({ simulateFailure: "missing_tts" }),
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: "local-vi-1",
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(ttsRes.ok).toBe(false);
    expect(ttsRes.job.reason).toBe("LOCAL_TTS_UNAVAILABLE_NO_ONLINE_FALLBACK");

    // Truncated captions -> QA fails hard
    const truncRes = await pipeline.runVideoJob({
      actor_key: "u1",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: new LumReelsRendererAdapter({ simulateFailure: "truncate_captions" }),
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v1",
      voiceId: null,
      getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
    });
    expect(truncRes.ok).toBe(false);
    expect(truncRes.job.reason).toContain("CAPTION_TRUNCATED_OR_OVERFLOW");

    // Mid-render takedown -> aborted before upload, marked withdrawn
    let checks = 0;
    const takedownRes = await pipeline.runVideoJob({
      actor_key: "u1",
      report,
      reportRevision: 1,
      locale: "vi",
      aspectRatio: "9:16",
      renderer: new LumReelsRendererAdapter(),
      assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
      templateVersion: "tpl-v2",
      voiceId: null,
      getEligibility: () => {
        checks++;
        return {
          rights,
          suppressed: checks >= 3, // suppressed before upload!
          visibility: "public",
          currentReportRevision: 1
        };
      }
    });
    expect(takedownRes.ok).toBe(false);
    expect(takedownRes.job.state).toBe("withdrawn");
    expect(takedownRes.job.video_quota_refunded).toBe(true);

    // MediaWorkerPool max parallel 2 + pause on >10% review P95 degradation
    const pool = new MediaWorkerPool({ maxParallel: 2, baselineReviewP95Ms: 50_000 });
    expect(pool.acquireRenderSlot().acquired).toBe(true);
    expect(pool.acquireRenderSlot().acquired).toBe(true);
    expect(pool.acquireRenderSlot().reason).toBe("VIDEO_MAX_PARALLEL_REACHED");
    pool.releaseRenderSlot();
    pool.updateReviewP95(60_000); // +20% degradation -> pause video intake
    expect(pool.isPausedForReviewSlo()).toBe(true);
    expect(pool.acquireRenderSlot().reason).toBe("VIDEO_PAUSED_REVIEW_P95_DEGRADED");
  });

  it("05.1a, 05.2d, 05.3e: persists D1 video/rights rows, inspects real synthetic H.264 MP4 via ffmpeg/ffprobe, and retries video link delivery independently", async () => {
    const ledger = new LocalD1Ledger(":memory:");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soirepo-ffmpeg-qa-"));
    try {
      const { report, rights } = await makeFixtureReport();
      const pipeline = new VideoPipeline({ videoEnabled: true, db: ledger.db });
      const res = await pipeline.runVideoJob({
        actor_key: "u_d1",
        report,
        reportRevision: 1,
        locale: "vi",
        aspectRatio: "9:16",
        renderer: new LumReelsRendererAdapter(),
        assets: { assets: [{ asset_id: "tpl", license: "Apache-2.0", reuse_allowed: true }] },
        templateVersion: "tpl-v1",
        voiceId: null,
        getEligibility: () => ({ rights, suppressed: false, visibility: "public", currentReportRevision: 1 })
      });
      expect(res.ok).toBe(true);

      const videoRow = ledger.db
        .prepare("SELECT state FROM videos WHERE video_key = ?")
        .get(res.job.video_key) as { state: string } | undefined;
      expect(videoRow?.state).toBe("published");
      const mrCount = (ledger.db.prepare("SELECT COUNT(*) AS c FROM media_rights").get() as { c: number }).c;
      expect(mrCount).toBeGreaterThanOrEqual(1);

      // Synthesize a valid H.264 MP4 (SMPTE bars, 30fps, embedded AI disclosure metadata) via local ffmpeg
      const goodMp4 = path.join(tmpDir, "good.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=320x180:rate=30:duration=2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-metadata",
          `comment=${AI_DISCLOSURE_MARKER}`,
          goodMp4
        ],
        { stdio: "pipe" }
      );
      const goodQa = await inspectVideoWithFfmpeg(goodMp4);
      expect(goodQa.decode_ok).toBe(true);
      expect(goodQa.probe.codec).toBe("h264");
      expect(goodQa.probe.fps).toBe(30);
      expect(goodQa.frames_sampled).toBe(6);
      expect(goodQa.black_frames).toBe(0);
      expect(goodQa.ai_marker_present).toBe(true);

      // Synthesize an all-black MP4 -> blackdetect catches black frame!
      const blackMp4 = path.join(tmpDir, "black.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=320x180:r=30:d=2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          blackMp4
        ],
        { stdio: "pipe" }
      );
      const blackQa = await inspectVideoWithFfmpeg(blackMp4);
      expect(blackQa.black_frames).toBeGreaterThan(0);
      expect(blackQa.ai_marker_present).toBe(false);

      // Independent video delivery retry queue & staleness label (05.3e)
      const deliveryQueue = new VideoDeliveryRetryQueue(ledger.db);
      const t0 = new Date("2026-12-27T10:00:00Z");
      deliveryQueue.enqueue({
        domain_id: "public",
        video_key: res.job.video_key,
        actor_key: "u_d1",
        chat_ref: "enc_chat_1",
        video_url: "https://soirepo.dev/shorts/demo.mp4",
        now: t0
      });
      const attempt1 = await deliveryQueue.processDue(async () => ({ ok: false, error: "TELEGRAM_502" }), { now: t0 });
      expect(attempt1.retried).toBe(1);
      const attempt2 = await deliveryQueue.processDue(async () => ({ ok: true }), {
        now: new Date(t0.getTime() + 120_000)
      });
      expect(attempt2.sent).toBe(1);

      const staleView = evaluateVideoStaleness(1, 2);
      expect(staleView.stale).toBe(true);
      expect(staleView.allow_regenerate).toBe(true);
    } finally {
      ledger.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
