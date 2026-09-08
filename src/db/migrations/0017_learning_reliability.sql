-- Endorsements are private review signals, never authorization to publish a
-- conversation answer to all users. Existing approvals lack recorded review of
-- sanitized text and are quarantined for review without deleting their records.
ALTER TABLE learned_answers DROP CONSTRAINT IF EXISTS learned_answers_status_check;
ALTER TABLE learned_answers ADD CONSTRAINT learned_answers_status_check
  CHECK (status IN ('pending', 'publishing', 'approved', 'rejected'));
ALTER TABLE learned_answers
  ADD COLUMN published_question text,
  ADD COLUMN published_answer text,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN publication_attempts integer NOT NULL DEFAULT 0 CHECK (publication_attempts >= 0),
  ADD COLUMN publication_error text,
  ADD COLUMN publication_retry_at timestamptz,
  ADD COLUMN publication_lease_until timestamptz,
  ADD COLUMN publication_claim_id uuid;
ALTER TABLE learned_answer_votes ADD COLUMN source_message_ids jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(source_message_ids) = 'array');

UPDATE documents SET status = 'error'
WHERE id IN (SELECT promoted_document_id FROM learned_answers WHERE status = 'approved');
UPDATE learned_answers
SET status = 'pending', updated_at = now(),
    publication_error = 'Legacy publication requires review before it can be shared again.'
WHERE status = 'approved';

-- The publishing row is a durable outbox containing everything needed after a
-- crash, including the reviewed content. Expiring claims permit recovery without
-- relying on Redis or an in-process promise surviving a restart.
CREATE INDEX idx_learned_answers_publication_due
ON learned_answers(publication_retry_at) WHERE status = 'publishing';
ALTER TABLE learned_answers ADD CONSTRAINT learned_answers_review_required
CHECK (status NOT IN ('publishing', 'approved') OR
  (published_question IS NOT NULL AND published_answer IS NOT NULL AND reviewed_at IS NOT NULL));
