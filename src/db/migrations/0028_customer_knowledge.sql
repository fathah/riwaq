ALTER TABLE knowledge_bases ADD COLUMN end_user_id text;
ALTER TABLE knowledge_bases DROP CONSTRAINT chk_kb_private_owner;
ALTER TABLE knowledge_bases ADD CONSTRAINT chk_kb_private_owner CHECK (
  (is_default AND agent_id IS NOT NULL AND end_user_id IS NULL)
  OR (NOT is_default AND agent_id IS NULL AND end_user_id IS NULL)
  OR (NOT is_default AND agent_id IS NOT NULL AND end_user_id IS NOT NULL)
);
ALTER TABLE knowledge_bases ADD CONSTRAINT fk_kb_customer_org
  FOREIGN KEY (org_id, end_user_id) REFERENCES end_users(org_id, id)
  ON DELETE CASCADE;
ALTER TABLE knowledge_bases ADD CONSTRAINT chk_kb_customer_id
  CHECK (end_user_id IS NULL OR char_length(end_user_id) BETWEEN 1 AND 500);

DROP INDEX uq_kb_owner_agent;
CREATE UNIQUE INDEX uq_kb_owner_agent ON knowledge_bases(agent_id) WHERE is_default;
CREATE INDEX idx_kb_customer_scope ON knowledge_bases(org_id, agent_id, end_user_id)
  WHERE end_user_id IS NOT NULL;

-- A linked customer KB can never become a second agent's source through legacy
-- association APIs, and customer data cannot be relabelled as shared knowledge.
CREATE OR REPLACE FUNCTION enforce_private_kb_link() RETURNS trigger AS $$
DECLARE kb_owner uuid;
BEGIN
  SELECT agent_id INTO kb_owner FROM knowledge_bases WHERE id = NEW.knowledge_base_id;
  IF kb_owner IS NOT NULL AND kb_owner IS DISTINCT FROM NEW.agent_id THEN
    RAISE EXCEPTION 'private knowledge base % may only be linked to its owner agent', NEW.knowledge_base_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_private_kb_mutation() RETURNS trigger AS $$
BEGIN
  IF (NEW.is_default AND (NEW.agent_id IS NULL OR NEW.end_user_id IS NOT NULL))
    OR (NOT NEW.is_default AND ((NEW.agent_id IS NULL) <> (NEW.end_user_id IS NULL))) THEN
    RAISE EXCEPTION 'knowledge base private/owner state is invalid' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.end_user_id IS NOT NULL AND (
    NEW.end_user_id IS NULL OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.is_default
  ) THEN
    RAISE EXCEPTION 'customer knowledge cannot be converted to shared or another agent scope'
      USING ERRCODE = 'check_violation';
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

DROP TRIGGER trg_enforce_private_kb_mutation ON knowledge_bases;
CREATE TRIGGER trg_enforce_private_kb_mutation
  BEFORE UPDATE OF agent_id, is_default, org_id, end_user_id ON knowledge_bases
  FOR EACH ROW EXECUTE FUNCTION enforce_private_kb_mutation();
