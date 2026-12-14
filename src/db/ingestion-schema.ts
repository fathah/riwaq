import { boolean, foreignKey, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { documents, knowledgeBases } from './schema'

/** Source is temporary encrypted recovery material, cleared after indexing. */
export const ingestionJobs = pgTable('ingestion_jobs', {
  documentId: uuid('document_id').primaryKey().references(() => documents.id, { onDelete: 'cascade' }),
  knowledgeBaseId: uuid('knowledge_base_id').notNull().references(() => knowledgeBases.id, { onDelete: 'cascade' }),
  sourceText: text('source_text'),
  sourceEncrypted: boolean('source_encrypted').notNull().default(false),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  leasedUntil: timestamp('leased_until', { withTimezone: true }),
  leaseToken: uuid('lease_token'),
  lastError: text('last_error'),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [foreignKey({ columns: [table.documentId, table.knowledgeBaseId], foreignColumns: [documents.id, documents.knowledgeBaseId] }).onDelete('cascade')])
