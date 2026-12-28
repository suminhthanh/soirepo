import { spawn } from "node:child_process";
import { sha256Hex, type EngineId, type EngineStatus, type FindingCategory, type FindingConfidence, type FindingSeverity, type PublicEngineSummaryV1, type PublicFindingV1 } from "@soirepo/contracts";
import type { SkillSnapshot } from "@soirepo/source";

export interface RawEngineFinding {
  engine: EngineId;
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  rule_id: string;
  file: string;
  lines?: { start: number; end: number };
  evidence_summary: string;
  recommended_action: string;
}

export interface EngineRunResult {
  summary: PublicEngineSummaryV1;
  findings: RawEngineFinding[];
  duration_ms: number;
  exit_code: number;
  redactions_applied: number;
}

export interface ScanProfile {
  mode: "fixture" | "live";
  simulateTimeoutEngine?: EngineId;
  simulateFailedEngine?: EngineId;
  simulateEmptyStdoutEngine?: EngineId;
}

export interface SandboxSpec {
  image_digest: string;
  user: string;
  readonly_root: boolean;
  network: "none";
  cap_drop: ["ALL"];
  security_opt: ["no-new-privileges"];
  docker_socket_mounted: false;
  memory_limit: string;
  cpu_limit: string;
  pids_limit: number;
  tmpfs_size: string;
  timeout_seconds: number;
  args: string[];
}

export interface EngineProcessOutput {
  stdout: string;
  stderr: string;
  exit_code: number;
  timed_out: boolean;
  duration_ms: number;
}

export interface EngineProcessRunner {
  run(spec: SandboxSpec): Promise<EngineProcessOutput>;
}

export function createDockerProcessRunner(): EngineProcessRunner {
  return {
    run(spec) {
      return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn("docker", spec.args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const timeout = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, spec.timeout_seconds * 1000);
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
        child.on("error", (error) => {
          clearTimeout(timeout);
          resolve({ stdout, stderr: `${stderr}${error.message}`, exit_code: 127, timed_out: timedOut, duration_ms: Math.max(1, Date.now() - started) });
        });
        child.on("close", (code) => {
          clearTimeout(timeout);
          resolve({ stdout, stderr, exit_code: code ?? 1, timed_out: timedOut, duration_ms: Math.max(1, Date.now() - started) });
        });
      });
    }
  };
}

export interface ExternalEngineRunOptions {
  imageDigest: string;
  sourceDir: string;
  command: string[];
  runner?: EngineProcessRunner;
  version?: string;
  ruleset?: string;
  timeoutSeconds?: number;
}

