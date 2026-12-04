-- 0005_optimize_and_v2.sql — Eliminate full-table scans, normalize tags, and add ATProto v2 + D1 budget tables

-- 1. Critical indexes on existing indexed_posts & operational queues
CREATE INDEX IF NOT EXISTS idx_indexed_posts_uri ON indexed_posts (uri);
CREATE INDEX IF NOT EXISTS idx_indexed_posts_indexed_at ON indexed_posts (indexed_at DESC);
CREATE INDEX IF NOT EXISTS idx_indexed_posts_author ON indexed_posts (author);
CREATE INDEX IF NOT EXISTS idx_keywords_feed_id ON keywords (feed_id);
CREATE INDEX IF NOT EXISTS idx_auto_follow_log_status ON auto_follow_log (follow_back_status, followed_at);
CREATE INDEX IF NOT EXISTS idx_unfollow_queue_status ON unfollow_scheduled_queue (status, queued_at);
CREATE INDEX IF NOT EXISTS idx_auto_follow_queue_status ON auto_follow_queue (status, queued_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_posts_status_at ON scheduled_posts (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_amplification_queue_status_at ON amplification_queue (status, amplify_at);

-- 2. Normalized post_tags join table (eliminates LIKE '%tag%' and instr(algo_tags) full scans)
CREATE TABLE IF NOT EXISTS post_tags (
  uri TEXT NOT NULL,
  tag TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (uri, tag)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_post_tags_tag_indexed ON post_tags (tag, indexed_at DESC);

-- 3. Cached per-feed counts & freshness (eliminates N+1 COUNT(*) on /api/feeds and /stats/*)
CREATE TABLE IF NOT EXISTS feed_stats_cache (
  feed_id INTEGER PRIMARY KEY,
  record_name TEXT NOT NULL,
  post_count INTEGER NOT NULL DEFAULT 0,
  posts_last_1h INTEGER NOT NULL DEFAULT 0,
  posts_last_24h INTEGER NOT NULL DEFAULT 0,
  last_indexed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 4. ATProto sendInteractions feedback table
CREATE TABLE IF NOT EXISTS feed_interactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_uri TEXT NOT NULL,
  item_uri TEXT NOT NULL,
  event TEXT NOT NULL,
  feed_context TEXT,
  req_id TEXT,
  actor_did TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_feed_interactions_item ON feed_interactions (item_uri);
CREATE INDEX IF NOT EXISTS idx_feed_interactions_feed_created ON feed_interactions (feed_uri, created_at DESC);

-- 5. Daily D1 row read/write observability table
CREATE TABLE IF NOT EXISTS d1_budget_daily (
  day TEXT PRIMARY KEY,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  queries INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
