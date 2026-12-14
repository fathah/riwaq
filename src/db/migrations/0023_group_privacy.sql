-- Stop all older API/worker replicas before applying this migration. Previously
-- generated group answers may contain personal memory. Keep the original input,
-- but discard every undelivered/partly delivered group answer so retries use the
-- new group privacy policy. Already delivered messages cannot be recalled here.
UPDATE channel_events event
SET response_text = NULL, sent_part_count = 0, status = 'pending', last_error = NULL
FROM agent_channels channel
WHERE channel.id = event.channel_id
  AND channel.provider = 'telegram'
  AND event.status <> 'processed'
  AND event.payload->'message'->'chat'->>'type' IN ('group', 'supergroup', 'channel');
