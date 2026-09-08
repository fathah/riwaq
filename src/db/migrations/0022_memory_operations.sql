-- Tool memory mutations and their operation outcome commit together. A process
-- death before the outer tool journal is updated must not replay the mutation.
CREATE TABLE memory_operations (
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  end_user_id text NOT NULL,
  operation_key text NOT NULL,
  result jsonb,
  revision integer NOT NULL CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, end_user_id, operation_key)
);
