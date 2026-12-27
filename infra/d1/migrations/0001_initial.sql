-- SoiRepo Operational Ledger (Cloudflare D1 / SQLite compatible)
-- All timestamps are UTC ISO-8601 strings. All tables partitioned by domain_id.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS actors (
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  key_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (domain_id, actor_key)
);

CREATE TABLE IF NOT EXISTS consents (
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('review', 'video', 'watch', 'public_report')),
  version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (domain_id, actor_key, purpose),
  FOREIGN KEY (domain_id, actor_key) REFERENCES actors(domain_id, actor_key)
);

CREATE TABLE IF NOT EXISTS contacts (
  contact_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  key_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  purged_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_contacts_expiry ON contacts(expires_at) WHERE purged_at IS NULL;

CREATE TABLE IF NOT EXISTS deletion_tombstones (
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (domain_id, actor_key)
);

CREATE TABLE IF NOT EXISTS inbox (
  domain_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  received_at TEXT NOT NULL,
  request_id TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('choice', 'cache_hit', 'joined', 'reserved', 'denied')),
  response_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, channel, event_id)
);

CREATE TABLE IF NOT EXISTS targets (
  domain_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('skill')),
  scope_path TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  license_state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, target_key)
);

CREATE TABLE IF NOT EXISTS snapshots (
  domain_id TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  target_key TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, snapshot_hash)
);

CREATE TABLE IF NOT EXISTS works (
  work_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  analysis_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('skill_scan', 'ai_review', 'publish', 'video_render')),
  state TEXT NOT NULL CHECK (state IN (
    'queued', 'running', 'retry_wait', 'validating', 'ready', 'held', 'rejected', 'failed', 'canceled', 'delivered'
  )),
  priority INTEGER NOT NULL DEFAULT 1,
  initiator_actor_key TEXT NOT NULL,
  due_at TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_owner TEXT,
  lease_token TEXT,
  lease_until TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  held_since TEXT,
  result_report_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Only one active leader work per (domain_id, dedup_key); completed/failed/canceled allow fresh runs
CREATE UNIQUE INDEX IF NOT EXISTS idx_works_active_dedup
  ON works(domain_id, dedup_key)
  WHERE state IN ('queued', 'running', 'retry_wait', 'validating');

CREATE INDEX IF NOT EXISTS idx_works_state_due ON works(state, due_at);

CREATE TABLE IF NOT EXISTS subscriptions (
  subscription_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  is_initiator INTEGER NOT NULL DEFAULT 0,
  delivery_ref TEXT,
  focus TEXT NOT NULL DEFAULT 'summary' CHECK (focus IN ('network', 'secrets', 'filesystem', 'license', 'self_host', 'summary')),
  request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'delivered', 'canceled', 'purged')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (work_id) REFERENCES works(work_id)
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_work ON subscriptions(work_id, state);

CREATE TABLE IF NOT EXISTS quota_events (
  reservation_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  utc_day TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('review', 'video')),
  work_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'consumed', 'refunded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (work_id, bucket),
  FOREIGN KEY (work_id) REFERENCES works(work_id)
);
CREATE INDEX IF NOT EXISTS idx_quota_actor_day ON quota_events(domain_id, actor_key, utc_day, bucket, status);

CREATE TABLE IF NOT EXISTS budgets (
  utc_day TEXT NOT NULL,
  provider TEXT NOT NULL,
  held_microusd INTEGER NOT NULL DEFAULT 0,
  spent_microusd INTEGER NOT NULL DEFAULT 0,
  ceiling_microusd INTEGER NOT NULL,
  PRIMARY KEY (utc_day, provider)
);

CREATE TABLE IF NOT EXISTS outbox (
  event_key TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  generation INTEGER NOT NULL,
  due_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  consumer_acked_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(delivered_at, due_at);

CREATE TABLE IF NOT EXISTS reports (
  report_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  analysis_key TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  verdict TEXT NOT NULL,
  is_complete INTEGER NOT NULL CHECK (is_complete IN (0, 1)),
  is_canonical INTEGER NOT NULL DEFAULT 0 CHECK (is_canonical IN (0, 1)),
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'held', 'suppressed')),
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_canonical
  ON reports(domain_id, analysis_key)
  WHERE is_canonical = 1 AND is_complete = 1;

CREATE TABLE IF NOT EXISTS publications (
  publication_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  release_id TEXT,
  git_sha TEXT,
  payload_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'published', 'conflict', 'withdrawn')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS suppressions (
  suppression_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('scope', 'report', 'repository')),
  target_value TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  recorded_at TEXT NOT NULL,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_suppressions_active ON suppressions(domain_id, target_type, target_value) WHERE active = 1;

CREATE TABLE IF NOT EXISTS audit_events (
  audit_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  actor_ref TEXT,
  action TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason_code TEXT,
  recorded_at TEXT NOT NULL
);
