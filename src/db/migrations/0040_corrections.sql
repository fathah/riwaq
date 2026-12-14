-- The latest explicit decision for a private question wins, including clears.
-- Keep its ordering on the message so losing a source cannot revive an older
-- correction. Customer identity follows the conversation during user merges.
CREATE SEQUENCE private_feedback_order;
ALTER TABLE messages ADD COLUMN private_feedback_revision bigint;
CREATE INDEX messages_private_feedback_idx
  ON messages(private_query_key, private_feedback_revision DESC)
  WHERE private_feedback_revision IS NOT NULL;

CREATE TABLE answer_corrections (
  message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  content text NOT NULL CHECK (char_length(btrim(content)) BETWEEN 1 AND 2000),
  -- Null means explicitly supplied customer text. A quote is removed entirely
  -- when its source is deleted or replaced, never converted to customer text.
  chunk_id uuid REFERENCES chunks(id) ON DELETE CASCADE,
  CHECK (chunk_id IS NULL OR char_length(content) <= 800)
);
CREATE INDEX answer_corrections_source ON answer_corrections(chunk_id) WHERE chunk_id IS NOT NULL;
