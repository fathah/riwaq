-- Save model-issued actions before executing them. A channel job retried after a
-- crash replays the original calls/results, not newly invented arguments.
CREATE TABLE agent_tool_runs (
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  end_user_id text NOT NULL,
  request_key text NOT NULL,
  round integer NOT NULL,
  position integer NOT NULL,
  call_id text NOT NULL,
  name text NOT NULL,
  arguments text NOT NULL,
  assistant_text text NOT NULL DEFAULT '',
  memory_revision integer,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, end_user_id, request_key, position)
);
CREATE TABLE agent_tool_requests (
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  end_user_id text NOT NULL,
  request_key text NOT NULL,
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (agent_id, end_user_id, request_key)
);
