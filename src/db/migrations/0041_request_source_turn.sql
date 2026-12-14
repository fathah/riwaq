-- Bind retries to the original user message. Retain the UUID after deletion
-- so a missing source fails the ownership check instead of allowing the saved
-- actions to be attached to a new conversation. Legacy requests start unbound.
ALTER TABLE agent_tool_requests ADD COLUMN source_turn_id uuid;
