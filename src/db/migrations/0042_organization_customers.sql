-- The same customer ID can occur in many businesses. Personal facts belong
-- to (organization, customer). agent_id is optional provenance for those facts,
-- and remains the required owner of an agent-wide fact.
ALTER TABLE memories ADD COLUMN org_id uuid, ALTER COLUMN agent_id DROP NOT NULL;
UPDATE memories m SET org_id = a.org_id FROM agents a WHERE a.id = m.agent_id;
INSERT INTO end_users (org_id, id)
  SELECT DISTINCT org_id, end_user_id FROM memories WHERE end_user_id IS NOT NULL
  ON CONFLICT DO NOTHING;
ALTER TABLE memories
  ALTER COLUMN org_id SET NOT NULL,
  ADD CONSTRAINT memory_owner_required CHECK (agent_id IS NOT NULL OR end_user_id IS NOT NULL),
  ADD CONSTRAINT memory_org FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  ADD CONSTRAINT memory_origin FOREIGN KEY (agent_id, org_id) REFERENCES agents(id, org_id) ON DELETE CASCADE,
  ADD CONSTRAINT memory_customer FOREIGN KEY (org_id, end_user_id) REFERENCES end_users(org_id, id) ON DELETE CASCADE;
CREATE INDEX memories_customer ON memories(org_id, end_user_id, updated_at DESC, id DESC)
  WHERE end_user_id IS NOT NULL;
CREATE INDEX kb_org_customer ON knowledge_bases(org_id, end_user_id) WHERE end_user_id IS NOT NULL;
CREATE INDEX agents_directory ON agents(org_id, created_at DESC, id DESC);

-- Support older agent-based inserts. The composite FK checks a supplied org.
CREATE FUNCTION set_memory_owner() RETURNS trigger AS $$
BEGIN
  IF NEW.org_id IS NULL THEN
    SELECT org_id INTO NEW.org_id FROM agents WHERE id = NEW.agent_id;
    IF NEW.end_user_id IS NOT NULL THEN
      INSERT INTO end_users(org_id,id) VALUES (NEW.org_id, NEW.end_user_id) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER set_memory_owner BEFORE INSERT ON memories FOR EACH ROW EXECUTE FUNCTION set_memory_owner();

-- A single revision lock serializes edits and fences stale learning across all
-- agents. Keep the old per-agent counters for auditing the cutover. Do not
-- cascade the new counters on a customer merge or forget.
CREATE TABLE customer_memory_state (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  end_user_id text NOT NULL,
  revision integer NOT NULL DEFAULT 0 CHECK(revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(org_id, end_user_id)
);
INSERT INTO customer_memory_state(org_id, end_user_id, revision, updated_at)
  SELECT a.org_id, s.end_user_id, max(s.revision), max(s.updated_at)
  FROM memory_state s JOIN agents a ON a.id = s.agent_id
  GROUP BY a.org_id, s.end_user_id;

-- A pending job may be current for its own agent even if another agent had
-- more edits. Rebase only current jobs. A superseded job stays below the
-- new revision and cannot undo an earlier correction or forget.
UPDATE learning_jobs j
SET payload = jsonb_set(j.payload, '{memoryRevision}', to_jsonb(c.revision))
FROM memory_state s
JOIN agents a ON a.id = s.agent_id
JOIN customer_memory_state c ON c.org_id = a.org_id AND c.end_user_id = s.end_user_id
WHERE j.completed_at IS NULL AND s.revision < c.revision
  AND j.payload->>'orgId' = a.org_id::text AND j.payload->>'agentId' = a.id::text
  AND j.payload->>'endUserId' = s.end_user_id AND j.payload->'memoryRevision' = to_jsonb(s.revision);

-- The customer constraint still applies when the originating agent is gone.
ALTER TABLE knowledge_bases DROP CONSTRAINT chk_kb_private_owner;
ALTER TABLE knowledge_bases ADD CONSTRAINT chk_kb_private_owner CHECK (
  (is_default AND agent_id IS NOT NULL AND end_user_id IS NULL)
  OR (NOT is_default AND (agent_id IS NULL OR end_user_id IS NOT NULL))
);
CREATE OR REPLACE FUNCTION enforce_private_kb_mutation() RETURNS trigger AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.is_default IS DISTINCT FROM OLD.is_default
    OR (OLD.is_default AND NEW.agent_id IS DISTINCT FROM OLD.agent_id)
    OR (OLD.end_user_id IS NULL) IS DISTINCT FROM (NEW.end_user_id IS NULL) OR
    (OLD.end_user_id IS NOT NULL AND (NEW.end_user_id IS NULL OR NEW.is_default
      OR (NEW.agent_id IS NOT NULL AND NEW.agent_id IS DISTINCT FROM OLD.agent_id))) THEN
    RAISE EXCEPTION 'knowledge ownership cannot be reassigned' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.agent_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM agent_knowledge_bases
    WHERE knowledge_base_id = NEW.id AND agent_id IS DISTINCT FROM NEW.agent_id
  ) THEN
    RAISE EXCEPTION 'private knowledge ownership change would invalidate existing links'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Legacy association rows are for business collections only.
CREATE OR REPLACE FUNCTION enforce_private_kb_link() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM knowledge_bases kb WHERE kb.id = NEW.knowledge_base_id
      AND (kb.end_user_id IS NOT NULL OR (kb.is_default AND kb.agent_id IS DISTINCT FROM NEW.agent_id))
  ) THEN
    RAISE EXCEPTION 'invalid private knowledge association' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Detach customer data before the agent-specific foreign keys cascade. The
-- agent's own KB, conversations, tools and instructions keep their old lifecycle.
CREATE FUNCTION preserve_customer_data() RETURNS trigger AS $$
BEGIN
  UPDATE memories SET agent_id = NULL WHERE agent_id = OLD.id AND end_user_id IS NOT NULL;
  UPDATE knowledge_bases SET agent_id = NULL WHERE agent_id = OLD.id AND end_user_id IS NOT NULL;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER preserve_customer_data BEFORE DELETE ON agents
  FOR EACH ROW EXECUTE FUNCTION preserve_customer_data();

-- An agent carries its own chats and workflows. Never move them to a new org.
CREATE FUNCTION prevent_org_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'cannot change organization' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER immutable_agent_org BEFORE UPDATE OF org_id ON agents
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id) EXECUTE FUNCTION prevent_org_change();
CREATE TRIGGER immutable_memory_org BEFORE UPDATE OF org_id ON memories
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id) EXECUTE FUNCTION prevent_org_change();
ALTER TABLE reminders ADD CONSTRAINT reminder_agent_org
  FOREIGN KEY(agent_id, org_id) REFERENCES agents(id, org_id) ON DELETE CASCADE;
ALTER TABLE learned_answers ADD CONSTRAINT learned_answer_agent_org
  FOREIGN KEY(agent_id, org_id) REFERENCES agents(id, org_id) ON DELETE CASCADE;