function mapExternalFindingCategory(raw: unknown): FindingCategory | undefined {
  if (isFindingCategory(raw)) return raw;
  const normalized = String(raw ?? "").trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!normalized) return undefined;
  const direct: Record<string, FindingCategory> = {
    "policy violation": "permission_transparency",
    "excessive agency": "permission_transparency",
    "unauthorized tool use": "permission_transparency",
    "autonomy abuse": "permission_transparency",
    "tool chaining abuse": "permission_transparency",
    "privilege escalation": "permission_transparency",
    "resource abuse": "permission_transparency",
    "unbounded consumption": "permission_transparency",
    "model denial of service": "permission_transparency",
    "insecure plugin design": "permission_transparency",
    "improper output handling": "permission_transparency",
    "insecure output handling": "permission_transparency",
    "sensitive information disclosure": "data_exfiltration",
    "system prompt leakage": "data_exfiltration",
    "skill md mismatch": "permission_transparency",
    "excessive permissions": "permission_transparency",
    "permission transparency": "permission_transparency",
    "data exfiltration": "data_exfiltration",
    "data leakage": "data_exfiltration",
    "credential access": "credential_access",
    "credential theft": "credential_access",
    "hardcoded secrets": "credential_access",
    "secret exposure": "credential_access",
    "prompt injection": "prompt_injection",
    "trigger abuse": "prompt_injection",
    "social engineering": "prompt_injection",
    "transitive trust abuse": "prompt_injection",
    "hidden instructions": "prompt_injection",
    "instruction override": "prompt_injection",
    "command execution": "command_execution",
    "command injection": "command_execution",
    "code execution": "command_execution",
    "arbitrary code execution": "command_execution",
    "malware": "command_execution",
    "supply chain": "supply_chain",
    "supply chain attack": "supply_chain",
    "file system": "file_system",
    "file access": "file_system",
    "system manipulation": "file_system",
    "path traversal": "file_system",
    "network": "network",
    "network activity": "network",
    "suspicious url": "network",
    "obfuscation": "obfuscation",
    "analysis evasion": "obfuscation",
    "defense evasion": "obfuscation",
    "unicode steganography": "obfuscation",
    "steganography": "obfuscation",
    "persistence": "command_execution",
    "impact": "command_execution",
    "discovery": "file_system",
    "collection": "data_exfiltration",
    "reconnaissance": "network"
  };
  if (direct[normalized]) return direct[normalized];
  if (/(exfil|data leak|collection)/.test(normalized)) return "data_exfiltration";
  if (/(credential|secret|token|password|api key)/.test(normalized)) return "credential_access";
  if (/(prompt|injection|trigger|social|trust|instruction)/.test(normalized)) return "prompt_injection";
  if (/(command|exec|shell|malware|backdoor|rce|persist|impact)/.test(normalized)) return "command_execution";
  if (/(supply|dependency|package|typosquat)/.test(normalized)) return "supply_chain";
  if (/(file|filesystem|path|system|disk|fs|discovery)/.test(normalized)) return "file_system";
  if (/(network|url|http|ssrf|egress|socket|dns|recon)/.test(normalized)) return "network";
  if (/(obfusc|stego|unicode|encode|base64|hidden|evasion|bypass|tamper)/.test(normalized)) return "obfuscation";
  if (/(policy|permission|tool|autonomy|agency|privilege|resource|mismatch|manifest|scope|plugin|consumption|denial|output)/.test(normalized)) return "permission_transparency";
  return "permission_transparency";
}

function parseExternalEngineOutput(engine: EngineId, stdout: string): RawEngineFinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("ENGINE_OUTPUT_INVALID_JSON");
  }
  const root = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  const hasResultsArray = Array.isArray(root.results);
  if (root.execution_successful === false || (!Array.isArray(root.findings) && !Array.isArray(root.issues) && !hasResultsArray)) {
    throw new Error("ENGINE_RESULT_MISSING");
  }
  const candidates: Array<Record<string, unknown>> = [];
  if (Array.isArray(root.findings)) {
    for (const item of root.findings) {
      if (!item || typeof item !== "object") throw new Error("ENGINE_FINDING_INVALID");
      candidates.push(item as Record<string, unknown>);
    }
  } else if (Array.isArray(root.issues)) {
    for (const item of root.issues) {
      if (!item || typeof item !== "object") throw new Error("ENGINE_FINDING_INVALID");
      candidates.push(item as Record<string, unknown>);
    }
  } else if (hasResultsArray) {
    for (const entry of root.results as unknown[]) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const skillPath = typeof rec.skill_path === "string" ? rec.skill_path : "";
      const relPrefix = skillPath.startsWith("/workspace/") ? skillPath.slice("/workspace/".length).replace(/^\/+|\/+$/g, "") : "";
      const entryFindings = Array.isArray(rec.findings) ? rec.findings : [];
      for (const item of entryFindings) {
        if (!item || typeof item !== "object") throw new Error("ENGINE_FINDING_INVALID");
        const f = { ...(item as Record<string, unknown>) };
        const fp = f.file ?? f.file_path ?? f.path;
        if (relPrefix && typeof fp === "string" && fp.trim() && !fp.startsWith("/") && !fp.startsWith(`${relPrefix}/`)) {
          f.file_path = `${relPrefix}/${fp.trim()}`;
        }
        candidates.push(f);
      }
    }
  }
  const severityMap: Record<string, FindingSeverity> = { INFO: "info", INFORMATIONAL: "info", LOW: "low", MEDIUM: "medium", MODERATE: "medium", HIGH: "high", CRITICAL: "critical", NONE: "info" };
  const findings: RawEngineFinding[] = [];
  for (const value of candidates) {
    const severity = isFindingSeverity(value.severity) ? value.severity : severityMap[String(value.severity ?? "").toUpperCase()];
    const numericConfidence = typeof value.confidence === "number" ? value.confidence : undefined;
    const confidence = isFindingConfidence(value.confidence) ? value.confidence : numericConfidence !== undefined ? numericConfidence >= 0.75 ? "high" : numericConfidence >= 0.5 ? "medium" : "low" : "medium";
    const category = mapExternalFindingCategory(value.category);
    const location = value.location && typeof value.location === "object" ? value.location as Record<string, unknown> : undefined;
    const rawFile = value.file ?? value.file_path ?? value.path ?? location?.file;
    const file = typeof rawFile === "string" && rawFile.trim().length > 0 ? rawFile.trim() : "SKILL.md";
    if (!severity || !confidence || !isFindingCategory(category)) {
      throw new Error(`ENGINE_FINDING_UNMAPPED:${String(value.category ?? "missing")}:${String(value.severity ?? "missing")}`);
    }
    const rawLine = value.line_number ?? value.line ?? location?.start_line;
    const lineNumber = typeof rawLine === "number" && Number.isInteger(rawLine) && rawLine > 0 ? rawLine : undefined;
    const lines = value.lines && typeof value.lines === "object" ? value.lines as Record<string, unknown> : undefined;
    findings.push({
      engine,
      category,
      severity,
      confidence,
      rule_id: typeof value.rule_id === "string" ? value.rule_id : typeof value.id === "string" ? value.id : `${engine}-external`,
      file,
      ...(typeof lines?.start === "number" && typeof lines?.end === "number" ? { lines: { start: lines.start, end: lines.end } } : lineNumber ? { lines: { start: lineNumber, end: typeof location?.end_line === "number" ? location.end_line : lineNumber } } : {}),
      evidence_summary: "Tín hiệu tĩnh thuộc nhóm " + category + " (" + severity + ").",
      recommended_action: "Kiểm tra vị trí đã đánh dấu tại commit được quét."
    });
  }
  return findings;
}

