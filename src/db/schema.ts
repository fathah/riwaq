import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  bigint,
  real,
  jsonb,
  timestamp,
  vector,
  primaryKey,
  uniqueIndex,
  index,
  foreignKey,
} from 'drizzle-orm/pg-core'
import { env } from '../env'

// Embedding dimension — comes from EMBEDDING_DIM and must match the embedding
// model. Locked into the columns at first migration; changing it requires a
// re-embed. Never mix dimensions in one DB.
export const EMBEDDING_DIM = env.EMBEDDING_DIM

export const systemSettings = pgTable('system_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  singleton: boolean('singleton').notNull().default(true).unique(),
  revision: integer('revision').notNull().default(0),
  overrides: jsonb('overrides').$type<Record<string, string | number | boolean>>().notNull().default({}),
  providerKeys: text('provider_keys'),
})

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  // Auth: only a SHA-256 hash of the API key is stored (never the raw key). The
  // prefix is a non-secret display aid ("riwaq_1a2b…"). Raw key shown once, at creation.
  apiKeyHash: text('api_key_hash').notNull().unique(),
  apiKeyPrefix: text('api_key_prefix'),
  // Per-org LLM overrides. Each is nullable → falls back to the .env default.
  llmProvider: text('llm_provider'), // 'anthropic' | 'openai'
  llmBaseUrl: text('llm_base_url'), // OpenAI-compatible base URL
  llmApiKey: text('llm_api_key'), // key for the org's chosen provider/endpoint
  llmApiKeyEncrypted: boolean('llm_api_key_encrypted').notNull().default(false),
  llmModel: text('llm_model'),
  // Self-learning: auto-promote a learned answer once this many DISTINCT end users
  // endorse it. 0 = operator approval only.
  learnedAutoPromoteThreshold: integer('learned_auto_promote_threshold').notNull().default(0),
  // Webhook the reminder scheduler posts fired reminders to (signed with the secret).
  webhookUrl: text('webhook_url'),
  webhookSecret: text('webhook_secret'),
  webhookSecretEncrypted: boolean('webhook_secret_encrypted').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// Organization-owned canonical users. `id` is deliberately supplied by the
