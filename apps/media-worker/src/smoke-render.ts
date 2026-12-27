import { loadSkillsPolicy } from "@soirepo/policy";
import { assemblePublicReport } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import { evaluateRights } from "@soirepo/rights";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";
import { VideoPipeline } from "@soirepo/video";
import { LumReelsRendererAdapter } from "@soirepo/renderer-lumreels";

async function main(): Promise<void> {
  const snapshot = loadLocalSkillSnapshot({
    dir: "tests/fixtures/skills/docs-only",
    repository_id: "999",
    repository: "suminhthanh/soirepo-fixture-skill",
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
    fixture: true
  });

  const rights = evaluateRights({
    origin: "https://github.com/suminhthanh/soirepo-fixture-skill",
    commit: "a".repeat(40),
    visibility: "public",
    spdx: "MIT"
  });
  rights.decisions.media_publication = "allow";

  const pipeline = new VideoPipeline({ videoEnabled: true });
  const res = await pipeline.runVideoJob({
    actor_key: "smoke_actor",
    report,
    reportRevision: 1,
    locale: "vi",
    aspectRatio: "9:16",
    renderer: new LumReelsRendererAdapter(),
    assets: { assets: [{ asset_id: "soirepo_template_v1", license: "Apache-2.0", reuse_allowed: true }] },
    templateVersion: "tpl-v1",
    voiceId: null,
    getEligibility: () => ({
      rights,
      suppressed: false,
      visibility: "public",
      currentReportRevision: 1
    })
  });

  console.log(
    JSON.stringify(
      {
        mode: "offline_fixture_smoke_render",
        ok: res.ok,
        video_key: res.job.video_key,
        state: res.job.state,
        sha256: res.job.sha256
      },
      null,
      2
    )
  );
  if (!res.ok) process.exit(1);
}

main();