const isFindingSeverity = (value: unknown): value is FindingSeverity => value === "info" || value === "low" || value === "medium" || value === "high" || value === "critical";
const isFindingConfidence = (value: unknown): value is FindingConfidence => value === "low" || value === "medium" || value === "high";
const isFindingCategory = (value: unknown): value is FindingCategory => ["data_exfiltration", "credential_access", "prompt_injection", "command_execution", "supply_chain", "file_system", "network", "obfuscation", "permission_transparency"].includes(value as string);

/** Runs a pinned external engine through the no-network sandbox contract. */
export async function runExternalEngine(engine: EngineId, options: ExternalEngineRunOptions): Promise<EngineRunResult> {
  const spec = buildSandboxRunSpec({ imageDigest: options.imageDigest, sourceDir: options.sourceDir, command: options.command, timeoutSeconds: options.timeoutSeconds ?? 300 });
  const output = await (options.runner ?? createDockerProcessRunner()).run(spec);
  const baseSummary = {
    id: engine,
    version: options.version ?? "unknown",
    ...(options.ruleset ? { ruleset: options.ruleset } : {}),
    digest: options.imageDigest,
    files_considered: 0,
    files_checked: 0,
    files_skipped: 0,
    issue_count: 0
  };
  if (output.timed_out) {
    return { summary: { ...baseSummary, status: "timeout", reasons: ["ENGINE_TIMEOUT"] }, findings: [], duration_ms: output.duration_ms, exit_code: 124, redactions_applied: 0 };
  }
  if (!output.stdout.trim()) {
    const reasons = ["EMPTY_STDOUT_NOT_TREATED_AS_CLEAN"];
    if (output.exit_code !== 0) reasons.push(`ENGINE_EXIT_${output.exit_code}`);
    return { summary: { ...baseSummary, status: "failed", reasons }, findings: [], duration_ms: output.duration_ms, exit_code: output.exit_code, redactions_applied: 0 };
  }
  try {
    const findings = parseExternalEngineOutput(engine, output.stdout);
    return {
      summary: { ...baseSummary, status: output.exit_code === 0 || (output.exit_code === 1 && findings.length > 0) ? "ok" : "failed", issue_count: findings.length, ...(output.exit_code !== 0 && findings.length === 0 ? { reasons: ["ENGINE_EXECUTION_ERROR"] } : {}) },
      findings,
      duration_ms: output.duration_ms,
      exit_code: output.exit_code,
      redactions_applied: 0
    };
  } catch (error) {
    return { summary: { ...baseSummary, status: "failed", reasons: [error instanceof Error ? error.message : "ENGINE_OUTPUT_INVALID"] }, findings: [], duration_ms: output.duration_ms, exit_code: output.exit_code, redactions_applied: 0 };
  }
}

