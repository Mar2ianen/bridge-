CREATE TABLE IF NOT EXISTS message_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_platform TEXT NOT NULL,
  source_channel_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  target_platform TEXT NOT NULL,
  target_channel_id TEXT NOT NULL,
  target_message_id TEXT NOT NULL,
  last_synced_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_platform, source_channel_id, source_message_id, target_platform)
);

CREATE TABLE IF NOT EXISTS delete_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_platform TEXT NOT NULL,
  origin_channel_id TEXT NOT NULL,
  origin_message_id TEXT NOT NULL,
  origin_actor_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS event_dedup (
  event_key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
