-- Reconciliation walks unfinished events chronologically across all statuses.
CREATE INDEX idx_channel_events_unfinished_cursor
  ON channel_events (created_at, id)
  WHERE status <> 'processed';