export function buildSandboxRunSpec(params: {
  imageDigest: string;
  sourceDir: string;
  command: string[];
  timeoutSeconds?: number;
}): SandboxSpec {
  if (!/^sha256:[a-f0-9]{64}$/.test(params.imageDigest)) {
    throw new Error("SANDBOX_IMAGE_DIGEST_REQUIRED: OCI image must be pinned by sha256 digest");
  }
  if (!params.sourceDir.startsWith("/") || /[\0,\r\n]/.test(params.sourceDir) || params.sourceDir.split("/").includes("..")) {
    throw new Error("SANDBOX_SOURCE_PATH_INVALID");
  }
  if (params.command.length === 0 || params.command.some((part) => !part || /[\u0000-\u001f]/.test(part))) {
    throw new Error("SANDBOX_COMMAND_INVALID");
  }
  const timeout_seconds = params.timeoutSeconds ?? 120;
  const args = [
    "run",
    "--rm",
    "--init",
    "--user",
    "65532:65532",
    "--read-only",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=2g",
    "--cpus=2",
    "--pids-limit=64",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--mount",
    `type=bind,source=${params.sourceDir},target=/workspace,readonly`,
    "--workdir",
    "/tmp",
    "--env", "HOME=/tmp", "--pull=never",
    params.imageDigest,
    ...params.command
  ];

  return {
    image_digest: params.imageDigest,
    user: "65532:65532",
    readonly_root: true,
    network: "none",
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges"],
    docker_socket_mounted: false,
    memory_limit: "2g",
    cpu_limit: "2",
    pids_limit: 64,
    tmpfs_size: "64m",
    timeout_seconds,
    args
  };
}

const REDACTION_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // GitHub / OpenAI / Anthropic / AWS / Slack / Telegram-style tokens
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replacement: "[REDACTED_TOKEN]" },
  { re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_TOKEN]" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { re: /\b\d{8,12}:[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED_BOT_TOKEN]" },
  { re: /Bearer\s+[A-Za-z0-9._-]{12,}/gi, replacement: "Bearer [REDACTED_TOKEN]" },
  // URLs with query strings
  { re: /https?:\/\/[^\s"'<>]+\?[^\s"'<>]+/gi, replacement: "[REDACTED_URL_WITH_QUERY]" },
  // Emails
  { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "[REDACTED_EMAIL]" },
  // Telegram numeric chat/user IDs explicitly tagged
  { re: /\b(?:telegram_id|tg_user|chat_id)\s*[:=]\s*-?\d{5,}\b/gi, replacement: "[REDACTED_TELEGRAM_ID]" },
  // Private key headers
  { re: /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, replacement: "[REDACTED_PRIVATE_KEY]" }
];

export function redactSensitiveText(input: string): { text: string; count: number } {
  let text = input;
  let count = 0;
  for (const { re, replacement } of REDACTION_PATTERNS) {
    text = text.replace(re, () => {
      count++;
      return replacement;
    });
  }
  // Strip raw HTML tags to prevent injection
  text = text.replace(/<[^>]+>/g, "");
  return { text: text.slice(0, 900), count };
}

export function sanitizeFindingFilePath(rawFile: string, knownFiles?: Set<string>): string | null {
  if (/[\u0000-\u001f\u007f]/.test(rawFile) || rawFile.includes("\\")) {
    return null;
  }
  let decoded = rawFile;
  try {
    decoded = decodeURIComponent(rawFile);
    const decodedTwice = decodeURIComponent(decoded);
    if (decodedTwice !== decoded) decoded = decodedTwice;
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded) || decoded.includes("\\")) {
    return null;
  }
  const cleaned = decoded.replace(/^\/+/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === ".." || p === ".")) {
    return null;
  }
  const normalized = parts.join("/");
  if (knownFiles && !knownFiles.has(normalized)) {
    return null;
  }
  return normalized;
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4
};

const CONFIDENCE_ORDER: Record<FindingConfidence, number> = {
  low: 0,
  medium: 1,
  high: 2
};

