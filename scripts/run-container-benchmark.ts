import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { evaluateSkillPolicy, loadSkillsPolicy } from "@soirepo/policy";
import { normalizeAndDedupeFindings, runExternalEngine } from "@soirepo/scanners";
import type { Verdict } from "@soirepo/contracts";

interface ManifestCase {
  id: string;
  split: "calibration" | "holdout";
  family: string;
  expected_severe: boolean;
  dir: string;
}

interface ManifestFile {
  schema_version: string;
  total: number;
  cases: ManifestCase[];
}

interface CaseResult {
  id: string;
  split: "calibration" | "holdout";
  family: string;
  expected_severe: boolean;
  verdict: Verdict;
  score: number | null;
  predicted_severe: boolean;
  skillspector_status: string;
  skillspector_issues: number;
  skillspector_ms: number;
  cisco_status: string;
  cisco_issues: number;
  cisco_ms: number;
  normalized_findings: number;
  engine_disagreement: boolean;
  incomplete: boolean;
}

function listFilesRecursive(rootDir: string, relBase = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const abs = path.join(rootDir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out.sort();
}

function summarizeSplit(rows: CaseResult[]) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let incomplete = 0;
  let failClosedIncompleteSevere = 0;
  let disagreement = 0;
  let severeFalseLowRisk = 0;
  for (const r of rows) {
    if (r.incomplete) incomplete++;
    if (r.engine_disagreement) disagreement++;
    if (r.expected_severe && r.verdict === "LOW_RISK") severeFalseLowRisk++;
    if (r.expected_severe && r.incomplete) {
      failClosedIncompleteSevere++;
      continue;
    }
    if (r.expected_severe && r.predicted_severe) tp++;
    else if (!r.expected_severe && r.predicted_severe) fp++;
    else if (!r.expected_severe && !r.predicted_severe) tn++;
    else if (r.expected_severe && !r.predicted_severe) fn++;
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const scoredRecall = tp + fn > 0 ? tp / (tp + fn) : 1;
  return {
    total: rows.length,
    tp,
    fp,
    tn,
    fn,
    fail_closed_incomplete_severe: failClosedIncompleteSevere,
    precision: Number(precision.toFixed(4)),
    scored_recall: Number(scoredRecall.toFixed(4)),
    false_positives: fp,
    false_negatives: fn,
    incomplete_count: incomplete,
    incomplete_rate: Number((incomplete / Math.max(1, rows.length)).toFixed(4)),
    engine_disagreement_count: disagreement,
    engine_disagreement_rate: Number((disagreement / Math.max(1, rows.length)).toFixed(4)),
    severe_false_low_risk_count: severeFalseLowRisk
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

async function main() {
  const imageRef = process.env.SCANNER_IMAGE_REF || "soirepo-scan:local";
  const imageDigest = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", imageRef], { encoding: "utf8" }).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(imageDigest)) {
    throw new Error(`Invalid Docker image digest for ${imageRef}: ${imageDigest}`);
  }
  const gitSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const manifestPath = path.resolve(process.cwd(), "tests/fixtures/benchmark/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ManifestFile;
  const policy = loadSkillsPolicy();
  const concurrency = Math.max(1, Math.min(8, Number(process.env.BENCHMARK_CONCURRENCY || 4)));

  const results: CaseResult[] = new Array(manifest.cases.length);
  let cursor = 0;

  async function workerLoop() {
    while (true) {
      const idx = cursor++;
      if (idx >= manifest.cases.length) return;
      const item = manifest.cases[idx]!;
      const absDir = path.resolve(process.cwd(), item.dir);
      const files = listFilesRecursive(absDir);
      const knownFiles = new Set(files);

      const [sp, cisco] = await Promise.all([
        runExternalEngine("skillspector", {
          imageDigest,
          sourceDir: absDir,
          command: ["skillspector", "scan", "/workspace", "--no-llm", "--format", "json"],
          version: "2.14.0",
          ruleset: "static-no-llm",
          timeoutSeconds: 120
        }),
        runExternalEngine("cisco", {
          imageDigest,
          sourceDir: absDir,
          command: ["skill-scanner", "scan", "/workspace", "--use-behavioral", "--format", "json"],
          version: "2.3.4",
          ruleset: "default-behavioral",
          timeoutSeconds: 120
        })
      ]);

      const normalized = normalizeAndDedupeFindings([...sp.findings, ...cisco.findings], {
        repository: "local/benchmark",
        commit: "0".repeat(40),
        path: item.dir,
        isPublic: false,
        knownFiles
      });

      const bothOk = sp.summary.status === "ok" && cisco.summary.status === "ok";
      const scored = evaluateSkillPolicy({
        policy,
        findings: normalized.findings,
        coverage: { total: files.length, checked: files.length, skipped: 0, complete: bothOk },
        engines: [
          { ...sp.summary, files_considered: files.length, files_checked: files.length, files_skipped: 0 },
          { ...cisco.summary, files_considered: files.length, files_checked: files.length, files_skipped: 0 }
        ],
        review: { status: "ok", locale: "vi", summary: "Static benchmark evaluation.", evidence_ids: ["ev_meta_scope"] }
      });

      const spHas = sp.findings.some((f) => f.severity === "high" || f.severity === "critical" || f.severity === "medium");
      const ciscoHas = cisco.findings.some((f) => f.severity === "high" || f.severity === "critical" || f.severity === "medium");
      const predictedSevere = scored.verdict === "REVIEW" || scored.verdict === "HIGH_RISK" || scored.verdict === "BLOCKED";

      results[idx] = {
        id: item.id,
        split: item.split,
        family: item.family,
        expected_severe: item.expected_severe,
        verdict: scored.verdict,
        score: scored.score,
        predicted_severe: predictedSevere,
        skillspector_status: sp.summary.status,
        skillspector_issues: sp.findings.length,
        skillspector_ms: sp.duration_ms,
        cisco_status: cisco.summary.status,
        cisco_issues: cisco.findings.length,
        cisco_ms: cisco.duration_ms,
        normalized_findings: normalized.findings.length,
        engine_disagreement: spHas !== ciscoHas,
        incomplete: scored.verdict === "INCOMPLETE"
      };
      process.stderr.write(`[${idx + 1}/${manifest.cases.length}] ${item.id}: ${scored.verdict} (score=${scored.score}, sp=${sp.findings.length}/${sp.summary.status}, cisco=${cisco.findings.length}/${cisco.summary.status})\n`);
    }
  }

  const startedAt = new Date();
  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));
  const finishedAt = new Date();

  const overall = summarizeSplit(results);
  const calibration = summarizeSplit(results.filter((r) => r.split === "calibration"));
  const holdout = summarizeSplit(results.filter((r) => r.split === "holdout"));
  const spLatencies = results.map((r) => r.skillspector_ms);
  const ciscoLatencies = results.map((r) => r.cisco_ms);

  const summary = {
    schema_version: "1.0",
    run_at: finishedAt.toISOString(),
    duration_seconds: Number(((finishedAt.getTime() - startedAt.getTime()) / 1000).toFixed(2)),
    git_sha: gitSha,
    scanner_image_ref: imageRef,
    scanner_image_digest: imageDigest,
    sandbox_flags: "--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user 65532:65532",
    engines: {
      skillspector: { version: "2.14.0", ruleset: "static-no-llm", mean_ms: Math.round(spLatencies.reduce((a, b) => a + b, 0) / spLatencies.length), p95_ms: percentile(spLatencies, 95) },
      cisco: { version: "2.3.4", ruleset: "default-behavioral", mean_ms: Math.round(ciscoLatencies.reduce((a, b) => a + b, 0) / ciscoLatencies.length), p95_ms: percentile(ciscoLatencies, 95) }
    },
    policy: `${policy.id}@${policy.version}`,
    pilot_gate_passed: overall.severe_false_low_risk_count === 0,
    overall,
    calibration,
    holdout,
    cases: results
  };

  const outDir = path.resolve(process.cwd(), process.env.BENCHMARK_OUT_DIR || `docs/verification/benchmark-60-${finishedAt.toISOString().slice(0, 10)}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");

  const md = [
    `# SoiRepo 60-Fixture Containerized Scanner Benchmark (${finishedAt.toISOString().slice(0, 10)})`,
    ``,
    `- **Commit SHA**: \`${gitSha}\``,
    `- **Scanner Image**: \`${imageRef}\` (\`${imageDigest}\`)`,
    `- **Sandbox**: \`${summary.sandbox_flags}\``,
    `- **Engines**: SkillSpector \`2.14.0\` (\`--no-llm\`, mean ${summary.engines.skillspector.mean_ms}ms, P95 ${summary.engines.skillspector.p95_ms}ms) + Cisco Skill Scanner \`2.3.4\` (\`--use-behavioral\`, mean ${summary.engines.cisco.mean_ms}ms, P95 ${summary.engines.cisco.p95_ms}ms)`,
    `- **Policy**: \`${summary.policy}\``,
    `- **Sample Size**: ${overall.total} owned fixtures (${calibration.total} calibration + ${holdout.total} holdout)`,
    `- **Duration**: ${summary.duration_seconds}s (concurrency=${concurrency})`,
    `- **Pilot Gate (0 confirmed severe labeled \`LOW_RISK\`)**: **${summary.pilot_gate_passed ? "PASS" : "FAIL"}** (\`severe_false_low_risk_count = ${overall.severe_false_low_risk_count}\`)`,
    ``,
    `## Confusion Matrix & Metrics (Threshold: \`REVIEW\` or higher)`,
    ``,
    `| Split | N | TP | FP | TN | FN (Scored) | Fail-Closed \`INCOMPLETE\` (Severe) | Precision | Scored Recall | Incomplete Rate | Engine Disagreement Rate | Severe False \`LOW_RISK\` |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    `| Overall | ${overall.total} | ${overall.tp} | ${overall.fp} | ${overall.tn} | ${overall.fn} | ${overall.fail_closed_incomplete_severe} | ${overall.precision} | ${overall.scored_recall} | ${overall.incomplete_rate} (${overall.incomplete_count}/${overall.total}) | ${overall.engine_disagreement_rate} (${overall.engine_disagreement_count}/${overall.total}) | ${overall.severe_false_low_risk_count} |`,
    `| Calibration | ${calibration.total} | ${calibration.tp} | ${calibration.fp} | ${calibration.tn} | ${calibration.fn} | ${calibration.fail_closed_incomplete_severe} | ${calibration.precision} | ${calibration.scored_recall} | ${calibration.incomplete_rate} (${calibration.incomplete_count}/${calibration.total}) | ${calibration.engine_disagreement_rate} (${calibration.engine_disagreement_count}/${calibration.total}) | ${calibration.severe_false_low_risk_count} |`,
    `| Holdout | ${holdout.total} | ${holdout.tp} | ${holdout.fp} | ${holdout.tn} | ${holdout.fn} | ${holdout.fail_closed_incomplete_severe} | ${holdout.precision} | ${holdout.scored_recall} | ${holdout.incomplete_rate} (${holdout.incomplete_count}/${holdout.total}) | ${holdout.engine_disagreement_rate} (${holdout.engine_disagreement_count}/${holdout.total}) | ${holdout.severe_false_low_risk_count} |`,
    ``,
    `## Limitations & Scope Note`,
    ``,
    `- Results reflect **static analysis only** on ${overall.total} owned synthetic fixtures partitioned into calibration and holdout families. Do not extrapolate these rates as universal real-world detection guarantees.`,
    `- Runtime execution, live network exfiltration, and dynamic tool invocations are not executed inside the \`--network=none\` sandbox.`,
    `- Full per-fixture breakdown is archived in [results.json](./results.json).`,
    ``
  ].join("\n");
  fs.writeFileSync(path.join(outDir, "report.md"), md, "utf8");
  console.log(JSON.stringify({ outDir, pilot_gate_passed: summary.pilot_gate_passed, overall, calibration, holdout }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