// business (customer UUID, CRM id, etc.) so existing user databases can connect
// without maintaining a second opaque identifier.
export const endUsers = pgTable(
  'end_users',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    displayName: text('display_name'),
    timezone: text('timezone'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
)

// Many platform identities can resolve to one canonical organization user.
// Namespace distinguishes multiple stores/accounts using the same provider.
export const endUserIdentities = pgTable(
  'end_user_identities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    endUserId: text('end_user_id').notNull(),
    provider: text('provider').notNull(),
    namespace: text('namespace').notNull().default('default'),
    externalUserId: text('external_user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.endUserId], foreignColumns: [endUsers.orgId, endUsers.id] }).onDelete('cascade'),
    uniqueIndex('uq_end_user_platform_identity').on(t.orgId, t.provider, t.namespace, t.externalUserId),
    index('idx_end_user_identities_user').on(t.orgId, t.endUserId),
  ],
)

export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  systemPrompt: text('system_prompt').notNull().default(''),
  disabledCapabilities: text('disabled_capabilities').array().notNull().default([]),
  // Optional per-agent overrides of the org's LLM config. Null → inherit from org/.env.
  provider: text('provider'), // 'anthropic' | 'openai'
  model: text('model'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const knowledgeBases = pgTable('knowledge_bases', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  // true = the private KB auto-created for a single agent.
  isDefault: boolean('is_default').notNull().default(false),
  // Required owner of an agent KB, optional origin of a customer collection.
  agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'cascade' }),
  // Customer collections follow the canonical organization customer.
  endUserId: text('end_user_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// M:N link between agents and the KBs they can read. `orgId` is carried and
// tied to both sides by composite FKs (see 0004), so a cross-org link is
// impossible at the database level, not just discouraged by route guards.
export const agentKnowledgeBases = pgTable(
  'agent_knowledge_bases',
  {
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    knowledgeBaseId: uuid('knowledge_base_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.knowledgeBaseId] })],
)

export const documents = pgTable('documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  knowledgeBaseId: uuid('knowledge_base_id')
    .notNull()
    .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  source: text('source').notNull().default('text'), // 'file' | 'text'
  status: text('status').notNull().default('processing'), // processing | ready | error
  // Logical characters reserved while source/indexing is pending, then indexed.
  storageChars: integer('storage_chars').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const chunks = pgTable('chunks', {
  id: uuid('id').primaryKey().defaultRandom(),
  documentId: uuid('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  // Scoped to a KB, NOT to an agent — agents reach chunks via agent_knowledge_bases.
  knowledgeBaseId: uuid('knowledge_base_id')
    .notNull()
    .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIM }).notNull(),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  endUserId: text('end_user_id').notNull(),
  visibility: text('visibility').notNull().default('private'),
  summary: text('summary'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // user | assistant
  content: text('content').notNull(),
  usedChunkIds: uuid('used_chunk_ids').array().notNull().default([]),
  feedback: text('feedback'), // null | up | down
  replyToMessageId: uuid('reply_to_message_id'),
  completed: boolean('completed').notNull().default(true),
  actions: jsonb('actions').notNull().default([]),
  usageEstimated: boolean('usage_estimated').notNull().default(false),
  reminderExtractionPlan: jsonb('reminder_extraction_plan'),
  memoryExtracted: boolean('memory_extracted').notNull().default(false),
  privateQueryKey: text('private_query_key'),
  readPlan: jsonb('read_plan'),
  routing: jsonb('routing'),
  tokens: integer('tokens').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// Reusable inbound/outbound messaging connections. Telegram is the first
// provider; future adapters (WhatsApp, Messenger, etc.) attach to the same agent
// and canonical chat pipeline without adding provider-specific columns.
export const agentChannels = pgTable(
  'agent_channels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    agentId: uuid('agent_id').notNull(),
    provider: text('provider').notNull(), // telegram | whatsapp | ...
    displayName: text('display_name').notNull(),
    externalId: text('external_id').notNull(),
    externalUsername: text('external_username'),
    credential: text('credential').notNull(),
    credentialEncrypted: boolean('credential_encrypted').notNull().default(false),
    // Legacy webhook installs populated this value. Polling-only connections do
    // not need an inbound secret, so new rows leave it null.
    webhookSecretHash: text('webhook_secret_hash'),
    status: text('status').notNull().default('connecting'), // connecting | active | error
    lastError: text('last_error'),
    lastReceivedAt: timestamp('last_received_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_agent_channels_agent_provider').on(t.agentId, t.provider),
    uniqueIndex('uq_agent_channels_provider_external').on(t.provider, t.externalId),
    index('idx_agent_channels_org').on(t.orgId),
  ],
)

// Maps a provider chat/user pair to one canonical Riwaq conversation. Including
// the external user prevents participants in a group chat from sharing history.
export const channelSessions = pgTable(
  'channel_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => agentChannels.id, { onDelete: 'cascade' }),
    externalChatId: text('external_chat_id').notNull(),
    externalUserId: text('external_user_id').notNull(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    // Number of user turns assigned to the current conversation. Keeping this
    // counter on the hot session row avoids a COUNT(messages) query per message.
    turnCount: integer('turn_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_channel_sessions_identity').on(t.channelId, t.externalChatId, t.externalUserId),
    uniqueIndex('uq_channel_sessions_conversation').on(t.conversationId),
  ],
)

// Telegram updates may be replayed after reconnects. Provider event IDs make
// intake idempotent; responseText + sentPartCount let a retried worker resume delivery
// without running the agent twice or repeating already-sent message parts.
export const channelEvents = pgTable(
  'channel_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => agentChannels.id, { onDelete: 'cascade' }),
    providerEventId: text('provider_event_id').notNull(),
    senderIdentityId: uuid('sender_identity_id'),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('pending'), // pending | processing | responding | processed | error
    responseText: text('response_text'),
    sentPartCount: integer('sent_part_count').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('uq_channel_events_provider_id').on(t.channelId, t.providerEventId),
    index('idx_channel_events_status').on(t.status, t.createdAt),
  ],
)

export const memories = pgTable('memories', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'cascade' }),
  endUserId: text('end_user_id'), // nullable: agent-wide vs per-end-user fact
  fact: text('fact').notNull(),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIM }).notNull(),
  sourceCreatedAt: timestamp('source_created_at', { withTimezone: true, mode: 'string' }),
  sourceMessageId: uuid('source_message_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('idx_memories_agent_user').on(t.agentId, t.endUserId),
  foreignKey({ columns: [t.orgId, t.endUserId], foreignColumns: [endUsers.orgId, endUsers.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.agentId, t.orgId], foreignColumns: [agents.id, agents.orgId] }).onDelete('cascade'),
])

export const topics = pgTable('topics', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  centroid: vector('centroid', { dimensions: EMBEDDING_DIM }).notNull(),
  count: integer('count').notNull().default(0),
  lastSeen: timestamp('last_seen', { withTimezone: true }).notNull().defaultNow(),
})

