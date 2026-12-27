-- SoiRepo Phase 01–05 & R3–R4 Local Hardening Additive Migration
-- Strictly non-destructive: preserves existing 0001 and 0002 tables and rows.
PRAGMA foreign_keys = OFF;

-- 04.2d: Expand targets.kind CHECK constraint to support full TargetV1 discriminated union
CREATE TABLE IF NOT EXISTS targets_v2 (
  domain_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('skill', 'repository', 'mcp', 'plugin', 'pull_request', 'package')),
  scope_path TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  base_commit TEXT,
  package_digest TEXT,
  license_state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, target_key)
);

INSERT OR IGNORE INTO targets_v2 (
  domain_id, target_key, scope_id, repository_id, repository, kind, scope_path, commit_sha, license_state, created_at
)
SELECT
  domain_id, target_key, scope_id, repository_id, repository, kind, scope_path, commit_sha, license_state, created_at
FROM targets;

DROP TABLE targets;
ALTER TABLE targets_v2 RENAME TO targets;

PRAGMA foreign_keys = ON;

-- 01.4e: Persistent AI budget ledger with separate review and video sub-budgets
CREATE TABLE IF NOT EXISTS budget_buckets (
  utc_day TEXT NOT NULL,
  provider TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('review', 'video')),
  held_microusd INTEGER NOT NULL DEFAULT 0,
  spent_microusd INTEGER NOT NULL DEFAULT 0,
  ceiling_microusd INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (utc_day, provider, bucket)
);

CREATE TABLE IF NOT EXISTS budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  utc_day TEXT NOT NULL,
  provider TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('review', 'video')),
  model TEXT NOT NULL,
  held_microusd INTEGER NOT NULL,
  spent_microusd INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)),
  unknown_usage_timeout INTEGER NOT NULL DEFAULT 0 CHECK (unknown_usage_timeout IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 02.3a: Transient failure 5-minute cooldown & structural failure markers
CREATE TABLE IF NOT EXISTS failure_cooldowns (
  domain_id TEXT NOT NULL,
  analysis_key TEXT NOT NULL,
  error_kind TEXT NOT NULL CHECK (error_kind IN ('transient', 'structural')),
  reason_code TEXT NOT NULL,
  cooldown_until TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, analysis_key)
);

-- 02.3b: Sequential multi-skill selection plans
CREATE TABLE IF NOT EXISTS multi_skill_plans (
  plan_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  selected_paths_json TEXT NOT NULL,
  next_index INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('active', 'completed', 'canceled', 'quota_paused')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 02.3e: Durable rate limits & pseudonym key rotation dual-read mapping
CREATE TABLE IF NOT EXISTS rate_limits (
  scope_key TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('actor_burst', 'group_active', 'source_queue', 'invalid_cooldown', 'cache_lookup')),
  counter INTEGER NOT NULL DEFAULT 0,
  window_start_ms INTEGER NOT NULL,
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS actor_key_aliases (
  domain_id TEXT NOT NULL,
  primary_actor_key TEXT NOT NULL,
  legacy_actor_key TEXT NOT NULL,
  rotated_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, primary_actor_key, legacy_actor_key)
);

-- 03.1f: Publication audit logs (no sensitive payload)
CREATE TABLE IF NOT EXISTS publication_logs (
  log_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  release_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  git_sha TEXT,
  recorded_at TEXT NOT NULL
);

-- 05.3e: Independent video link delivery retry queue
CREATE TABLE IF NOT EXISTS video_deliveries (
  delivery_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  video_key TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  chat_ref TEXT NOT NULL,
  video_url TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'retry_wait', 'failed', 'withdrawn')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- R4c & R4d: Appeals, corrections, owner verification, and takedown tickets
CREATE TABLE IF NOT EXISTS tickets (
  ticket_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  report_id TEXT,
  scope_id TEXT,
  repository TEXT,
  ticket_type TEXT NOT NULL CHECK (ticket_type IN ('false_positive', 'rescan', 'copyright', 'takedown', 'owner_verification', 'appeal', 'data_leak')),
  state TEXT NOT NULL CHECK (state IN ('received', 'triage', 'restricted', 'reviewed', 'corrected', 'withdrawn', 'reinstated', 'closed')),
  actor_ref TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_ref TEXT,
  owner_challenge_token TEXT,
  owner_verified INTEGER NOT NULL DEFAULT 0 CHECK (owner_verified IN (0, 1)),
  first_reviewer TEXT,
  second_reviewer TEXT,
  decision_note TEXT,
  sla_due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_state_sla ON tickets(state, sla_due_at);
