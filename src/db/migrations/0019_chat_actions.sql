-- Explicit turn linkage prevents feedback from associating an answer with a
-- concurrently submitted question. Interrupted answers cannot become knowledge.
ALTER TABLE messages ADD COLUMN reply_to_message_id uuid REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN completed boolean NOT NULL DEFAULT true;
ALTER TABLE messages ADD COLUMN actions jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE messages ADD COLUMN usage_estimated boolean NOT NULL DEFAULT false;
CREATE INDEX idx_messages_reply_to ON messages(reply_to_message_id);
ALTER TABLE end_users ADD COLUMN timezone text;

-- Persist the learning payload alongside its completed answer so Redis outages
-- and process restarts cannot silently drop accepted turns. Never contains keys.
CREATE TABLE learning_jobs (
  message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  leased_until timestamptz,
  lease_token uuid,
  completed_at timestamptz,
  last_error text
);
CREATE INDEX idx_learning_jobs_due ON learning_jobs(next_attempt_at) WHERE completed_at IS NULL;
