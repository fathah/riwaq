-- A set has one owner and no edit API. Changing a reference answer starts a
-- new series so a score always refers to exactly the same approved examples.
CREATE TABLE evaluation_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  cases jsonb NOT NULL CHECK (jsonb_typeof(cases) = 'array' AND jsonb_array_length(cases) BETWEEN 1 AND 10),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX evaluation_sets_agent ON evaluation_sets(agent_id, created_at DESC, id DESC);

CREATE TABLE evaluation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id uuid NOT NULL REFERENCES evaluation_sets(id) ON DELETE CASCADE,
  provider text NOT NULL,
  model text NOT NULL,
  status text NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
  total integer NOT NULL CHECK (total BETWEEN 1 AND 10),
  passed integer NOT NULL CHECK (passed BETWEEN 0 AND total),
  score double precision GENERATED ALWAYS AS (
    CASE WHEN status = 'completed' THEN passed::double precision / total END
  ) STORED,
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  usage_estimated boolean NOT NULL,
  results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'array' AND jsonb_array_length(results) = total),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX evaluation_runs_set ON evaluation_runs(set_id, created_at DESC, id DESC);
