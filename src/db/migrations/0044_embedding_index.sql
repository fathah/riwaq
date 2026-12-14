-- Legacy embeddings have no recorded model. Mark a Qwen index only after a
-- complete rebuild or when starting with an empty database.
CREATE TABLE embedding_index_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  model text NOT NULL,
  dimensions integer NOT NULL
);
