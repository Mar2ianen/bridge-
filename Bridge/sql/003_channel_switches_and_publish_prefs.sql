CREATE TABLE IF NOT EXISTS channel_switches (
  platform TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(platform, channel_id)
);

CREATE TABLE IF NOT EXISTS publish_target_preferences (
  actor_id TEXT NOT NULL,
  origin_platform TEXT NOT NULL,
  origin_channel_id TEXT NOT NULL,
  targets TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(actor_id, origin_platform, origin_channel_id)
);
