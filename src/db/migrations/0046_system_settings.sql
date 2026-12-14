-- A single revision for compare-and-swap edits across dashboard sessions.
CREATE TABLE system_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  singleton boolean NOT NULL DEFAULT true UNIQUE CHECK (singleton),
  revision integer NOT NULL DEFAULT 0,
  overrides jsonb NOT NULL DEFAULT '{}',
  provider_keys text
);
INSERT INTO system_settings DEFAULT VALUES;
