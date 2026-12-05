-- 0006_multitenancy_oauth_and_algo.sql — Multi-tenancy, scoped API/MCP tokens, OAuth 2.1 PKCE, VIP unfollow whitelist, and algorithm V3 metadata

-- 0. Bring existing V1/V2 tables up to the V3 schema before creating tenant indexes.
-- Existing rows are preserved and assigned to the legacy "default" workspace.
ALTER TABLE feeds ADD COLUMN ranking_mode TEXT NOT NULL DEFAULT 'balanced';
ALTER TABLE feeds ADD COLUMN filter_config_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE feeds ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE keywords ADD COLUMN kind TEXT NOT NULL DEFAULT 'include';

ALTER TABLE indexed_posts ADD COLUMN langs TEXT NOT NULL DEFAULT '';
ALTER TABLE indexed_posts ADD COLUMN has_media INTEGER NOT NULL DEFAULT 0;
ALTER TABLE indexed_posts ADD COLUMN has_alt_text INTEGER NOT NULL DEFAULT 0;
ALTER TABLE indexed_posts ADD COLUMN is_reply INTEGER NOT NULL DEFAULT 0;
ALTER TABLE indexed_posts ADD COLUMN link_domains TEXT NOT NULL DEFAULT '';
ALTER TABLE indexed_posts ADD COLUMN word_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE indexed_posts ADD COLUMN hashtag_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE indexed_posts ADD COLUMN root_uri TEXT;

ALTER TABLE feed_ranked_posts ADD COLUMN author_did TEXT;
ALTER TABLE feed_ranked_posts ADD COLUMN score_breakdown_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE scheduled_posts ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE syndication_platforms ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';

-- 1. Multi-tenant accounts & encrypted Bluesky credential vault
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  email TEXT UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  plan TEXT NOT NULL DEFAULT 'free',
  bsky_handle TEXT,
  bsky_did TEXT,
  bsky_app_password_enc TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO tenants (id, slug, display_name, role, plan, is_active)
VALUES ('default', 'owner', 'Workspace Owner', 'owner', 'pro', 1);

-- 2. Browser user sessions
CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_tenant ON user_sessions (tenant_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at);

-- 3. Scoped Personal & MCP Access Tokens (ff_tok_... / ff_oauth_...)
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '["mcp:use","feeds:read","feeds:write","posts:write"]',
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant ON api_tokens (tenant_id);
CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens (token_hash);

-- 4. OAuth 2.1 Clients & PKCE Authorization Codes (RFC 9728 / RFC 8414 / RFC 7591 / RFC 8707)
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  is_public INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  resource TEXT,
  scopes_json TEXT NOT NULL DEFAULT '["mcp:use"]',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 5. VIP / Never-Unfollow Whitelist
CREATE TABLE IF NOT EXISTS auto_unfollow_whitelist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  did TEXT NOT NULL,
  handle TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT 'vip',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, did)
);
CREATE INDEX IF NOT EXISTS idx_whitelist_tenant ON auto_unfollow_whitelist (tenant_id);

-- 6. Clean indexes on tenant-scoped entities
CREATE INDEX IF NOT EXISTS idx_feeds_tenant ON feeds (tenant_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_posts_tenant ON scheduled_posts (tenant_id);
