-- Freeze passive reminder extraction before creating schedules. Worker retries
-- reuse the original plan even if the model would now infer different dates.
ALTER TABLE messages ADD COLUMN reminder_extraction_plan jsonb;
ALTER TABLE messages ADD CONSTRAINT chk_messages_reminder_extraction_plan
  CHECK (reminder_extraction_plan IS NULL OR jsonb_typeof(reminder_extraction_plan) = 'object');
