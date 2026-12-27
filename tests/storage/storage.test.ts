import { describe, expect, it } from "vitest";
import { sha256Hex, type VideoProvenanceV1 } from "@soirepo/contracts";
import { LocalEmulatedStorageDriver } from "@soirepo/storage";
import { AI_DISCLOSURE_MARKER } from "@soirepo/video";

function makeProvenance(reportId = "r_test001"): VideoProvenanceV1 {
  return {
    schema_version: "1.0",
    video_key: "vk_test123456",
    report_id: reportId,
    report_revision: 1,
    renderer: "lumreels",
    renderer_digest: "sha256:" + "1".repeat(64),
    template_version: "tpl-v1",
    voice_id: null,
    source_commit_or_digest: "a".repeat(40),
    ai_disclosure_embedded: true,
    ai_disclosure_marker: AI_DISCLOSURE_MARKER,
    asset_licenses: [{ asset_id: "tpl-v1", license: "Apache-2.0", reuse_allowed: true }],
    generated_at: "2026-12-27T00:00:00Z"
  };
}

function makeBinding(reportId = "r_test001") {
  return {
    report_id: reportId,
    video_key: "vk_test123456",
    source_commit_or_digest: "a".repeat(40),
    renderer: "lumreels" as const
  };
}

describe("Phase 05.3 & T20: StorageDriver putVerified, getURL, withdraw, allowlist, AI marker & immutable guard", () => {
  it("enforces destination allowlist, no-clobber, AI marker read-back, 1000-file cap, and withdrawal", async () => {
    const gh = new LocalEmulatedStorageDriver({
      driverKind: "github_release",
      allowedRepository: "suminhthanh/soirepo",
      allowedReleaseTags: ["v0.1.0"]
    });

    const mp4 = Buffer.from(`FTYPMP42_DATA|${AI_DISCLOSURE_MARKER}:Video có sử dụng AI · SoiRepo`, "utf8");
    const hash = sha256Hex(mp4);

    // Wrong owner/repo rejected (T20)
    const wrongOwner = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "untrusted/repo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(wrongOwner.ok).toBe(false);
    expect(wrongOwner.reason).toContain("DISALLOWED_TARGET_REPOSITORY");

    // Immutable release rejected for withdrawable media (T20)
    const immutableReject = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      immutableRelease: true,
      requiresWithdrawableMedia: true,
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(immutableReject.ok).toBe(false);
    expect(immutableReject.reason).toBe("IMMUTABLE_RELEASE_FORBIDDEN_FOR_WITHDRAWABLE_MEDIA");

    // Transcode stripping AI marker fails read-back (T20)
    const stripped = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding(),
      simulateTranscodeStripMarker: true
    });
    expect(stripped.ok).toBe(false);
    expect(stripped.reason).toBe("READBACK_SHA256_MISMATCH");

    // MP4 without AI marker at all fails read-back marker check
    const noMarkerBuf = Buffer.from("FTYPMP42_NO_DISCLOSURE", "utf8");
    const noMarkerRes = await gh.putVerified({
      key: "r_test001-nomarker-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: noMarkerBuf,
      expectedSha256: sha256Hex(noMarkerBuf),
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(noMarkerRes.ok).toBe(false);
    expect(noMarkerRes.reason).toBe("READBACK_AI_DISCLOSURE_MARKER_LOST");

    // Valid putVerified succeeds
    const okRes = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      sidecarCount: 2,
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(okRes.ok).toBe(true);
    expect(gh.getURL("r_test001-vk_test12-vi-9x16.mp4")).toContain("suminhthanh/soirepo/releases/download/v0.1.0");

    // Re-upload same digest is idempotent no-op
    const noopRes = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(noopRes.ok).toBe(true);
    expect(noopRes.noop).toBe(true);

    // Different digest -> clobber forbidden
    const altMp4 = Buffer.from(`FTYPMP42_ALT|${AI_DISCLOSURE_MARKER}`, "utf8");
    const clobberRes = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: altMp4,
      expectedSha256: sha256Hex(altMp4),
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(clobberRes.ok).toBe(false);
    expect(clobberRes.reason).toBe("CLOBBER_FORBIDDEN_DIGEST_CONFLICT");

    // Exceeding 1,000-file release cap (with sidecars) rejected
    const capRes = await gh.putVerified({
      key: "r_test002-vk_cap-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      sidecarCount: 998,
      provenance: makeProvenance("r_test002"),
      expectedBinding: makeBinding("r_test002")
    });
    expect(capRes.ok).toBe(false);
    expect(capRes.reason).toBe("GITHUB_RELEASE_1000_FILE_LIMIT_EXCEEDED");

    // Withdraw immediately blocks playback, purges CDN, and prevents re-publish
    const w = await gh.withdraw("r_test001-vk_test12-vi-9x16.mp4", "dmca_takedown");
    expect(w.ok).toBe(true);
    expect(w.state).toBe("withdrawn");
    expect(w.playback_blocked).toBe(true);
    expect(gh.getURL("r_test001-vk_test12-vi-9x16.mp4")).toBeNull();
    expect(gh.getCdnPurgeLog()).toHaveLength(1);

    const repub = await gh.putVerified({
      key: "r_test001-vk_test12-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      releaseTag: "v0.1.0",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(repub.ok).toBe(false);
    expect(repub.reason).toBe("KEY_WITHDRAWN_REPUBLISH_BLOCKED");

    // R2 / S3 / MinIO drivers work with the exact same interface
    const r2 = new LocalEmulatedStorageDriver({ driverKind: "r2", allowedRepository: "suminhthanh/soirepo" });
    const r2Put = await r2.putVerified({
      key: "r_test001-vk_r2-vi-9x16.mp4",
      targetRepository: "suminhthanh/soirepo",
      bytes: mp4,
      expectedSha256: hash,
      contentType: "video/mp4",
      provenance: makeProvenance(),
      expectedBinding: makeBinding()
    });
    expect(r2Put.ok).toBe(true);
    expect(r2.getURL("r_test001-vk_r2-vi-9x16.mp4")).toContain("storage.local/r2");
  });
});
