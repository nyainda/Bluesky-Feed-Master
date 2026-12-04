-- 0002_follower_snapshots.sql
CREATE TABLE IF NOT EXISTS follower_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  followers_count INTEGER NOT NULL,
  follows_count INTEGER NOT NULL,
  posts_count INTEGER NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
