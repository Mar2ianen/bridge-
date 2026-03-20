CREATE INDEX IF NOT EXISTS idx_event_dedup_created_at
  ON event_dedup(created_at);

CREATE INDEX IF NOT EXISTS idx_publish_requests_status_created
  ON publish_requests(status, created_at);

CREATE INDEX IF NOT EXISTS idx_delete_requests_status_created
  ON delete_requests(status, created_at);
