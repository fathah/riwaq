-- Accepted source text survives Redis loss and process restarts. Successful
-- indexing clears recovery material while retaining minimal operator metadata.
CREATE TABLE ingestion_jobs (
  document_id uuid PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  knowledge_base_id uuid NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  source_text text,
  source_encrypted boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  leased_until timestamptz,
  lease_token uuid,
  last_error text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (document_id, knowledge_base_id) REFERENCES documents(id, knowledge_base_id) ON DELETE CASCADE,
  CHECK ((completed_at IS NULL AND source_text IS NOT NULL) OR (completed_at IS NOT NULL AND source_text IS NULL)),
  CHECK (source_text IS NULL OR octet_length(source_text) <= 28000000)
);
CREATE INDEX idx_ingestion_jobs_due ON ingestion_jobs(next_attempt_at, created_at)
  WHERE completed_at IS NULL;
