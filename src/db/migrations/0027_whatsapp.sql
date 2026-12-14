ALTER TABLE agent_channels DROP CONSTRAINT agent_channels_provider_check;
ALTER TABLE agent_channels ADD CONSTRAINT agent_channels_provider_check
  CHECK (provider IN ('telegram', 'whatsapp'));

-- Renewed claims fence duplicate workers, including stalled BullMQ attempts.
ALTER TABLE channel_events ADD COLUMN dispatch_lease_token uuid;
ALTER TABLE channel_events ADD COLUMN dispatch_lease_until timestamptz;

CREATE INDEX idx_whatsapp_private_sender_window ON channel_events
  (channel_id, (payload->>'senderId'), ((payload->>'timestamp')::numeric) DESC)
  WHERE payload->>'kind' = 'whatsapp_message' AND payload->>'visibility' = 'private'
    AND payload->>'timestamp' ~ '^[0-9]{1,12}$';
