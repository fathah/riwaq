-- A durable tombstone fences background learning captured before a user/operator
-- correction or forget request, including when every remembered fact was deleted.
CREATE TABLE memory_state (
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  end_user_id text NOT NULL,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, end_user_id)
);
