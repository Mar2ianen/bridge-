CREATE TABLE IF NOT EXISTS bridges (
  bridge_code TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bridge_resources (
  bridge_code TEXT NOT NULL,
  platform TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  filter_mode TEXT NOT NULL DEFAULT 'all' CHECK(filter_mode IN ('all','text','media','links')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(bridge_code, platform),
  FOREIGN KEY(bridge_code) REFERENCES bridges(bridge_code) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_bridge_resources_lookup
  ON bridge_resources(platform, channel_id);
