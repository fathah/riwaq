-- Historical uploads could be marked ready even when extraction produced
-- nothing. Leave their records intact so operators can replace the files.
UPDATE documents d SET status = 'error'
WHERE d.status = 'ready'
  AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id);

-- The FK on promoted_document_id uses ON DELETE SET NULL. Revoke the worker's
-- claim in that same update, including when a document disappears mid-publish.
-- Preserve the private candidate and votes. Publishing again needs fresh review.
CREATE FUNCTION reset_deleted_publication() RETURNS trigger AS $$
BEGIN
  NEW.status := 'pending';
  NEW.published_question := NULL;
  NEW.published_answer := NULL;
  NEW.reviewed_at := NULL;
  NEW.publication_claim_id := NULL;
  NEW.publication_lease_until := NULL;
  NEW.publication_retry_at := NULL;
  NEW.publication_attempts := 0;
  NEW.publication_error := 'The published document is unavailable. Review the answer before sharing it again.';
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reset_deleted_publication
  BEFORE UPDATE OF promoted_document_id ON learned_answers
  FOR EACH ROW WHEN (NEW.promoted_document_id IS NULL AND NEW.status IN ('publishing', 'approved'))
  EXECUTE FUNCTION reset_deleted_publication();

-- Apply the same transition to orphaned publications from older releases.
UPDATE learned_answers SET promoted_document_id = NULL
WHERE (promoted_document_id IS NULL AND status IN ('publishing', 'approved'))
   OR (status = 'approved' AND promoted_document_id IN (
     SELECT d.id FROM documents d WHERE d.status = 'error'
       AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id)
   ));

ALTER TABLE learned_answers ADD CONSTRAINT learned_publication_requires_document
  CHECK (status NOT IN ('publishing', 'approved') OR promoted_document_id IS NOT NULL);
