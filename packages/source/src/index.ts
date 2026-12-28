import fs from "node:fs";
import path from "node:path";
import { hashCanonical, sha256Hex } from "../../contracts/src/types.js";

export class SourceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "SourceError";
  }
}

export interface ParsedGitHubInput {
  owner: string;
  repo: string;
  repository: string;
  refHint: string | null;
  pathHint: string | null;
  rawSegments: string[];
  inputKind: "repo" | "tree" | "blob" | "raw";
}

const ALLOWED_GITHUB_HOSTS = new Set(["github.com", "raw.githubusercontent.com"]);
const VALID_OWNER_REPO = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "ref"
]);
const SENSITIVE_PARAM_RE = /(token|key|secret|auth|password|sig|signature|jwt|pat)/i;

function assertSafePathSegments(segments: string[]): void {
  for (const seg of segments) {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
      // Check double-encoding as well
      const decodedTwice = decodeURIComponent(decoded);
      if (decodedTwice !== decoded) {
        decoded = decodedTwice;
      }
    } catch {
      throw new SourceError("INVALID_URL_ENCODING", "Malformed percent-encoding in URL path");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      throw new SourceError("PATH_TRAVERSAL_REJECTED", "Path traversal or control characters rejected");
    }
  }
}

export function normalizePosixPath(p: string): string {
  const cleaned = p.replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned === ".") return ".";
  const parts = cleaned.split("/").filter(Boolean);
  assertSafePathSegments(parts);
  return parts.join("/");
}

export function parseGitHubSkillInput(
  rawInput: string,
  options: { allowShorthand?: boolean } = {}
): ParsedGitHubInput {
  const trimmed = rawInput.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new SourceError("INVALID_URL", "Empty or control-character input");
  }
  if (trimmed.includes(" ") || trimmed.includes("\n") || trimmed.includes("\t")) {
    throw new SourceError("MULTIPLE_INPUTS_OR_WHITESPACE", "Only one URL/shorthand is allowed per command");
  }
  // Reject raw or percent-encoded traversal/backslashes BEFORE WHATWG URL collapses dot-segments
  if (
    trimmed.includes("\\") ||
    /(?:^|\/)\.\.(?:\/|$|\?|#)/.test(trimmed) ||
    /%2e%2e/i.test(trimmed) ||
    /%252e/i.test(trimmed) ||
    /%5c/i.test(trimmed)
  ) {
    throw new SourceError("PATH_TRAVERSAL_REJECTED", "Raw or encoded path traversal rejected");
  }

  // CLI shorthand: owner/repo
  if (options.allowShorthand && !trimmed.includes("://")) {
    const parts = trimmed.split("/");
    if (parts.length === 2 && VALID_OWNER_REPO.test(parts[0]!) && VALID_OWNER_REPO.test(parts[1]!)) {
      const owner = parts[0]!;
      const repo = parts[1]!.replace(/\.git$/, "");
      return {
        owner,
        repo,
        repository: `${owner}/${repo}`,
        refHint: null,
        pathHint: null,
        rawSegments: [],
        inputKind: "repo"
      };
    }
    throw new SourceError("INVALID_SHORTHAND", "Expected owner/repo shorthand or HTTPS GitHub URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceError("INVALID_URL", "Malformed URL");
  }

  if (parsed.protocol !== "https:") {
    throw new SourceError("NON_HTTPS_REJECTED", "Only HTTPS GitHub URLs are accepted");
  }
  if (parsed.username || parsed.password) {
    throw new SourceError("USERINFO_REJECTED", "URLs with embedded credentials/userinfo are rejected");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new SourceError("CUSTOM_PORT_REJECTED", "Custom ports are not allowed");
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_GITHUB_HOSTS.has(host)) {
    throw new SourceError("UNTRUSTED_HOST", `Host ${host} is not in the GitHub allowlist`);
  }

  // Check query params: reject secret/token params, strip safe tracking params
  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_PARAM_RE.test(k) || SENSITIVE_PARAM_RE.test(v)) {
      throw new SourceError("TOKEN_IN_URL_REJECTED", "Token or credential parameters in URL are rejected");
    }
    if (!TRACKING_PARAMS.has(k.toLowerCase())) {
      throw new SourceError("UNSUPPORTED_QUERY_PARAM", `Unsupported query parameter: ${k}`);
    }
  }

  const rawPathSegments = parsed.pathname.split("/").filter(Boolean);
  assertSafePathSegments(rawPathSegments);

  if (rawPathSegments.length < 2) {
    throw new SourceError("MISSING_REPO_PATH", "GitHub URL must include owner and repository");
  }

  const owner = rawPathSegments[0]!;
  const repo = rawPathSegments[1]!.replace(/\.git$/, "");
  if (!VALID_OWNER_REPO.test(owner) || !VALID_OWNER_REPO.test(repo)) {
    throw new SourceError("INVALID_REPO_NAME", "Invalid GitHub owner or repository name");
  }

  if (host === "raw.githubusercontent.com") {
    // /owner/repo/<ref>/<path...>/SKILL.md
    if (rawPathSegments.length < 4) {
      throw new SourceError("INVALID_RAW_URL", "Raw GitHub URL must include ref and file path");
    }
    const rest = rawPathSegments.slice(2);
    const tail = rest[rest.length - 1]!;
    const strippedRest = tail === "SKILL.md" ? rest.slice(0, -1) : rest;
    return {
      owner,
      repo,
      repository: `${owner}/${repo}`,
      refHint: strippedRest[0] ?? null,
      pathHint: strippedRest.length > 1 ? strippedRest.slice(1).join("/") : ".",
      rawSegments: strippedRest,
      inputKind: "raw"
    };
  }

  // github.com
  if (rawPathSegments.length === 2) {
    return {
      owner,
      repo,
      repository: `${owner}/${repo}`,
      refHint: null,
      pathHint: null,
      rawSegments: [],
      inputKind: "repo"
    };
  }

  const mode = rawPathSegments[2];
  if (mode !== "tree" && mode !== "blob") {
    throw new SourceError("UNSUPPORTED_GITHUB_PATH", `Unsupported GitHub URL segment: ${mode}`);
  }
  if (rawPathSegments.length < 4) {
    throw new SourceError("MISSING_REF", `GitHub ${mode} URL is missing ref`);
  }

  let rest = rawPathSegments.slice(3);
  if (mode === "blob" && rest[rest.length - 1] === "SKILL.md") {
    rest = rest.slice(0, -1);
  }
  return {
    owner,
    repo,
    repository: `${owner}/${repo}`,
    refHint: rest[0] ?? null,
    pathHint: rest.length > 1 ? rest.slice(1).join("/") : ".",
    rawSegments: rest,
    inputKind: mode
  };
}

