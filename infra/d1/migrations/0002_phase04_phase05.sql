-- SoiRepo Phase 04 & Phase 05 Additive Operational Ledger Migration
-- Strictly additive: preserves all Phase 01-03 tables and data.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  domain_id TEXT PRIMARY KEY,
  org_slug TEXT NOT NULL UNIQUE,
  github_installation_id TEXT NOT NULL,
  allowed_repos_json TEXT NOT NULL,
  oidc_issuer TEXT NOT NULL,
  rbac_policy_json TEXT NOT NULL,
  quota_daily_reviews INTEGER NOT NULL DEFAULT 10,
  retention_days INTEGER NOT NULL DEFAULT 30,
  private_scan_enabled INTEGER NOT NULL DEFAULT 0 CHECK (private_scan_enabled IN (0, 1)),
  billing_enabled INTEGER NOT NULL DEFAULT 0 CHECK (billing_enabled IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watches (
  watch_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  prefs_json TEXT NOT NULL,
  has_app_webhook INTEGER NOT NULL DEFAULT 0 CHECK (has_app_webhook IN (0, 1)),
  last_known_sha TEXT,
  last_etag TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'unwatched', 'revoked', 'stopped_private', 'stopped_takedown')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (domain_id, actor_key, scope_id)
);
CREATE INDEX IF NOT EXISTS idx_watches_active_scope ON watches(domain_id, scope_id) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS videos (
  domain_id TEXT NOT NULL,
  video_key TEXT NOT NULL,
  report_id TEXT NOT NULL,
  report_revision INTEGER NOT NULL DEFAULT 1,
  language TEXT NOT NULL CHECK (language IN ('vi', 'en')),
  aspect_ratio TEXT NOT NULL CHECK (aspect_ratio IN ('9:16', '16:9')),
  renderer TEXT NOT NULL CHECK (renderer IN ('lumreels', 'explainer-video')),
  storage_driver TEXT,
  storage_key TEXT,
  video_url TEXT,
  sha256 TEXT,
  provenance_id TEXT,
  state TEXT NOT NULL CHECK (state IN (
    'none', 'requested', 'rights_check', 'scripting', 'rendering', 'qa', 'published', 'held', 'failed', 'withdrawn'
  )),
  reason_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (domain_id, video_key)
);
CREATE INDEX IF NOT EXISTS idx_videos_report ON videos(domain_id, report_id, state);

CREATE TABLE IF NOT EXISTS media_rights (
  media_rights_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  video_key TEXT NOT NULL,
  report_id TEXT NOT NULL,
  rights_decision_json TEXT NOT NULL,
  asset_manifest_json TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
  checked_at TEXT NOT NULL
);
