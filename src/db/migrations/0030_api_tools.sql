CREATE TABLE integration_secrets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 name text NOT NULL, value text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT uq_integration_secrets_org_name UNIQUE(org_id,name), CONSTRAINT uq_integration_secrets_id_org UNIQUE(id,org_id)
);
CREATE TABLE api_tools (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 agent_id uuid NOT NULL, name text NOT NULL, description text NOT NULL, method text NOT NULL CHECK(method IN ('GET','POST','PUT','PATCH','DELETE')),
 url text NOT NULL, parameters jsonb NOT NULL, secret_id uuid, auth_header text NOT NULL DEFAULT 'Authorization', auth_scheme text NOT NULL DEFAULT 'bearer',
 allow_scheduled boolean NOT NULL DEFAULT false, enabled boolean NOT NULL DEFAULT true, idempotency_header text NOT NULL DEFAULT 'Idempotency-Key',
 data_scope text NOT NULL DEFAULT 'customer' CHECK(data_scope IN ('customer','public')), deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), CONSTRAINT uq_api_tools_agent_name UNIQUE(agent_id,name), CONSTRAINT uq_api_tools_id_org_agent UNIQUE(id,org_id,agent_id),
 FOREIGN KEY(agent_id,org_id) REFERENCES agents(id,org_id) ON DELETE CASCADE,
 FOREIGN KEY(secret_id,org_id) REFERENCES integration_secrets(id,org_id) ON DELETE RESTRICT
);
CREATE TABLE api_tool_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 agent_id uuid NOT NULL, end_user_id text NOT NULL, tool_id uuid NOT NULL, key text NOT NULL, argument_hash text NOT NULL,
 configuration_hash text NOT NULL DEFAULT '', parameters jsonb NOT NULL DEFAULT '{}', confirmation_turn_id text,
 conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
 lease_token uuid, leased_until timestamptz, attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 resolved_at timestamptz, resolved_by text CHECK(resolved_by IS NULL OR resolved_by='operator'), operator_resolution jsonb,
 status text NOT NULL CHECK(status IN ('confirmation','processing','completed')), result jsonb, created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT uq_api_tool_run_key UNIQUE(org_id,agent_id,end_user_id,key),
 FOREIGN KEY(tool_id,org_id,agent_id) REFERENCES api_tools(id,org_id,agent_id) ON DELETE CASCADE,
 FOREIGN KEY(org_id,end_user_id) REFERENCES end_users(org_id,id) ON DELETE CASCADE
);
CREATE INDEX idx_api_tool_confirmation ON api_tool_runs(agent_id,end_user_id,created_at DESC) WHERE status='confirmation';
