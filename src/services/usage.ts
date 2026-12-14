import { and, count, eq, ne, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, chunks, documents, knowledgeBases, organizations, organizationUsage } from '../db/schema'
import { env } from '../env'

export class QuotaExceededError extends Error { readonly status = 429 }

export async function assertChatQuota(orgId: string): Promise<void> {
  if (env.ORG_MAX_TOTAL_TOKENS === 0 && env.ORG_MAX_ESTIMATED_COST_MICROS === 0) return
  const [usage] = await db.select().from(organizationUsage).where(eq(organizationUsage.orgId, orgId)).limit(1)
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)
  if (env.ORG_MAX_TOTAL_TOKENS > 0 && tokens >= env.ORG_MAX_TOTAL_TOKENS)
    throw new QuotaExceededError('organization token quota exceeded')
  if (env.ORG_MAX_ESTIMATED_COST_MICROS > 0 && (usage?.estimatedCostMicros ?? 0) >= env.ORG_MAX_ESTIMATED_COST_MICROS)
    throw new QuotaExceededError('organization spend quota exceeded')
}

export async function recordChatUsage(orgId: string, inputTokens: number, outputTokens: number, executor: Pick<typeof db, 'insert'> = db): Promise<void> {
  return recordModelUsage(orgId, inputTokens, outputTokens, 1, executor)
}

/** Learning, answer checks and evaluations use token budgets without adding chat turns. */
export async function recordBackgroundUsage(orgId: string, inputTokens: number, outputTokens: number): Promise<void> {
  return recordModelUsage(orgId, inputTokens, outputTokens, 0, db)
}

async function recordModelUsage(orgId: string, inputTokens: number, outputTokens: number, chatRequests: number, executor: Pick<typeof db, 'insert'>): Promise<void> {
  const cost = Math.ceil(
    (inputTokens * env.COST_PER_MILLION_INPUT_TOKENS_MICROS +
      outputTokens * env.COST_PER_MILLION_OUTPUT_TOKENS_MICROS) / 1_000_000,
  )
  await executor
    .insert(organizationUsage)
    .values({ orgId, chatRequests, inputTokens, outputTokens, estimatedCostMicros: cost })
    .onConflictDoUpdate({
      target: organizationUsage.orgId,
      set: {
        chatRequests: sql`${organizationUsage.chatRequests} + ${chatRequests}`,
        inputTokens: sql`${organizationUsage.inputTokens} + ${inputTokens}`,
        outputTokens: sql`${organizationUsage.outputTokens} + ${outputTokens}`,
        estimatedCostMicros: sql`${organizationUsage.estimatedCostMicros} + ${cost}`,
        updatedAt: new Date(),
      },
    })
}

type StorageExecutor = Pick<typeof db, 'select'>

/** Every storage writer takes this row lock before checking or changing usage. */
export async function lockOrganizationStorage(orgId: string, executor: StorageExecutor): Promise<void> {
  const [owner] = await executor.select({ id: organizations.id }).from(organizations)
    .where(eq(organizations.id, orgId)).limit(1).for('update')
  if (!owner) throw new Error('organization not found')
}

function indexedChars() {
  return sql<number>`coalesce(sum(length(${chunks.content}) + length(regexp_replace(${chunks.content},
    '[^' || chr(65536) || '-' || chr(1114111) || ']', '', 'g'))), 0)`
}

export async function documentIndexedChars(documentId: string, executor: StorageExecutor = db): Promise<number> {
  const [row] = await executor.select({ value: indexedChars() }).from(chunks).where(eq(chunks.documentId, documentId))
  return Number(row?.value ?? 0)
}

function reservedChars() {
  // Applied migrations backfill production rows. The zero fallback also counts
  // legacy/import fixtures which inserted chunks directly instead of indexing.
  return sql<number>`coalesce(sum(CASE WHEN ${documents.storageChars} > 0 THEN ${documents.storageChars} ELSE
    (SELECT coalesce(sum(length(chunk.content) + length(regexp_replace(chunk.content,
      '[^' || chr(65536) || '-' || chr(1114111) || ']', '', 'g'))), 0)
     FROM chunks chunk WHERE chunk.document_id = ${documents.id}) END), 0)`
}

/** Caller must hold lockOrganizationStorage on this executor through its write. */
export async function assertStorageQuota(orgId: string, incomingChars: number, executor: StorageExecutor = db,
  options: { excludeDocumentId?: string; additionalDocuments?: number } = {}): Promise<void> {
  if (!Number.isSafeInteger(incomingChars) || incomingChars < 0) throw new Error('Invalid storage reservation')
  const filter = and(eq(knowledgeBases.orgId, orgId), options.excludeDocumentId ? ne(documents.id, options.excludeDocumentId) : undefined)
  const [[docCount], [stored]] = await Promise.all([
    executor.select({ value: count() }).from(documents).innerJoin(knowledgeBases, eq(documents.knowledgeBaseId, knowledgeBases.id)).where(filter),
    executor.select({ value: reservedChars() }).from(documents).innerJoin(knowledgeBases, eq(documents.knowledgeBaseId, knowledgeBases.id)).where(filter),
  ])
  if (Number(docCount?.value ?? 0) + (options.additionalDocuments ?? 1) > env.ORG_MAX_DOCUMENTS) throw new QuotaExceededError('organization document quota exceeded')
  if (Number(stored?.value ?? 0) + incomingChars > env.ORG_MAX_STORED_CHARS)
    throw new QuotaExceededError('organization storage quota exceeded')
}

export async function getUsageSnapshot(orgId: string) {
  const [[usage], [docCount], [stored], [indexed], [agentCount], [kbCounts]] = await Promise.all([
    db.select().from(organizationUsage).where(eq(organizationUsage.orgId, orgId)).limit(1),
    db.select({ value: count() }).from(documents).innerJoin(knowledgeBases, eq(documents.knowledgeBaseId, knowledgeBases.id)).where(eq(knowledgeBases.orgId, orgId)),
    db.select({ value: reservedChars() }).from(documents).innerJoin(knowledgeBases, eq(documents.knowledgeBaseId, knowledgeBases.id)).where(eq(knowledgeBases.orgId, orgId)),
    db.select({ value: indexedChars() }).from(chunks).innerJoin(knowledgeBases, eq(chunks.knowledgeBaseId, knowledgeBases.id)).where(eq(knowledgeBases.orgId, orgId)),
    db.select({ value: count() }).from(agents).where(eq(agents.orgId, orgId)),
    db.select({
      total: count(),
      shared: sql<number>`count(*) FILTER (WHERE ${knowledgeBases.endUserId} IS NULL AND NOT ${knowledgeBases.isDefault})::int`,
    }).from(knowledgeBases).where(eq(knowledgeBases.orgId, orgId)),
  ])
  return {
    usage: {
      chatRequests: usage?.chatRequests ?? 0,
      agents: agentCount?.value ?? 0,
      knowledgeBases: kbCounts?.total ?? 0,
      sharedKnowledgeBases: kbCounts?.shared ?? 0,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      estimatedCostMicros: usage?.estimatedCostMicros ?? 0,
      documents: Number(docCount?.value ?? 0),
      storedChars: Number(stored?.value ?? 0),
      indexedChars: Number(indexed?.value ?? 0),
      updatedAt: usage?.updatedAt ?? null,
    },
    limits: {
      totalTokens: env.ORG_MAX_TOTAL_TOKENS,
      estimatedCostMicros: env.ORG_MAX_ESTIMATED_COST_MICROS,
      documents: env.ORG_MAX_DOCUMENTS,
      storedChars: env.ORG_MAX_STORED_CHARS,
    },
  }
}