export interface RefResolution {
  status: "resolved" | "ambiguous" | "not_found";
  ref?: string;
  path?: string;
  candidates?: Array<{ ref: string; path: string }>;
}

/**
 * Resolves refs that may contain slashes (e.g. `release/v1.0`) by selecting
 * the longest valid ref whose corresponding path exists in the repo tree.
 */
export function resolveRefAndPath(
  rawSegments: string[],
  knownRefs: string[],
  pathExistsForRef: (ref: string, relPath: string) => boolean
): RefResolution {
  if (rawSegments.length === 0) {
    return { status: "not_found" };
  }
  const refSet = new Set(knownRefs);
  const matches: Array<{ ref: string; path: string }> = [];

  for (let i = rawSegments.length; i >= 1; i--) {
    const candidateRef = rawSegments.slice(0, i).join("/");
    const candidatePath = i < rawSegments.length ? rawSegments.slice(i).join("/") : ".";
    if (refSet.has(candidateRef) && pathExistsForRef(candidateRef, candidatePath)) {
      matches.push({ ref: candidateRef, path: candidatePath });
    }
  }

  if (matches.length === 0) {
    return { status: "not_found" };
  }
  if (matches.length === 1) {
    return { status: "resolved", ref: matches[0]!.ref, path: matches[0]!.path };
  }
  // Prefer longest valid ref if strictly longer than second match, else ambiguous
  const longestLen = matches[0]!.ref.length;
  const tied = matches.filter((m) => m.ref.length === longestLen);
  if (tied.length === 1) {
    return { status: "resolved", ref: matches[0]!.ref, path: matches[0]!.path };
  }
  return { status: "ambiguous", candidates: matches };
}

export interface SnapshotFile {
  path: string;
  mode: string;
  size: number;
  sha256: string;
  content: string;
}

export interface SkillSnapshot {
  domain_id: string;
  provider: "github";
  repository_id: string;
  repository: string;
  commit: string;
  path: string;
  license_spdx: string;
  files: SnapshotFile[];
  total_bytes: number;
  truncated: boolean;
  skipped_files: Array<{ path: string; reason: string }>;
  missing_essential: string[];
  scope_id: string;
  target_key: string;
  snapshot_hash: string;
}

export interface SnapshotLimits {
  maxTotalBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  maxDepth: number;
}

export const DEFAULT_SKILL_LIMITS: SnapshotLimits = {
  maxTotalBytes: 100 * 1024 * 1024, // 100 MiB
  maxFiles: 2000,
  maxFileBytes: 10 * 1024 * 1024, // 10 MiB
  maxDepth: 30
};

const IGNORED_STATIC_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".tif", ".tiff", ".psd", ".ai", ".eps",
  ".mp4", ".mov", ".webm", ".mkv", ".avi",
  ".mp3", ".wav", ".ogg", ".m4a", ".flac",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".pdf", ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".map"
]);

const IGNORED_SKILL_PATH_SEGMENTS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".nuxt", ".astro", ".svelte-kit",
  "out", "coverage", "__pycache__", ".venv", "venv", "vendor", ".cache", ".turbo",
  ".idea", ".vscode", ".DS_Store", "Thumbs.db"
]);

const HIGH_PRIORITY_EXTS = new Set([
  ".sh", ".bash", ".zsh", ".ps1", ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".rb", ".go", ".rs", ".php", ".pl", ".lua", ".yaml", ".yml", ".toml"
]);

