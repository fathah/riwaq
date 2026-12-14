-- Read-only workflows use the schedule's retry budget, including explicit
-- operator retries. Preserve the three-attempt cap for every other API call.
ALTER TABLE api_tool_runs
  ADD COLUMN scheduled_read boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT api_tool_runs_attempts_check,
  ADD CONSTRAINT api_tool_runs_attempts_check
    CHECK (attempts >= 0 AND (attempts <= 3 OR scheduled_read));
