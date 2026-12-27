import { sha256Hex } from "@soirepo/contracts";
import { LocalEmulatedStorageDriver } from "@soirepo/storage";
import { AI_DISCLOSURE_MARKER } from "@soirepo/video";

async function main(): Promise<void> {
  const driver = new LocalEmulatedStorageDriver({
    driverKind: "github_release",
    allowedRepository: "suminhthanh/soirepo",
    allowedReleaseTags: ["v0.1.0-staging"]
  });

  const mp4 = Buffer.from(`FTYPMP42_STAGING_SMOKE|${AI_DISCLOSURE_MARKER}:Video có sử dụng AI · SoiRepo`, "utf8");
  const digest = sha256Hex(mp4);

  const putRes = await driver.putVerified({
    key: "r_smoke001-vk_123456-vi-9x16.mp4",
    targetRepository: "suminhthanh/soirepo",
    releaseTag: "v0.1.0-staging",
    bytes: mp4,
    expectedSha256: digest,
    contentType: "video/mp4",
    sidecarCount: 2,
    provenance: {
      schema_version: "1.0",
      video_key: "vk_123456",
      report_id: "r_smoke001",
      report_revision: 1,
      renderer: "lumreels",
      renderer_digest: "sha256:" + "1".repeat(64),
      template_version: "tpl-v1",
      voice_id: null,
      source_commit_or_digest: "a".repeat(40),
      ai_disclosure_embedded: true,
      ai_disclosure_marker: AI_DISCLOSURE_MARKER,
      asset_licenses: [{ asset_id: "tpl-v1", license: "Apache-2.0", reuse_allowed: true }],
      generated_at: new Date().toISOString()
    },
    expectedBinding: {
      report_id: "r_smoke001",
      video_key: "vk_123456",
      source_commit_or_digest: "a".repeat(40),
      renderer: "lumreels"
    }
  });

  console.log(JSON.stringify({ mode: "local_emulated_smoke_publication", ...putRes }, null, 2));
  if (!putRes.ok) process.exit(1);
}

main();
