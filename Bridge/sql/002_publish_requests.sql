CREATE TABLE IF NOT EXISTS publish_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_platform TEXT NOT NULL,
  origin_channel_id TEXT NOT NULL,
  origin_message_id TEXT NOT NULL,
  origin_actor_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