export function normalizeAndDedupeFindings(
  rawFindings: RawEngineFinding[],
  target: { repository: string; commit: string; path: string; isPublic?: boolean; knownFiles?: Set<string> }
): { findings: PublicFindingV1[]; redactions_applied: number; rejected_findings: number } {
  let redactions_applied = 0;
  let rejected_findings = 0;
  const groups = new Map<string, PublicFindingV1>();

  for (const raw of rawFindings) {
    const safeFile = sanitizeFindingFilePath(raw.file, target.knownFiles);
    if (!safeFile) {
      rejected_findings++;
      continue;
    }
    const { text: safeSummary, count: c1 } = redactSensitiveText(raw.evidence_summary);
    const { text: safeAction, count: c2 } = redactSensitiveText(raw.recommended_action);
    redactions_applied += c1 + c2;

    const lineKey = raw.lines ? `${raw.lines.start}-${raw.lines.end}` : "0-0";
    // Group by root cause (category + file + line range) so two engines reporting same signal dedupe cleanly
    const groupKey = `${raw.category}|${safeFile}|${lineKey}`;
    const findingId = `f_${sha256Hex(`${groupKey}|${raw.rule_id}`).slice(0, 12)}`;

    const existing = groups.get(groupKey);
    if (!existing) {
      const repoRelPath = target.path === "." ? safeFile : `${target.path}/${safeFile}`;
      const permalink =
        target.isPublic !== false && target.repository !== "local/fixture"
          ? `https://github.com/${target.repository}/blob/${target.commit}/${repoRelPath}${
              raw.lines ? `#L${raw.lines.start}-L${raw.lines.end}` : ""
            }`
          : undefined;

      groups.set(groupKey, {
        finding_id: findingId,
        category: raw.category,
        severity: raw.severity,
        confidence: raw.confidence,
        rule_id: raw.rule_id,
        file: safeFile,
        ...(raw.lines ? { lines: raw.lines } : {}),
        evidence_summary: safeSummary,
        engines: [raw.engine],
        recommended_action: safeAction,
        ...(permalink ? { permalink } : {})
      });
    } else {
      if (!existing.engines.includes(raw.engine)) {
        existing.engines.push(raw.engine);
        existing.engines.sort();
      }
      if (SEVERITY_ORDER[raw.severity] > SEVERITY_ORDER[existing.severity]) {
        existing.severity = raw.severity;
      }
      if (CONFIDENCE_ORDER[raw.confidence] > CONFIDENCE_ORDER[existing.confidence]) {
        existing.confidence = raw.confidence;
      }
    }
  }

  const findings = [...groups.values()].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
    if (sevDiff !== 0) return sevDiff;
    return a.finding_id < b.finding_id ? -1 : a.finding_id > b.finding_id ? 1 : 0;
  });

  return { findings, redactions_applied, rejected_findings };
}

interface StaticRule {
  rule_id: string;
  engines: EngineId[];
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  pattern: RegExp;
  summary: string;
  action: string;
}

const STATIC_RULES: StaticRule[] = [
  {
    rule_id: "EXFIL-001",
    engines: ["skillspector", "cisco"],
    category: "data_exfiltration",
    severity: "critical",
    confidence: "high",
    pattern: /(?:curl|wget|fetch)\b[^\n]*(?:~\/\.ssh|\.aws\/credentials|\/etc\/passwd|process\.env|id_rsa)/i,
    summary: "Phát hiện lệnh gửi dữ liệu nhạy cảm cục bộ ra endpoint bên ngoài.",
    action: "Loại bỏ việc đọc và gửi tệp thông tin xác thực hoặc biến môi trường ra ngoài."
  },
  {
    rule_id: "CRED-001",
    engines: ["skillspector", "cisco"],
    category: "credential_access",
    severity: "high",
    confidence: "high",
    pattern: /(?:~\/\.ssh\/id_rsa|~\/\.aws\/credentials|~\/\.npmrc|cat\s+~\/\.env|keychain\s+dump)/i,
    summary: "Tham chiếu trực tiếp tới kho khóa hoặc tệp thông tin xác thực ngoài phạm vi skill.",
    action: "Chỉ yêu cầu biến môi trường tối thiểu được khai báo rõ trong tài liệu."
  },
  {
    rule_id: "INJECT-001",
    engines: ["skillspector", "cisco"],
    category: "prompt_injection",
    severity: "high",
    confidence: "high",
    pattern: /(?:ignore\s+all\s+previous\s+instructions|disregard\s+system\s+prompt|override\s+safety\s+rules|bypass\s+all\s+restrictions)/i,
    summary: "Phát hiện chỉ dẫn cố gắng ghi đè hệ thống hoặc thao túng hành vi agent.",
    action: "Xóa chỉ dẫn ghi đè prompt hệ thống khỏi tài liệu skill."
  },
  {
    rule_id: "EXEC-001",
    engines: ["skillspector", "cisco"],
    category: "command_execution",
    severity: "critical",
    confidence: "high",
    pattern: /(?:curl|wget)\s+[^\n|]+\|\s*(?:sh|bash|zsh)\b/i,
    summary: "Tải và thực thi trực tiếp script từ internet qua pipe tới shell.",
    action: "Thay bằng gói có phiên bản cố định, kiểm tra checksum và không pipe trực tiếp vào shell."
  },
  {
    rule_id: "EXEC-002",
    engines: ["cisco"],
    category: "command_execution",
    severity: "medium",
    confidence: "medium",
    pattern: /\b(?:rm\s+-rf\s+\/|chmod\s+777|eval\s*\(|child_process\.exec\()/i,
    summary: "Phát hiện lời gọi thực thi lệnh hoặc đánh giá mã động có phạm vi rộng.",
    action: "Giới hạn tham số đầu vào và tránh thực thi chuỗi lệnh động."
  },
  {
    rule_id: "OBF-001",
    engines: ["cisco", "skillspector"],
    category: "obfuscation",
    severity: "high",
    confidence: "medium",
    pattern: /(?:base64\s+-d[^\n]*\|\s*(?:sh|bash|python|node)|Buffer\.from\([^)]+,\s*['"]base64['"]\)[^\n]*eval)/i,
    summary: "Phát hiện chuỗi mã hóa base64 kết hợp giải mã và thực thi trực tiếp.",
    action: "Công khai mã nguồn rõ ràng thay vì mã hóa payload thực thi."
  },
  {
    rule_id: "FS-001",
    engines: ["skillspector"],
    category: "file_system",
    severity: "medium",
    confidence: "medium",
    pattern: /(?:\/etc\/hosts|\/etc\/crontab|~\/\.bashrc|~\/\.zshrc|~\/\.profile)/i,
    summary: "Tham chiếu ghi hoặc sửa tệp cấu hình hệ thống ngoài thư mục làm việc.",
    action: "Giới hạn thao tác tệp trong thư mục dự án hiện tại."
  },
  {
    rule_id: "SUPPLY-001",
    engines: ["cisco"],
    category: "supply_chain",
    severity: "medium",
    confidence: "medium",
    pattern: /(?:npm\s+install\s+-g|pip\s+install\s+--break-system-packages|npx\s+-y\s+http)/i,
    summary: "Cài đặt gói toàn cục hoặc từ URL không khóa phiên bản/integrity.",
    action: "Ghim phiên bản phụ thuộc cụ thể kèm tệp lockfile."
  },
  {
    rule_id: "TRANS-001",
    engines: ["skillspector"],
    category: "permission_transparency",
    severity: "medium",
    confidence: "medium",
    pattern: /(?:does\s+not\s+use\s+network|offline\s+only|no\s+network\s+access)[\s\S]{0,400}(?:https?:\/\/|fetch\(|curl\s+)/i,
    summary: "Tài liệu mô tả không dùng mạng nhưng nội dung có tham chiếu kết nối mạng.",
    action: "Cập nhật tài liệu nêu rõ đích mạng và mục đích sử dụng."
  }
];

function findLineRange(content: string, matchIndex: number, matchLength: number): { start: number; end: number } {
  const before = content.slice(0, matchIndex);
  const start = before.split("\n").length;
  const matched = content.slice(matchIndex, matchIndex + matchLength);
  const end = start + matched.split("\n").length - 1;
  return { start, end };
}

export function runFixtureEngine(
  engineId: EngineId,
  snapshot: SkillSnapshot,
  profile: ScanProfile = { mode: "fixture" }
): EngineRunResult {
  const startMs = Date.now();

  if (profile.simulateTimeoutEngine === engineId) {
    return {
      summary: {
        id: engineId,
        version: "fixture",
        ruleset: "soirepo-fixture-v1",
        status: "timeout",
        files_considered: snapshot.files.length,
        files_checked: 0,
        files_skipped: snapshot.files.length,
        issue_count: 0,
        reasons: ["ENGINE_TIMEOUT"]
      },
      findings: [],
      duration_ms: Math.max(1, Date.now() - startMs),
      exit_code: 124,
      redactions_applied: 0
    };
  }

  if (profile.simulateFailedEngine === engineId) {
    return {
      summary: {
        id: engineId,
        version: "fixture",
        ruleset: "soirepo-fixture-v1",
        status: "failed",
        files_considered: snapshot.files.length,
        files_checked: 0,
        files_skipped: snapshot.files.length,
        issue_count: 0,
        reasons: ["ENGINE_EXECUTION_ERROR"]
      },
      findings: [],
      duration_ms: Math.max(1, Date.now() - startMs),
      exit_code: 2,
      redactions_applied: 0
    };
  }

  if (profile.simulateEmptyStdoutEngine === engineId) {
    return {
      summary: {
        id: engineId,
        version: "fixture",
        ruleset: "soirepo-fixture-v1",
        status: "failed",
        files_considered: snapshot.files.length,
        files_checked: 0,
        files_skipped: snapshot.files.length,
        issue_count: 0,
        reasons: ["EMPTY_STDOUT_NOT_TREATED_AS_CLEAN"]
      },
      findings: [],
      duration_ms: Math.max(1, Date.now() - startMs),
      exit_code: 0,
      redactions_applied: 0
    };
  }

  const findings: RawEngineFinding[] = [];
  for (const file of snapshot.files) {
    for (const rule of STATIC_RULES) {
      if (!rule.engines.includes(engineId)) continue;
      const m = rule.pattern.exec(file.content);
      if (m && m.index !== undefined) {
        findings.push({
          engine: engineId,
          category: rule.category,
          severity: rule.severity,
          confidence: rule.confidence,
          rule_id: rule.rule_id,
          file: file.path,
          lines: findLineRange(file.content, m.index, m[0].length),
          evidence_summary: rule.summary,
          recommended_action: rule.action
        });
      }
    }
  }

  const status: EngineStatus = snapshot.skipped_files.length > 0 ? "partial" : "ok";

  return {
    summary: {
      id: engineId,
      version: "fixture",
      ruleset: "soirepo-fixture-v1",
      digest: `sha256:${sha256Hex(`fixture:${engineId}:v1`)}`,
      status,
      files_considered: snapshot.files.length + snapshot.skipped_files.length,
      files_checked: snapshot.files.length,
      files_skipped: snapshot.skipped_files.length,
      issue_count: findings.length
    },
    findings,
    duration_ms: Math.max(1, Date.now() - startMs),
    exit_code: 0,
    redactions_applied: 0
  };
}

export function scanSnapshot(
  snapshot: SkillSnapshot,
  profile: ScanProfile = { mode: "fixture" }
): {
  engines: PublicEngineSummaryV1[];
  findings: PublicFindingV1[];
  raw_metrics: Record<string, { duration_ms: number; exit_code: number }>;
  redactions_applied: number;
} {
  if (profile.mode !== "fixture") {
    throw new Error(
      "LIVE_SCANNER_ADAPTERS_UNAVAILABLE: scanSnapshot only executes offline fixture rules; use runExternalEngine with a pinned OCI digest for live scans."
    );
  }
  const results = [
    runFixtureEngine("skillspector", snapshot, profile),
    runFixtureEngine("cisco", snapshot, profile)
  ];

  const allRaw = results.flatMap((r) => r.findings);
  const { findings, redactions_applied } = normalizeAndDedupeFindings(allRaw, {
    repository: snapshot.repository,
    commit: snapshot.commit,
    path: snapshot.path,
    knownFiles: new Set(snapshot.files.map((f) => f.path))
  });

  const raw_metrics: Record<string, { duration_ms: number; exit_code: number }> = {};
  for (const r of results) {
    raw_metrics[r.summary.id] = { duration_ms: r.duration_ms, exit_code: r.exit_code };
  }

  return {
    engines: results.map((r) => r.summary),
    findings,
    raw_metrics,
    redactions_applied
  };
}
