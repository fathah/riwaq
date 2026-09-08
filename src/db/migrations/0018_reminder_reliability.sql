-- Separate occurrence identity from retry timing, and recover abandoned claims.
ALTER TABLE reminders
  ADD COLUMN timezone text NOT NULL DEFAULT 'UTC',
  ADD COLUMN scheduled_for timestamptz,
  ADD COLUMN claim_until timestamptz,
  ADD COLUMN claim_token uuid,
  ADD COLUMN pending_message text,
  ADD COLUMN idempotency_key text,
  ADD COLUMN source_turn_id text;

UPDATE reminders SET scheduled_for = CASE WHEN attempt_count > 0 THEN due_at ELSE next_fire_at END;
ALTER TABLE reminders ALTER COLUMN scheduled_for SET NOT NULL;
ALTER TABLE reminders DROP CONSTRAINT reminders_source_check;
ALTER TABLE reminders ADD CONSTRAINT reminders_source_check CHECK (source IN ('api', 'auto', 'tool'));
-- Keys are SHA-256 hashes of caller key + organization/agent/user scope.
CREATE UNIQUE INDEX uq_reminders_idempotency ON reminders(idempotency_key);
CREATE INDEX idx_reminders_abandoned ON reminders(status, claim_until);

ALTER TABLE reminder_deliveries
  ADD COLUMN occurrence_id text,
  ADD COLUMN scheduled_for timestamptz,
  ADD COLUMN transport text;
CREATE UNIQUE INDEX uq_reminder_occurrence_success ON reminder_deliveries(occurrence_id) WHERE status = 'ok';
