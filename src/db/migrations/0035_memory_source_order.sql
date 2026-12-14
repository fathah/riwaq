-- Preserve the user turn's ordering even if its conversation is later deleted.
-- Existing facts and explicit edits use their update time as a conservative floor.
ALTER TABLE memories
  ADD COLUMN source_created_at timestamptz,
  ADD COLUMN source_message_id uuid,
  ADD CONSTRAINT memories_source_pair CHECK ((source_created_at IS NULL) = (source_message_id IS NULL));

-- Extraction is committed with the facts, including a successful empty result.
-- Other steps of the same learning job may still need to retry.
ALTER TABLE messages ADD COLUMN memory_extracted boolean NOT NULL DEFAULT false;