function isIgnoredSkillTreeEntry(relPath: string): boolean {
  if (relPath.split("/").some((seg) => IGNORED_SKILL_PATH_SEGMENTS.has(seg))) return true;
  const dot = relPath.lastIndexOf(".");
  if (dot <= relPath.lastIndexOf("/")) return false;
  return IGNORED_STATIC_MEDIA_EXTS.has(relPath.slice(dot).toLowerCase());
}

function skillFilePriority(relPath: string): number {
  const lower = relPath.toLowerCase();
  if (lower === "skill.md" || lower.endsWith("/skill.md")) return 0;
  if (/^(scripts|bin|hooks)\//.test(lower)) return 1;
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (base === "dockerfile" || base === "makefile" || base === "package.json" || base === "pyproject.toml" || base === "requirements.txt") return 1;
  const dot = lower.lastIndexOf(".");
  if (dot > lower.lastIndexOf("/") && HIGH_PRIORITY_EXTS.has(lower.slice(dot))) return 2;
  return 3;
}

export function computeScopeId(params: {
  domain_id: string;
  provider: "github";
  repository_id: string;
  kind: "skill" | "repository" | "mcp" | "plugin" | "pull_request";
  path: string;
}): string {
  const normalizedPath = normalizePosixPath(params.path);
  return hashCanonical("scope-v1", {
    domain_id: params.domain_id,
    provider: params.provider,
    repository_id: params.repository_id,
    kind: params.kind,
    path: normalizedPath
  }).slice(0, 32);
}

/**
 * Package scope_id per 03.1c & 04.2d:
 * Uses domain_id, registry, ecosystem, kind="package", and canonical_name;
 * separates version and digest from scope so version history groups under one scope.
 */
export function computePackageScopeId(params: {
  domain_id: string;
  registry: string;
  ecosystem: "npm" | "pypi" | "oci";
  canonical_name: string;
}): string {
  return hashCanonical("scope-pkg-v1", {
    domain_id: params.domain_id,
    registry: params.registry.toLowerCase(),
    ecosystem: params.ecosystem,
    kind: "package",
    canonical_name: params.canonical_name
  }).slice(0, 32);
}

export function computeTargetKey(scope_id: string, commitOrDigest: string): string {
  return hashCanonical("target-v1", { scope_id, commit: commitOrDigest }).slice(0, 32);
}

export function computeSnapshotHash(files: Array<Pick<SnapshotFile, "path" | "mode" | "size" | "sha256">>): string {
  const sorted = [...files]
    .map((f) => ({ path: f.path, mode: f.mode, size: f.size, sha256: f.sha256 }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return hashCanonical("snapshot-v1", sorted);
}

export function computeAnalysisKey(params: {
  domain_id: string;
  target_key: string;
  snapshot_hash: string;
  license_spdx: string;
  profile: string;
  policy_id: string;
  policy_version: string;
  engine_versions: Record<string, string>;
  reviewer_model_revision: string;
  prompt_version: string;
  schema_version: string;
}): string {
  return hashCanonical("analysis-v1", params);
}

export function discoverSkillPaths(treePaths: string[]): string[] {
  const skillDirs = new Set<string>();
  for (const p of treePaths) {
    const normalized = p.replace(/^\/+|\/+$/g, "");
    if (normalized === "SKILL.md") {
      skillDirs.add(".");
    } else if (normalized.endsWith("/SKILL.md")) {
      skillDirs.add(normalized.slice(0, -"/SKILL.md".length));
    }
  }
  return [...skillDirs].sort();
}

const REFERENCED_SCRIPT_RE = /(?:`|\s)(scripts\/[A-Za-z0-9._/-]+\.(?:sh|py|js|ts|mjs|bash|zsh))(?=`|\s|$)/g;

export function findMissingReferencedScripts(files: SnapshotFile[]): string[] {
  const present = new Set(files.map((f) => f.path));
  const missing = new Set<string>();
  for (const f of files) {
    if (f.path === "SKILL.md" || f.path.endsWith(".md")) {
      for (const match of f.content.matchAll(REFERENCED_SCRIPT_RE)) {
        const refPath = match[1]!;
        if (!present.has(refPath)) {
          missing.add(refPath);
        }
      }
    }
  }
  return [...missing].sort();
}

export function loadLocalSkillSnapshot(params: {
  dir: string;
  domain_id?: string;
  repository_id?: string;
  repository?: string;
  commit?: string;
  skillPath?: string;
  license_spdx?: string;
  limits?: Partial<SnapshotLimits>;
}): SkillSnapshot {
  const limits: SnapshotLimits = { ...DEFAULT_SKILL_LIMITS, ...params.limits };
  const rootDir = path.resolve(params.dir);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new SourceError("SNAPSHOT_DIR_NOT_FOUND", `Skill directory not found: ${rootDir}`);
  }

  const files: SnapshotFile[] = [];
  const skipped_files: Array<{ path: string; reason: string }> = [];
  const seenNormalized = new Set<string>();
  let totalBytes = 0;

  function walk(currentDir: string, relBase: string, depth: number): void {
    if (depth > limits.maxDepth) {
      throw new SourceError("MAX_DEPTH_EXCEEDED", `Directory depth exceeded limit of ${limits.maxDepth}`);
    }
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      const lstat = fs.lstatSync(fullPath);

      if (lstat.isSymbolicLink()) {
        throw new SourceError("SYMLINK_REJECTED", `Symlink rejected in skill snapshot: ${relPath}`);
      }
      if (!lstat.isDirectory() && !lstat.isFile()) {
        throw new SourceError("SPECIAL_FILE_REJECTED", `Special file rejected: ${relPath}`);
      }
      if (lstat.isFile() && lstat.nlink > 1) {
        throw new SourceError("HARDLINK_REJECTED", `Hardlink rejected: ${relPath}`);
      }

      const normLower = relPath.toLowerCase();
      if (seenNormalized.has(normLower)) {
        throw new SourceError("DUPLICATE_PATH_REJECTED", `Duplicate normalized path: ${relPath}`);
      }
      seenNormalized.add(normLower);

      if (lstat.isDirectory()) {
        if (entry.name === ".git") continue;
        walk(fullPath, relPath, depth + 1);
      } else {
        if (files.length >= limits.maxFiles) {
          throw new SourceError("MAX_FILES_EXCEEDED", `File count exceeded limit of ${limits.maxFiles}`);
        }
        if (lstat.size > limits.maxFileBytes) {
          throw new SourceError("MAX_FILE_SIZE_EXCEEDED", `File ${relPath} exceeds ${limits.maxFileBytes} bytes`);
        }
        totalBytes += lstat.size;
        if (totalBytes > limits.maxTotalBytes) {
          throw new SourceError("MAX_TOTAL_SIZE_EXCEEDED", `Snapshot exceeds ${limits.maxTotalBytes} bytes`);
        }
        const buf = fs.readFileSync(fullPath);
        const mode = (lstat.mode & 0o777).toString(8).padStart(4, "0");
        files.push({
          path: relPath,
          mode,
          size: buf.length,
          sha256: sha256Hex(buf),
          content: buf.toString("utf8")
        });
      }
    }
  }

  walk(rootDir, "", 0);

  const domain_id = params.domain_id ?? "public";
  const repository_id = params.repository_id ?? "0";
  const repository = params.repository ?? "local/fixture";
  const commit = params.commit ?? "0".repeat(40);
  const skillPath = normalizePosixPath(params.skillPath ?? path.basename(rootDir));
  const scope_id = computeScopeId({
    domain_id,
    provider: "github",
    repository_id,
    kind: "skill",
    path: skillPath
  });
  const target_key = computeTargetKey(scope_id, commit);
  const snapshot_hash = computeSnapshotHash(files);
  const missing_essential = findMissingReferencedScripts(files);

  return {
    domain_id,
    provider: "github",
    repository_id,
    repository,
    commit,
    path: skillPath,
    license_spdx: params.license_spdx ?? "NOASSERTION",
    files,
    total_bytes: totalBytes,
    truncated: false,
    skipped_files,
    missing_essential,
    scope_id,
    target_key,
    snapshot_hash
  };
}

export interface GitHubApiClientOptions {
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  token?: string;
  maxRequests?: number;
  timeoutMs?: number;
}

export interface GitHubResolvedTarget {
  repository_id: string;
  repository: string;
  visibility: "public" | "private";
  commit_sha: string;
  scope_path: string;
  license_spdx: string;
  snapshot_hash: string;
  kind?: "skill" | "repository";
}

interface GitHubTreeEntry {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
}

interface GitHubResponseError {
  status: number;
  message: string;
  retryAfterSeconds?: number;
}

function safeGitHubPathPart(value: string): string {
  if (!value || CONTROL_CHAR_RE.test(value) || value.includes("..") || value.includes("\\")) {
    throw new SourceError("UNSAFE_GITHUB_PATH", "Unsafe GitHub API path component");
  }
  return encodeURIComponent(value);
}

export interface PaginatedSkillChoices {
  page: number;
  page_size: number;
  total_items: number;
  total_pages: number;
  items: string[];
  quota_cost_per_skill: 1;
}

export function paginateSkillChoices(
  skills: string[],
  page = 1,
  pageSize = 5
): PaginatedSkillChoices {
  const safeSize = Math.max(1, Math.min(20, pageSize));
  const total_items = skills.length;
  const total_pages = Math.max(1, Math.ceil(total_items / safeSize));
  const safePage = Math.max(1, Math.min(total_pages, page));
  const start = (safePage - 1) * safeSize;
  return {
    page: safePage,
    page_size: safeSize,
    total_items,
    total_pages,
    items: skills.slice(start, start + safeSize),
    quota_cost_per_skill: 1
  };
}

/**
 * Read-only GitHub API adapter. It pins every snapshot to a full commit SHA and
 * fetches blobs individually, so a moving branch cannot mix files from two
 * revisions. The transport is injected for deterministic tests and offline use.
 */
export class SkillChoiceRequired extends SourceError {
  constructor(
    public readonly repository: string,
    public readonly commit: string,
    public readonly choices: string[]
  ) {
    super("SCOPE_CHOICE_REQUIRED", "Select a single skill");
  }
}

export class GitHubSourceClient {
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly token?: string;
  private readonly maxRequests: number;
  private readonly timeoutMs: number;
  private requestCount = 0;

  constructor(options: GitHubApiClientOptions = {}) {
    // Cloudflare Workers exposes fetch as a method on the global object. Keep
    // the receiver when storing the default transport, otherwise invoking it
    // later through `this.fetchImpl(...)` throws `Illegal invocation`.
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
    const parsedApi = new URL(this.apiBaseUrl);
    if (parsedApi.protocol !== "https:") {
      throw new SourceError("NON_HTTPS_API_REJECTED", "GitHub API base URL must use HTTPS");
    }
    if (parsedApi.hostname.toLowerCase() !== "api.github.com") {
      throw new SourceError("UNTRUSTED_API_HOST", "GitHub API host is not allowlisted");
    }
    this.token = options.token;
    this.maxRequests = options.maxRequests ?? 256;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  private async getJson<T>(pathAndQuery: string, deadlineMs?: number): Promise<T> {
    let targetUrl = `${this.apiBaseUrl}${pathAndQuery}`;
    for (let redirectHop = 0; redirectHop <= 3; redirectHop++) {
      if (++this.requestCount > this.maxRequests) {
        throw new SourceError("GITHUB_REQUEST_LIMIT", "GitHub API request limit exceeded");
      }
      const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : this.timeoutMs;
      if (remainingMs <= 0) {
        throw new SourceError("GITHUB_FETCH_TIMEOUT", "GitHub fetch exceeded total timeout budget");
      }

      const targetParsed = new URL(targetUrl);
      if (targetParsed.protocol !== "https:" || targetParsed.hostname.toLowerCase() !== "api.github.com") {
        throw new SourceError("GITHUB_REDIRECT_REJECTED", "GitHub API target outside HTTPS api.github.com allowlist");
      }

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const response = await Promise.race([
        this.fetchImpl(targetUrl, {
          method: "GET",
          redirect: "manual",
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "SoiRepo/1.0 (+https://soirepo.zerobin.cc)",
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {})
          }
        }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new SourceError("GITHUB_FETCH_TIMEOUT", "GitHub fetch exceeded total timeout budget")),
            remainingMs
          );
        })
      ]).finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      });

      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get("location");
        if (!loc) throw new SourceError("GITHUB_REDIRECT_REJECTED", "Redirect response missing Location header");
        const nextUrl = new URL(loc, targetUrl);
        if (nextUrl.protocol !== "https:" || nextUrl.hostname.toLowerCase() !== "api.github.com") {
          throw new SourceError("GITHUB_REDIRECT_REJECTED", "GitHub API redirected outside the HTTPS allowlist");
        }
        targetUrl = nextUrl.toString();
        continue;
      }

      if (response.redirected) {
        const redirectUrl = new URL(response.url);
        if (redirectUrl.protocol !== "https:" || redirectUrl.hostname.toLowerCase() !== "api.github.com") {
          throw new SourceError("GITHUB_REDIRECT_REJECTED", "GitHub API redirected outside the HTTPS allowlist");
        }
      }
      if (!response.ok) {
        const retry = response.headers.get("retry-after");
        let message = `GitHub API returned ${response.status}`;
        try {
          const body = (await response.json()) as { message?: string };
          if (body.message) message = body.message;
        } catch {
          // Keep status-only error
        }
        const error: GitHubResponseError = {
          status: response.status,
          message,
          ...(retry && /^\d+$/.test(retry) ? { retryAfterSeconds: Number(retry) } : {})
        };
        const code = response.status === 404 ? "GITHUB_NOT_FOUND" : response.status === 403 ? "GITHUB_FORBIDDEN_OR_RATE_LIMITED" : "GITHUB_API_ERROR";
        throw new SourceError(code, `${error.message}${error.retryAfterSeconds ? `; retry_after=${error.retryAfterSeconds}` : ""}`);
      }
      return (await response.json()) as T;
    }
    throw new SourceError("GITHUB_REDIRECT_REJECTED", "Too many GitHub API redirects");
  }

  private async resolveCommit(
    owner: string,
    repo: string,
    parsed: ParsedGitHubInput,
    defaultBranch: string,
    deadlineMs: number
  ): Promise<{ sha: string; path: string; prefetchedTree?: { truncated?: boolean; tree?: GitHubTreeEntry[] } }> {
    const segments = parsed.rawSegments;
    if (!parsed.refHint || segments.length === 0) {
      const commit = await this.getJson<{ sha?: string }>(
        `/repos/${safeGitHubPathPart(owner)}/${safeGitHubPathPart(repo)}/commits/${safeGitHubPathPart(defaultBranch)}`,
        deadlineMs
      );
      if (!commit.sha || !/^[a-f0-9]{40}$/.test(commit.sha)) throw new SourceError("GITHUB_INVALID_COMMIT", "GitHub did not return a full commit SHA");
      return { sha: commit.sha, path: parsed.pathHint ?? "." };
    }

    // Direct 40-char commit SHA support
    if (/^[a-f0-9]{40}$/.test(segments[0]!)) {
      const commitSha = segments[0]!;
      const pathPart = segments.length > 1 ? segments.slice(1).join("/") : ".";
      return { sha: commitSha, path: pathPart };
    }

    const matches: Array<{
      ref: string;
      path: string;
      sha: string;
      tree?: { truncated?: boolean; tree?: GitHubTreeEntry[] };
    }> = [];
    const treeCache = new Map<string, { truncated?: boolean; tree?: GitHubTreeEntry[] }>();

    const pathExistsInTree = async (sha: string, relPath: string): Promise<{ exists: boolean; tree: { truncated?: boolean; tree?: GitHubTreeEntry[] } }> => {
      let cached = treeCache.get(sha);
      if (!cached) {
        cached = await this.getJson<{ truncated?: boolean; tree?: GitHubTreeEntry[] }>(
          `/repos/${safeGitHubPathPart(owner)}/${safeGitHubPathPart(repo)}/git/trees/${sha}?recursive=1`,
          deadlineMs
        );
        treeCache.set(sha, cached);
      }
      if (relPath === ".") return { exists: true, tree: cached };
      const norm = normalizePosixPath(relPath);
      const exists = (cached.tree ?? []).some(
        (e) => e.path === norm || (e.path?.startsWith(`${norm}/`) ?? false)
      );
      return { exists, tree: cached };
    };

    for (let i = segments.length; i >= 1; i--) {
      const candidateRef = segments.slice(0, i).join("/");
      const candidatePath = i < segments.length ? segments.slice(i).join("/") : ".";
      for (const refKind of ["heads", "tags"] as const) {
        try {
          const ref = await this.getJson<{ object?: { sha?: string } }>(
            `/repos/${safeGitHubPathPart(owner)}/${safeGitHubPathPart(repo)}/git/ref/${refKind}/${candidateRef
              .split("/")
              .map(safeGitHubPathPart)
              .join("/")}`,
            deadlineMs
          );
          const sha = ref.object?.sha;
          if (sha && /^[a-f0-9]{40}$/.test(sha)) {
            const check = await pathExistsInTree(sha, candidatePath);
            if (check.exists) {
              matches.push({ ref: candidateRef, path: candidatePath, sha, tree: check.tree });
            }
          }
        } catch (error) {
          if (!(error instanceof SourceError) || error.code !== "GITHUB_NOT_FOUND") throw error;
        }
      }
    }
    if (matches.length === 0) throw new SourceError("GITHUB_REF_NOT_FOUND", "No matching GitHub ref with existing path for this URL");
    const longest = Math.max(...matches.map((m) => m.ref.length));
    const best = matches.filter((m) => m.ref.length === longest);
    // Deduplicate identical sha+path if a branch and tag share the same name/target
    const uniqueBest = best.filter(
      (m, idx, arr) => arr.findIndex((o) => o.sha === m.sha && o.path === m.path) === idx
    );
    if (uniqueBest.length !== 1) throw new SourceError("GITHUB_REF_AMBIGUOUS", "GitHub ref is ambiguous; pin a full commit SHA");
    return { sha: uniqueBest[0]!.sha, path: uniqueBest[0]!.path, prefetchedTree: uniqueBest[0]!.tree };
  }

  /**
   * Paginated tree walk for large monorepos (04.1c): when recursive tree returns truncated=true,
   * walks directory subtrees level-by-level up to maxEntries so coverage accounting remains explicit.
   */
  async fetchPaginatedTree(params: {
    owner: string;
    repo: string;
    commitSha: string;
    maxEntries?: number;
    deadlineMs?: number;
  }): Promise<{ entries: GitHubTreeEntry[]; truncated: boolean }> {
    const deadlineMs = params.deadlineMs ?? Date.now() + this.timeoutMs;
    const maxEntries = params.maxEntries ?? 2000;
    const rootTree = await this.getJson<{ truncated?: boolean; tree?: GitHubTreeEntry[] }>(
      `/repos/${safeGitHubPathPart(params.owner)}/${safeGitHubPathPart(params.repo)}/git/trees/${safeGitHubPathPart(params.commitSha)}?recursive=1`,
      deadlineMs
    );
    if (!rootTree.truncated) {
      return { entries: rootTree.tree ?? [], truncated: false };
    }

    // Fallback: bounded BFS walk of non-recursive subtrees with cycle detection & path normalization
    const collected: GitHubTreeEntry[] = [];
    const visitedTreeShas = new Set<string>([params.commitSha]);
    const queue: Array<{ treeSha: string; prefix: string; depth: number }> = [
      { treeSha: params.commitSha, prefix: "", depth: 0 }
    ];
    let truncated = false;
    const maxDepth = 12;
    const maxIterations = 250;
    let iterations = 0;

    while (queue.length > 0) {
      if (++iterations > maxIterations) {
        truncated = true;
        break;
      }
      const next = queue.shift()!;
      const level = await this.getJson<{ truncated?: boolean; tree?: GitHubTreeEntry[] }>(
        `/repos/${safeGitHubPathPart(params.owner)}/${safeGitHubPathPart(params.repo)}/git/trees/${safeGitHubPathPart(next.treeSha)}`,
        deadlineMs
      );
      if (level.truncated) truncated = true;
      for (const item of level.tree ?? []) {
        if (!item.path || !item.type || !item.sha) continue;
        const rawFullPath = next.prefix ? `${next.prefix}/${item.path}` : item.path;
        let fullPath: string;
        try {
          fullPath = normalizePosixPath(rawFullPath);
        } catch {
          truncated = true;
          continue;
        }
        if (item.type === "tree") {
          if (next.depth + 1 > maxDepth || visitedTreeShas.has(item.sha)) {
            truncated = true;
            continue;
          }
          visitedTreeShas.add(item.sha);
          queue.push({ treeSha: item.sha, prefix: fullPath, depth: next.depth + 1 });
        } else {
          if (collected.length >= maxEntries) {
            truncated = true;
            return { entries: collected, truncated };
          }
          collected.push({ ...item, path: fullPath });
        }
      }
    }
    return { entries: collected, truncated };
  }

  async fetchSkillSnapshot(parsed: ParsedGitHubInput, options: {
    domain_id?: string;
    limits?: Partial<SnapshotLimits>;
    contentMode?: "blobs" | "metadata";
    allowMultiSkillRoot?: boolean;
    allowRepositoryFallback?: boolean;
  } = {}): Promise<{ snapshot: SkillSnapshot; target: GitHubResolvedTarget }> {
    const deadlineMs = Date.now() + this.timeoutMs;
    const limits: SnapshotLimits = { ...DEFAULT_SKILL_LIMITS, ...options.limits };
    const metadata = await this.getJson<{
      id?: number;
      full_name?: string;
      private?: boolean;
      visibility?: string;
      default_branch?: string;
      license?: { spdx_id?: string } | null;
    }>(`/repos/${safeGitHubPathPart(parsed.owner)}/${safeGitHubPathPart(parsed.repo)}`, deadlineMs);
    if (!metadata.id || !metadata.full_name || metadata.private || metadata.visibility !== "public") {
      throw new SourceError("GITHUB_REPOSITORY_NOT_PUBLIC", "Only public GitHub repositories are supported");
    }
    const { sha: commit, path: scopePath, prefetchedTree } = await this.resolveCommit(
      parsed.owner,
      parsed.repo,
      parsed,
      metadata.default_branch ?? "main",
      deadlineMs
    );
    const tree =
      prefetchedTree ??
      (await this.getJson<{ truncated?: boolean; tree?: GitHubTreeEntry[] }>(
        `/repos/${safeGitHubPathPart(parsed.owner)}/${safeGitHubPathPart(parsed.repo)}/git/trees/${commit}?recursive=1`,
        deadlineMs
      ));
    if (tree.truncated) throw new SourceError("GITHUB_TREE_TRUNCATED", "GitHub tree was truncated and cannot provide complete coverage");
    if (!Array.isArray(tree.tree) || tree.tree.some((entry) => !entry.path || !entry.type || !entry.sha)) throw new SourceError("TREE_INVALID", "Malformed GitHub tree");
    const skillPaths = discoverSkillPaths(tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path!)).filter((dir) => scopePath === "." || dir === scopePath || dir.startsWith(`${scopePath}/`));
    let targetKind: "skill" | "repository" = "skill";
    if (skillPaths.length === 0) {
      if (!options.allowRepositoryFallback) {
        throw new SourceError("NO_SKILL", "SKILL.md missing");
      }
      targetKind = "repository";
    }
    if (targetKind === "skill" && !options.allowMultiSkillRoot && skillPaths.length > 1 && (parsed.inputKind === "repo" || !skillPaths.includes(scopePath))) throw new SkillChoiceRequired(metadata.full_name, commit, skillPaths);
    const selectedScopePath = targetKind === "repository" || options.allowMultiSkillRoot
      ? scopePath
      : skillPaths.includes(scopePath) ? scopePath : skillPaths[0]!;
    if (normalizePosixPath(selectedScopePath) !== selectedScopePath || selectedScopePath.length > 512 || /[?#]/.test(selectedScopePath)) throw new SourceError("UNSAFE_PATH", "Unsafe skill directory");
    const prefix = selectedScopePath === "." ? "" : `${normalizePosixPath(selectedScopePath)}/`;
    const entries = (tree.tree ?? []).filter((entry) => {
      if (!entry.path || !entry.type || !entry.sha) return false;
      if (prefix && !entry.path.startsWith(prefix)) return false;
      const rel = prefix ? entry.path.slice(prefix.length) : entry.path;
      return Boolean(rel);
    });
    const files: SnapshotFile[] = [];
    const skipped_files: Array<{ path: string; reason: string }> = [];
    const seenPaths = new Set<string>();
    const candidateBlobs: Array<{ normalizedRel: string; mode: string; sha: string; size?: number }> = [];
    let truncated = false;
    for (const entry of entries) {
      const rel = prefix ? entry.path!.slice(prefix.length) : entry.path!;
      if (!rel || rel.endsWith("/") || entry.type === "tree") continue;
      const normalizedRel = normalizePosixPath(rel);
      if (isIgnoredSkillTreeEntry(normalizedRel)) continue;
      if (normalizedRel.split("/").length > limits.maxDepth) {
        truncated = true;
        continue;
      }
      const seenKey = normalizedRel.toLowerCase();
      if (seenPaths.has(seenKey)) throw new SourceError("DUPLICATE_PATH_REJECTED", `Duplicate normalized path: ${normalizedRel}`);
      seenPaths.add(seenKey);
      if (entry.type !== "blob" || entry.mode === "120000") {
        skipped_files.push({ path: rel, reason: entry.type === "commit" ? "submodule" : "symlink_or_special_file" });
        continue;
      }
      if (entry.size !== undefined && entry.size > limits.maxFileBytes) {
        if (normalizedRel.toLowerCase() === "skill.md") {
          throw new SourceError("MAX_FILE_SIZE_EXCEEDED", `File ${rel} exceeds ${limits.maxFileBytes} bytes`);
        }
        truncated = true;
        continue;
      }
      candidateBlobs.push({ normalizedRel, mode: entry.mode ?? "100644", sha: entry.sha!, size: entry.size });
    }
    candidateBlobs.sort((a, b) => {
      const pa = skillFilePriority(a.normalizedRel);
      const pb = skillFilePriority(b.normalizedRel);
      if (pa !== pb) return pa - pb;
      return a.normalizedRel < b.normalizedRel ? -1 : a.normalizedRel > b.normalizedRel ? 1 : 0;
    });
    const blobsToFetch: Array<{ normalizedRel: string; mode: string; sha: string; size: number }> = [];
    let plannedBytes = 0;
    for (const item of candidateBlobs) {
      if (blobsToFetch.length >= limits.maxFiles) {
        truncated = true;
        break;
      }
      const estSize = item.size ?? 0;
      if (plannedBytes + estSize > limits.maxTotalBytes) {
        truncated = true;
        continue;
      }
      plannedBytes += estSize;
      blobsToFetch.push({ normalizedRel: item.normalizedRel, mode: item.mode, sha: item.sha, size: estSize });
    }
    let totalBytes = 0;
    if (options.contentMode === "metadata") {
      for (const item of blobsToFetch) {
        totalBytes += item.size;
        files.push({
          path: item.normalizedRel,
          mode: item.mode,
          size: item.size,
          sha256: item.sha,
          content: ""
        });
      }
    } else {
      const ownerPart = safeGitHubPathPart(parsed.owner);
      const repoPart = safeGitHubPathPart(parsed.repo);
      const BLOB_FETCH_CONCURRENCY = 16;
      for (let i = 0; i < blobsToFetch.length; i += BLOB_FETCH_CONCURRENCY) {
        const batch = blobsToFetch.slice(i, i + BLOB_FETCH_CONCURRENCY);
        const fetched = await Promise.all(
          batch.map(async (item) => {
            const blob = await this.getJson<{ encoding?: string; content?: string }>(
              `/repos/${ownerPart}/${repoPart}/git/blobs/${safeGitHubPathPart(item.sha)}`,
              deadlineMs
            );
            if (blob.encoding !== "base64" || typeof blob.content !== "string") throw new SourceError("GITHUB_BLOB_INVALID", "GitHub blob was not returned as base64");
            const bytes = Buffer.from(blob.content.replace(/\s+/g, ""), "base64");
            if (bytes.length > limits.maxFileBytes) return null;
            return {
              path: item.normalizedRel,
              mode: item.mode,
              size: bytes.length,
              sha256: sha256Hex(bytes),
              content: bytes.toString("utf8")
            } satisfies SnapshotFile;
          })
        );
        for (const file of fetched) {
          if (!file) {
            truncated = true;
            continue;
          }
          if (totalBytes + file.size > limits.maxTotalBytes) {
            truncated = true;
            continue;
          }
          totalBytes += file.size;
          files.push(file);
        }
      }
    }
    const domain_id = options.domain_id ?? "public";
    const license_spdx = metadata.license?.spdx_id && metadata.license.spdx_id !== "NOASSERTION" ? metadata.license.spdx_id : "NOASSERTION";
    const snapshot: SkillSnapshot = {
      domain_id,
      provider: "github",
      repository_id: String(metadata.id),
      repository: metadata.full_name,
      commit,
      path: normalizePosixPath(selectedScopePath),
      license_spdx,
      files,
      total_bytes: totalBytes,
      truncated,
      skipped_files,
      missing_essential: targetKind === "repository" ? [] : findMissingReferencedScripts(files),
      scope_id: computeScopeId({ domain_id, provider: "github", repository_id: String(metadata.id), kind: targetKind, path: normalizePosixPath(selectedScopePath) }),
      target_key: "",
      snapshot_hash: computeSnapshotHash(files)
    };
    snapshot.target_key = computeTargetKey(snapshot.scope_id, commit);
    return {
      snapshot,
      target: {
        repository_id: String(metadata.id),
        repository: metadata.full_name,
        visibility: "public",
        commit_sha: commit,
        scope_path: snapshot.path,
        license_spdx,
        snapshot_hash: snapshot.snapshot_hash,
        kind: targetKind
      }
    };
  }
}
