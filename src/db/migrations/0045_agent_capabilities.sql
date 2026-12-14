-- Store only opt-outs. Existing agents and newly introduced tools default to enabled.
ALTER TABLE agents ADD COLUMN disabled_capabilities text[] NOT NULL DEFAULT '{}';
