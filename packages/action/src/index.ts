import fs from "node:fs";
import path from "node:path";
import type { PublicReportV1, Verdict } from "@soirepo/contracts";
import { loadSkillsPolicy } from "@soirepo/policy";
import { assemblePublicReport } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot, SourceError } from "@soirepo/source";

export interface ActionInputs {
  workspaceRoot: string;
  targetPath: string;
  policy?: string;
  minimumScore?: number | null;
  failOn?: Verdict;
  outputReportPath?: string;
  outputSarifPath?: string;
  offlineFixture?: boolean;
  simulateTimeoutEngine?: "skillspector" | "cisco";
}

export interface ActionRunResult {
  exitCode: 0 | 1 | 2 | 3; // 0=pass, 1=policy fail, 2=infra/input error, 3=incomplete
  reason: string;
  report?: PublicReportV1;
  sarif?: Record<string, unknown>;
  outputs: {
    verdict: string;
    score: string;
    report_path: string;
    sarif_path: string;
  };
  network_upload_performed: false;
}

const VERDICT_RANK: Record<Verdict, number> = {
  LOW_RISK: 0,
  CAUTION: 1,
  REVIEW: 2,
  HIGH_RISK: 3,
  BLOCKED: 4,
  INCOMPLETE: 99
};

function assertInsideWorkspace(workspaceRoot: string, relOrAbs: string, allowNonExistentLeaf = false): string {
  const realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  const lexicalResolved = path.resolve(realRoot, relOrAbs);
  if (lexicalResolved !== realRoot && !lexicalResolved.startsWith(realRoot + path.sep)) {
    throw new SourceError("WORKSPACE_ESCAPE_REJECTED", "Action path must remain within workspace root");
  }

  // Walk existing path components from root to target and reject any symlink escape
  const rel = path.relative(realRoot, lexicalResolved);
  const parts = rel ? rel.split(path.sep) : [];
  let cursor = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]!);
    if (fs.existsSync(cursor)) {
      const lstat = fs.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        throw new SourceError("SYMLINK_ESCAPE_REJECTED", "Symlinks in action target/output paths are rejected");
      }
      const realCursor = fs.realpathSync(cursor);
      if (realCursor !== realRoot && !realCursor.startsWith(realRoot + path.sep)) {
        throw new SourceError("WORKSPACE_ESCAPE_REJECTED", "Resolved path escapes workspace root");
      }
    } else if (!allowNonExistentLeaf) {
      throw new SourceError("TARGET_PATH_NOT_FOUND", `Path does not exist: ${relOrAbs}`);
    }
  }
  return lexicalResolved;
}

export function buildFilteredSarif(report: PublicReportV1): Record<string, unknown> {
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [
      {
        tool: {
          driver: {
            name: "SoiRepo",
            version: report.policy_version ?? "1.0.0",
            informationUri: "https://github.com/suminhthanh/soirepo"
          }
        },
        results: report.findings.map((f) => ({
          ruleId: f.rule_id,
          level:
            f.severity === "critical" || f.severity === "high"
              ? "error"
              : f.severity === "medium"
                ? "warning"
                : "note",
          message: { text: f.evidence_summary },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                ...(f.lines
                  ? { region: { startLine: f.lines.start, endLine: f.lines.end } }
                  : {})
              }
            }
          ]
        }))
      }
    ]
  };
}

/**
 * 04.3a: Developer / Maintainer GitHub Action runner.
 * - Offline by default: never uploads source code to external APIs.
 * - Safe for read-only fork PRs (no secrets required).
 * - Distinct exit codes: 0 pass, 1 policy fail, 3 incomplete data, 2 infra/input error.
 */
export async function runSoiRepoAction(inputs: ActionInputs): Promise<ActionRunResult> {
  try {
    if (!inputs.offlineFixture) {
      return {
        exitCode: 2,
        reason: "LIVE_ENGINES_UNAVAILABLE_SET_OFFLINE_FIXTURE_FOR_LOCAL_TEST",
        outputs: { verdict: "", score: "", report_path: "", sarif_path: "" },
        network_upload_performed: false
      };
    }

    const resolvedTarget = assertInsideWorkspace(inputs.workspaceRoot, inputs.targetPath);
    const snapshot = loadLocalSkillSnapshot({
      dir: resolvedTarget,
      skillPath: path.relative(path.resolve(inputs.workspaceRoot), resolvedTarget) || "."
    });

    const scanRes = scanSnapshot(snapshot, {
      mode: "fixture",
      ...(inputs.simulateTimeoutEngine ? { simulateTimeoutEngine: inputs.simulateTimeoutEngine } : {})
    });
    const policy = loadSkillsPolicy();
    const bundle = buildEvidenceBundle({
      snapshot,
      engines: scanRes.engines,
      findings: scanRes.findings
    });
    const review = await reviewEvidence(bundle, { provider: "fixture", locale: "en" });
    const report = assemblePublicReport({
      snapshot,
      policy,
      engines: scanRes.engines,
      findings: scanRes.findings,
      review,
      evidence_hash: bundle.evidence_hash,
      fixture: true
    });

    let reportPathOut = "";
    if (inputs.outputReportPath) {
      const outPath = assertInsideWorkspace(inputs.workspaceRoot, inputs.outputReportPath, true);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
      reportPathOut = outPath;
    }

    let sarif: Record<string, unknown> | undefined;
    let sarifPathOut = "";
    if (inputs.outputSarifPath) {
      sarif = buildFilteredSarif(report);
      const outPath = assertInsideWorkspace(inputs.workspaceRoot, inputs.outputSarifPath, true);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(sarif, null, 2) + "\n", "utf8");
      sarifPathOut = outPath;
    }

    const outputs = {
      verdict: report.verdict,
      score: report.score === null ? "" : String(report.score),
      report_path: reportPathOut,
      sarif_path: sarifPathOut
    };

    // Exit 3 for INCOMPLETE / missing data
    if (report.verdict === "INCOMPLETE" || !report.coverage.complete) {
      return {
        exitCode: 3,
        reason: "INCOMPLETE_COVERAGE_OR_ENGINE_FAILURE",
        report,
        sarif,
        outputs,
        network_upload_performed: false
      };
    }

    // Exit 1 for policy failure (fail_on or minimum_score)
    const failOn = inputs.failOn ?? "HIGH_RISK";
    if (VERDICT_RANK[report.verdict] >= VERDICT_RANK[failOn]) {
      return {
        exitCode: 1,
        reason: `POLICY_FAIL_ON_TRIGGERED:${report.verdict}>=${failOn}`,
        report,
        sarif,
        outputs,
        network_upload_performed: false
      };
    }
    if (
      inputs.minimumScore !== undefined &&
      inputs.minimumScore !== null &&
      (report.score === null || report.score < inputs.minimumScore)
    ) {
      return {
        exitCode: 1,
        reason: `POLICY_MINIMUM_SCORE_FAILED:${report.score}<${inputs.minimumScore}`,
        report,
        sarif,
        outputs,
        network_upload_performed: false
      };
    }

    return {
      exitCode: 0,
      reason: "POLICY_PASSED",
      report,
      sarif,
      outputs,
      network_upload_performed: false
    };
  } catch (err) {
    return {
      exitCode: 2,
      reason: err instanceof SourceError ? err.code : err instanceof Error ? err.message : "INFRA_ERROR",
      outputs: { verdict: "", score: "", report_path: "", sarif_path: "" },
      network_upload_performed: false
    };
  }
}
