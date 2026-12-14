CREATE TABLE scheduled_workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  end_user_id text NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
  timezone text NOT NULL CHECK (char_length(timezone) BETWEEN 1 AND 100),
  cron_expression text,
  run_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled', 'error')),
  next_run_at timestamptz NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  lease_token uuid,
  leased_until timestamptz,
  last_error text,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agent_id, org_id) REFERENCES agents(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, end_user_id) REFERENCES end_users(org_id, id) ON DELETE CASCADE,
  CONSTRAINT chk_schedule_kind CHECK ((cron_expression IS NULL) <> (run_at IS NULL)),
  CONSTRAINT chk_schedule_lease CHECK ((lease_token IS NULL) = (leased_until IS NULL))
);
CREATE UNIQUE INDEX uq_scheduled_workflow_idempotency ON scheduled_workflows(idempotency_key);
CREATE INDEX idx_scheduled_workflows_owner ON scheduled_workflows(org_id, agent_id, end_user_id);
CREATE INDEX idx_scheduled_workflows_due ON scheduled_workflows(status, next_attempt_at);

CREATE TABLE scheduled_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL REFERENCES scheduled_workflows(id) ON DELETE CASCADE,
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'generated', 'completed', 'error', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  response_text text CHECK (response_text IS NULL OR char_length(response_text) BETWEEN 1 AND 4000),
  delivery_reminder_id uuid REFERENCES reminders(id) ON DELETE SET NULL,
  last_error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT uq_scheduled_run_occurrence UNIQUE (schedule_id, scheduled_for)
);
