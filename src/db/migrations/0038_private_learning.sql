-- Only completed private interactive replies receive a query key. The original
-- reply_to_message_id lets us count repeated attempts at one turn only once.
ALTER TABLE messages
  ADD COLUMN private_query_key text,
  ADD COLUMN read_plan jsonb;
CREATE INDEX messages_private_query_idx
  ON messages (private_query_key, conversation_id, created_at DESC)
  WHERE private_query_key IS NOT NULL;