export const questionLogs = pgTable('question_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  messageId: uuid('message_id')
    .notNull()
    .references(() => messages.id, { onDelete: 'cascade' }),
  topicId: uuid('topic_id').references(() => topics.id, { onDelete: 'set null' }),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIM }).notNull(),
  // Best retrieval similarity at answer time — low ⇒ a likely knowledge gap.
  topSimilarity: real('top_similarity').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// Private review candidates. Question similarity plus answer equality groups
// endorsements; only explicitly reviewed text may enter the agent's knowledge.
export const learnedAnswers = pgTable('learned_answers', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  question: text('question').notNull(),
  answer: text('answer').notNull(),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIM }).notNull(),
  status: text('status').notNull().default('pending'), // pending | publishing | approved | rejected
  distinctUserCount: integer('distinct_user_count').notNull().default(0),
  promotedDocumentId: uuid('promoted_document_id').references(() => documents.id, { onDelete: 'set null' }),
  publishedQuestion: text('published_question'),
  publishedAnswer: text('published_answer'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  publicationAttempts: integer('publication_attempts').notNull().default(0),
  publicationError: text('publication_error'),
  publicationRetryAt: timestamp('publication_retry_at', { withTimezone: true }),
  publicationLeaseUntil: timestamp('publication_lease_until', { withTimezone: true }),
  publicationClaimId: uuid('publication_claim_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// One endorsement per (candidate, end user). The composite PK is what makes
// distinctUserCount trustworthy: a single user cannot vote twice.
export const learnedAnswerVotes = pgTable(
  'learned_answer_votes',
  {
    learnedAnswerId: uuid('learned_answer_id')
      .notNull()
      .references(() => learnedAnswers.id, { onDelete: 'cascade' }),
    endUserId: text('end_user_id').notNull(),
    sourceMessageIds: jsonb('source_message_ids').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.learnedAnswerId, t.endUserId] })],
)

// User-scoped memory mutations invalidate older queued and in-flight extraction.
// This tombstone survives forgetting every fact so stale jobs cannot restore it.
export const memoryState = pgTable('customer_memory_state', {
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  endUserId: text('end_user_id').notNull(),
  revision: integer('revision').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.endUserId] })])

// nextFireAt controls retries; scheduledFor identifies the actual occurrence.
// Claims expire after crashes. Delivery uses an org webhook or private Telegram.
export const reminders = pgTable('reminders', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  endUserId: text('end_user_id'),
  title: text('title').notNull(),
  message: text('message'), // static body, OR
  prompt: text('prompt'), // agent composes at fire time
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  timezone: text('timezone').notNull().default('UTC'),
  recurrence: text('recurrence'), // null | daily | weekly | monthly | yearly
  status: text('status').notNull().default('scheduled'),
  source: text('source').notNull().default('api'), // api | auto | tool
  nextFireAt: timestamp('next_fire_at', { withTimezone: true }).notNull(),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
  claimUntil: timestamp('claim_until', { withTimezone: true }),
  claimToken: uuid('claim_token'),
  pendingMessage: text('pending_message'),
  idempotencyKey: text('idempotency_key').unique(),
  sourceTurnId: text('source_turn_id'),
  attemptCount: integer('attempt_count').notNull().default(0),
  fireCount: integer('fire_count').notNull().default(0),
  lastFiredAt: timestamp('last_fired_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const reminderDeliveries = pgTable('reminder_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  reminderId: uuid('reminder_id')
    .notNull()
    .references(() => reminders.id, { onDelete: 'cascade' }),
  status: text('status').notNull(), // ok | failed | skipped
  responseCode: integer('response_code'),
  error: text('error'),
  message: text('message'),
  occurrenceId: text('occurrence_id'),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
  transport: text('transport'), // webhook | telegram
  firedAt: timestamp('fired_at', { withTimezone: true }).notNull().defaultNow(),
})

export const organizationUsage = pgTable('organization_usage', {
  orgId: uuid('org_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  // bigint (mode: number) so lifetime counters can't overflow int4 mid-turn.
  chatRequests: bigint('chat_requests', { mode: 'number' }).notNull().default(0),
  inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
  outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
  estimatedCostMicros: bigint('estimated_cost_micros', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
