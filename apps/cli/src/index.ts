import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertPublishableReport,
  validatePublicReport,
  type Locale,
  type PublicReportV1
} from "@soirepo/contracts";
import { loadSkillsPolicy } from "@soirepo/policy";
import { analyzeMcpSnapshot } from "@soirepo/profile-mcp";
import { analyzePackageTarget, analyzeRepositorySnapshot } from "@soirepo/profile-repository";
import { RegistryPublisher } from "@soirepo/registry";
import { assemblePublicReport, renderReportMarkdown } from "@soirepo/reports";
import { buildEvidenceBundle, reviewEvidence } from "@soirepo/review";
import { scanSnapshot, type ScanProfile } from "@soirepo/scanners";
import {
  discoverSkillPaths,
  loadLocalSkillSnapshot,
  parseGitHubSkillInput,
  SourceError
} from "@soirepo/source";

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

export async function runCli(argv: string[]): Promise<CliResult> {
  const [command, targetArg, ...rest] = argv;
  const jsonMode = hasFlag(argv, "--json") || getFlag(argv, "--format") === "json";
  const locale = (getFlag(argv, "--locale") as Locale | undefined) ?? "vi";
  const fixtureMode = hasFlag(argv, "--fixture");

  const fail = (code: string, message: string, exitCode = 2): CliResult => {
    const out = jsonMode
      ? JSON.stringify({ ok: false, error_code: code, message })
      : `Error [${code}]: ${message}`;
    return { exitCode, stdout: jsonMode ? out : "", stderr: jsonMode ? "" : out };
  };

  if (!command || command === "--help" || command === "-h") {
    return {
      exitCode: 0,
      stdout:
        "Usage: soirepo <inspect|scan|review|validate|build-registry|validate-shard> <target> [--fixture] [--json] [--format json|markdown] [--locale vi|en]",
      stderr: ""
    };
  }

  try {
    if (command === "inspect") {
      if (!targetArg) return fail("MISSING_TARGET", "inspect requires a GitHub URL, owner/repo, or local directory");
      if (fs.existsSync(targetArg) && fs.statSync(targetArg).isDirectory()) {
        const snapshot = loadLocalSkillSnapshot({ dir: targetArg });
        const skills = discoverSkillPaths(snapshot.files.map((f) => f.path));
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            {
              ok: true,
              mode: "local",
              scope_id: snapshot.scope_id,
              snapshot_hash: snapshot.snapshot_hash,
              file_count: snapshot.files.length,
              total_bytes: snapshot.total_bytes,
              missing_essential: snapshot.missing_essential,
              discovered_skills: skills
            },
            null,
            2
          ),
          stderr: ""
        };
      }
      const parsed = parseGitHubSkillInput(targetArg, { allowShorthand: true });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, mode: "github_url", parsed }, null, 2),
        stderr: ""
      };
    }

    if (command === "scan" || command === "review") {
      if (!targetArg) return fail("MISSING_TARGET", `${command} requires a local directory or package spec`);
      if (!fixtureMode) {
        return fail(
          "LIVE_ENGINES_UNAVAILABLE",
          "Live scanner container/binaries are not configured locally; pass --fixture explicitly for offline fixture runs.",
          2
        );
      }

      const kind = getFlag(argv, "--kind") ?? "skill";
      if (command === "review" && kind === "repository") {
        const snapshot = loadLocalSkillSnapshot({ dir: targetArg, license_spdx: getFlag(rest, "--license") ?? "NOASSERTION" });
        const out = analyzeRepositorySnapshot({
          repository_id: snapshot.repository_id,
          repository: snapshot.repository,
          commit: snapshot.commit,
          path: ".",
          visibility: "public",
          github_spdx: snapshot.license_spdx,
          files: snapshot.files.map((f) => ({ path: f.path, size: f.size, content: f.content })),
          fixture: true
        });
        return {
          exitCode: out.report.verdict === "INCOMPLETE" ? 3 : 0,
          stdout: jsonMode ? JSON.stringify(out.report, null, 2) : renderReportMarkdown(out.report, locale),
          stderr: ""
        };
      }
      if (command === "review" && kind === "mcp") {
        const snapshot = loadLocalSkillSnapshot({ dir: targetArg, license_spdx: getFlag(rest, "--license") ?? "NOASSERTION" });
        const out = analyzeMcpSnapshot({
          repository_id: snapshot.repository_id,
          repository: snapshot.repository,
          commit: snapshot.commit,
          path: ".",
          spdx: snapshot.license_spdx,
          files: snapshot.files.map((f) => ({ path: f.path, content: f.content })),
          fixture: true
        });
        return {
          exitCode: out.report.verdict === "INCOMPLETE" ? 3 : 0,
          stdout: jsonMode ? JSON.stringify(out.report, null, 2) : renderReportMarkdown(out.report, locale),
          stderr: ""
        };
      }
      if (command === "review" && kind === "package") {
        const [ecosystem, nameAtVer] = targetArg.split(":") as ["npm" | "pypi" | "oci", string | undefined];
        const [canonicalName, version] = (nameAtVer ?? "").split("@");
        if (!ecosystem || !canonicalName || !version) {
          return fail("INVALID_PACKAGE_SPEC", "Expected <npm|pypi|oci>:<name>@<version>");
        }
        const registry =
          getFlag(argv, "--registry") ??
          (ecosystem === "npm" ? "registry.npmjs.org" : ecosystem === "pypi" ? "pypi.org" : "ghcr.io");
        const digest = getFlag(argv, "--digest") ?? `sha256:${"a".repeat(64)}`;
        const report = analyzePackageTarget({
          ecosystem,
          registry,
          canonical_name: canonicalName,
          version,
          digest,
          advisory_db_synced_at: new Date().toISOString(),
          fixture: true
        });
        return {
          exitCode: report.verdict === "INCOMPLETE" ? 3 : 0,
          stdout: jsonMode ? JSON.stringify(report, null, 2) : renderReportMarkdown(report, locale),
          stderr: ""
        };
      }

      const snapshot = loadLocalSkillSnapshot({
        dir: targetArg,
        license_spdx: getFlag(rest, "--license") ?? "NOASSERTION"
      });
      const profile: ScanProfile = {
        mode: "fixture",
        ...(getFlag(rest, "--simulate-timeout")
          ? { simulateTimeoutEngine: getFlag(rest, "--simulate-timeout") as "skillspector" | "cisco" }
          : {})
      };
      const scanRes = scanSnapshot(snapshot, profile);

      if (command === "scan") {
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            {
              ok: true,
              scope_id: snapshot.scope_id,
              snapshot_hash: snapshot.snapshot_hash,
              engines: scanRes.engines,
              findings: scanRes.findings
            },
            null,
            2
          ),
          stderr: ""
        };
      }

      const policy = loadSkillsPolicy();
      const bundle = buildEvidenceBundle({
        snapshot,
        engines: scanRes.engines,
        findings: scanRes.findings
      });

      const review = await reviewEvidence(bundle, {
        provider: "fixture",
        locale
      });

      const report = assemblePublicReport({
        snapshot,
        policy,
        engines: scanRes.engines,
        findings: scanRes.findings,
        review,
        evidence_hash: bundle.evidence_hash,
        fixture: fixtureMode
      });

      const exitCode = report.verdict === "INCOMPLETE" ? 3 : 0;
      const stdout = jsonMode
        ? JSON.stringify(report, null, 2)
        : renderReportMarkdown(report, locale);
      return { exitCode, stdout, stderr: "" };
    }

    if (command === "validate") {
      if (!targetArg) return fail("MISSING_TARGET", "validate requires a JSON report file path");
      const raw = fs.readFileSync(path.resolve(targetArg), "utf8");
      const parsed = JSON.parse(raw) as PublicReportV1;
      const schemaRes = validatePublicReport(parsed);
      const pubRes = schemaRes.valid
        ? assertPublishableReport(parsed)
        : { publishable: false, reasons: ["INVALID_PUBLIC_REPORT_SCHEMA"] };
      const requirePublishable = hasFlag(rest, "--publishable");
      const ok = schemaRes.valid && (!requirePublishable || pubRes.publishable);
      return {
        exitCode: ok ? 0 : 1,
        stdout: JSON.stringify(
          {
            ok,
            schema_valid: schemaRes.valid,
            schema_errors: schemaRes.errors,
            publishable: pubRes.publishable,
            publish_reasons: pubRes.reasons
          },
          null,
          2
        ),
        stderr: ""
      };
    }

    if (command === "validate-shard") {
      const shardId = getFlag(argv, "--id");
      if (!shardId || !/^[a-zA-Z0-9_-]{2,64}$/.test(shardId)) {
        return fail("INVALID_SHARD_ID", "Shard ID must match ^[a-zA-Z0-9_-]{2,64}$");
      }
      const shardDirArg = getFlag(argv, "--dir");
      if (shardDirArg) {
        const baseDir = path.resolve(shardDirArg);
        const manifestPath = fs.existsSync(path.join(baseDir, "manifest.json"))
          ? path.join(baseDir, "manifest.json")
          : path.join(baseDir, "api/v1/shards/manifest.json");
        if (!fs.existsSync(manifestPath)) {
          return fail("SHARD_MANIFEST_NOT_FOUND", `Shard manifest not found under ${baseDir}`, 1);
        }
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
          schema_version?: string;
          suppression_version?: string;
          total_items?: number;
          pages?: Array<{ page: number; path: string; count: number; sha256: string }>;
        };
        if (manifest.schema_version !== "1.0" || !manifest.suppression_version || !Array.isArray(manifest.pages)) {
          return fail("INVALID_SHARD_MANIFEST", "Shard manifest missing required schema fields", 1);
        }
        const shardsRoot = path.dirname(manifestPath);
        let counted = 0;
        for (const p of manifest.pages) {
          const pageFile = path.resolve(shardsRoot, path.basename(p.path));
          if (!pageFile.startsWith(`${shardsRoot}${path.sep}`) || !fs.existsSync(pageFile)) {
            return fail("SHARD_PAGE_MISSING", `Missing shard page: ${p.path}`, 1);
          }
          const rawPage = fs.readFileSync(pageFile, "utf8");
          const actualHash = crypto.createHash("sha256").update(rawPage).digest("hex");
          if (actualHash !== p.sha256) {
            return fail("SHARD_PAGE_DIGEST_MISMATCH", `Digest mismatch on ${p.path}`, 1);
          }
          const parsedPage = JSON.parse(rawPage) as { items?: unknown[] };
          if (!Array.isArray(parsedPage.items) || parsedPage.items.length !== p.count) {
            return fail("SHARD_PAGE_COUNT_MISMATCH", `Item count mismatch on ${p.path}`, 1);
          }
          counted += parsedPage.items.length;
        }
        if (counted !== manifest.total_items) {
          return fail("SHARD_TOTAL_MISMATCH", `Manifest total_items ${manifest.total_items} != ${counted}`, 1);
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            shard_id: shardId,
            suppression_version: manifest.suppression_version,
            pages_verified: manifest.pages.length,
            total_items: counted,
            status: "validated"
          }),
          stderr: ""
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, shard_id: shardId, status: "validated" }),
        stderr: ""
      };
    }

    if (command === "build-registry") {
      const rootDir = path.resolve(targetArg ?? process.cwd());
      const suppressionVersion = getFlag(argv, "--suppression-version") ?? "sup-v1";
      const pub = new RegistryPublisher(rootDir);
      const index = pub.buildIndex({ suppressionVersion });
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          {
            ok: true,
            root_dir: rootDir,
            suppression_version: index.suppression_version,
            total_scopes: index.total_scopes,
            recommended_scopes: index.recommended_scopes.length,
            release_id: index.release_manifest.release_id,
            payload_digest: index.release_manifest.payload_digest
          },
          null,
          2
        ),
        stderr: ""
      };
    }

    return fail("UNKNOWN_COMMAND", `Unknown command: ${command}`);
  } catch (err) {
    if (err instanceof SourceError) {
      return fail(err.code, err.message, 2);
    }
    return fail("INTERNAL_ERROR", err instanceof Error ? err.message : "Unexpected error", 1);
  }
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runCli(process.argv.slice(2)).then((res) => {
    if (res.stdout) process.stdout.write(res.stdout + "\n");
    if (res.stderr) process.stderr.write(res.stderr + "\n");
    process.exit(res.exitCode);
  });
}
