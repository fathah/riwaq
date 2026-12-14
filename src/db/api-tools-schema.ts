import { pgTable, uuid, text, boolean, integer, jsonb, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, agents, conversations } from './schema'

export const integrationSecrets = pgTable('integration_secrets', {
  id: uuid('id').primaryKey().defaultRandom(), orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  name: text('name').notNull(), value: text('value').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('uq_integration_secrets_org_name').on(t.orgId, t.name)])

export const apiTools = pgTable('api_tools', {
  id: uuid('id').primaryKey().defaultRandom(), orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }), name: text('name').notNull(), description: text('description').notNull(),
  method: text('method').notNull(), url: text('url').notNull(), parameters: jsonb('parameters').notNull(),
  secretId: uuid('secret_id').references(() => integrationSecrets.id, { onDelete: 'restrict' }), authHeader: text('auth_header').notNull().default('Authorization'),
  authScheme: text('auth_scheme').notNull().default('bearer'), allowScheduled: boolean('allow_scheduled').notNull().default(false),
  enabled: boolean('enabled').notNull().default(true), idempotencyHeader: text('idempotency_header').notNull().default('Idempotency-Key'),
  dataScope: text('data_scope').notNull().default('customer'), deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('uq_api_tools_agent_name').on(t.agentId, t.name)])

export const apiToolRuns = pgTable('api_tool_runs', {
  id: uuid('id').primaryKey().defaultRandom(), orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }), endUserId: text('end_user_id').notNull(),
  toolId: uuid('tool_id').notNull().references(() => apiTools.id, { onDelete: 'cascade' }), key: text('key').notNull(), argumentHash: text('argument_hash').notNull(),
  configurationHash: text('configuration_hash').notNull().default(''), parameters: jsonb('parameters').notNull().default({}),
  conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
  confirmationTurnId: text('confirmation_turn_id'), leaseToken: uuid('lease_token'), leasedUntil: timestamp('leased_until', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  scheduledRead: boolean('scheduled_read').notNull().default(false),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }), resolvedBy: text('resolved_by'), operatorResolution: jsonb('operator_resolution'),
  status: text('status').notNull(), result: jsonb('result'), createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('uq_api_tool_run_key').on(t.orgId, t.agentId, t.endUserId, t.key)])
