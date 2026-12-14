-- A link survives an explicit customer merge, but disconnecting and linking the
-- same external ID again creates a new one. Keep this UUID even after unlinking
-- so retrying an old event cannot send cached replies to a different customer.
-- Legacy events without a binding must prove the link predates intake.
ALTER TABLE channel_events ADD COLUMN sender_identity_id uuid;
