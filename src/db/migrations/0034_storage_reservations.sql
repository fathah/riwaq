ALTER TABLE documents ADD COLUMN storage_chars integer NOT NULL DEFAULT 0 CHECK (storage_chars >= 0);

-- Match JavaScript string.length (UTF-16 units), including supplementary Unicode.
-- Pending encrypted recovery material cannot be decrypted safely in SQL. Its
-- byte length is a conservative bound until the worker clears the source.
UPDATE documents document SET storage_chars = greatest(
  coalesce((SELECT sum(length(chunk.content) + length(regexp_replace(chunk.content,
    '[^' || chr(65536) || '-' || chr(1114111) || ']', '', 'g')))
    FROM chunks chunk WHERE chunk.document_id = document.id), 0),
  coalesce((SELECT octet_length(job.source_text) FROM ingestion_jobs job
    WHERE job.document_id = document.id AND job.completed_at IS NULL), 0)
);
