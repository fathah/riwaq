import { pgTable, uuid, text, integer, timestamp, foreignKey, index, uniqueIndex } from 'drizzle-orm/pg-core'
import { agents, endUsers, conversations, messages, reminders } from './schema'

export const scheduledWorkflows = pgTable('scheduled_workflows', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull(),
  agentId: uuid('agent_id').notNull(),
  endUserId: text('end_user_id').notNull(),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  timezone: text('timezone').notNull(),
  cronExpression: text('cron_expression'),
  runAt: timestamp('run_at', { withTimezone: true }),
  status: text('status').notNull().default('active'),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull(),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  leaseToken: uuid('lease_token'),
  leasedUntil: timestamp('leased_until', { withTimezone: true }),
  lastError: text('last_error'),
  idempotencyKey: text('idempotency_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.agentId, t.orgId], foreignColumns: [agents.id, agents.orgId] }).onDelete('cascade'),
  foreignKey({ columns: [t.orgId, t.endUserId], foreignColumns: [endUsers.orgId, endUsers.id] }).onDelete('cascade'),
  uniqueIndex('uq_scheduled_workflow_idempotency').on(t.idempotencyKey),
  index('idx_scheduled_workflows_owner').on(t.orgId, t.agentId, t.endUserId),
  index('idx_scheduled_workflows_due').on(t.status, t.nextAttemptAt),
])

export const scheduledRuns = pgTable('scheduled_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  scheduleId: uuid('schedule_id').notNull().references(() => scheduledWorkflows.id, { onDelete: 'cascade' }),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
  status: text('status').notNull().default('running'),
  attempts: integer('attempts').notNull().default(0),
  conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
  messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
  responseText: text('response_text'),
  deliveryReminderId: uuid('delivery_reminder_id').references(() => reminders.id, { onDelete: 'set null' }),
  lastError: text('last_error'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, t => [uniqueIndex('uq_scheduled_run_occurrence').on(t.scheduleId, t.scheduledFor)])
