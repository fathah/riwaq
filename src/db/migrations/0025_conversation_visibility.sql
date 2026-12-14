-- Delivery context is part of conversation ownership. Group adapters must not
-- resume private history, even for the same canonical customer.
ALTER TABLE conversations ADD COLUMN visibility text NOT NULL DEFAULT 'private';
ALTER TABLE conversations ADD CONSTRAINT chk_conversations_visibility
  CHECK (visibility IN ('private', 'group'));
