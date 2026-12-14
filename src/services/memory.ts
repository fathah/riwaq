import { and, desc, eq, isNull, notInArray, or, sql, cosineDistance } from 'drizzle-orm'
import { db } from '../db/client'
import { conversations, memories, memoryState, messages } from '../db/schema'
import { embed, embedOne } from '../lib/embeddings'
import { complete, type LlmConfig, type Usage } from '../lib/llm'
import { env } from '../env'
import { MEMORY_EXTRACT_SYSTEM, memoryExtractUser } from '../prompts/memory-extract'

const RECALL_K = 5
const DEDUP_SIMILARITY = 0.92 // near-identical facts are merged, not duplicated

export type PublicMemory = {
  id: string
  endUserId: string | null
  fact: string
  updatedAt: Date
}

const publicMemorySelection = {
  id: memories.id,
  endUserId: memories.endUserId,
  fact: memories.fact,
  updatedAt: memories.updatedAt,
}

// An explicit edit supersedes any automatic source attached to the previous text.
const explicitEdit = { sourceCreatedAt: null, sourceMessageId: null, updatedAt: sql`now()` }

/** Operator-facing memory management. Embeddings are intentionally never part
 * of the returned shape. Ownership is established by the route's agent guard. */
export function listMemories(agentId: string, limit: number, offset: number): Promise<PublicMemory[]> {
  return db
    .select(publicMemorySelection)
    .from(memories)
    .where(eq(memories.agentId, agentId))
    .orderBy(desc(memories.updatedAt))
    .limit(limit)
    .offset(offset)
}

type MemoryTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const stateWhere = (agentId: string, endUserId: string) => and(eq(memoryState.agentId, agentId), eq(memoryState.endUserId, endUserId))

export async function getMemoryRevision(agentId: string, endUserId: string): Promise<number> {
  await db.insert(memoryState).values({ agentId, endUserId }).onConflictDoNothing()
  const [state] = await db.select({ revision: memoryState.revision }).from(memoryState).where(stateWhere(agentId, endUserId))
  return state!.revision
}

async function lockMemoryRevision(tx: MemoryTransaction, agentId: string, endUserId: string): Promise<number> {
  await tx.insert(memoryState).values({ agentId, endUserId }).onConflictDoNothing()
  const [state] = await tx.select({ revision: memoryState.revision }).from(memoryState)
    .where(stateWhere(agentId, endUserId)).for('update')
  return state!.revision
}
async function bumpMemoryRevision(tx: MemoryTransaction, agentId: string, endUserId: string): Promise<void> {
  await tx.update(memoryState).set({ revision: sql`${memoryState.revision} + 1`, updatedAt: new Date() })
    .where(stateWhere(agentId, endUserId))
}

export type UserMemoryOperation = {
  agentId: string
  endUserId: string
  operationKey: string
  kind: 'remember' | 'update' | 'forget'
  fact?: string
  memoryId?: string
  expectedRevision?: number
}
export type UserMemoryOperationResult = {
  result: PublicMemory | null
  alreadyApplied: boolean
  revision: number
}
type StoredMemoryOperation = { result: (Omit<PublicMemory, 'updatedAt'> & { updatedAt: string }) | null; revision: number }
const memoryChangedError = () => new Error('Memory changed since this action was requested; list memories again.')

async function readMemoryOperation(
  connection: typeof db | MemoryTransaction, input: UserMemoryOperation,
): Promise<UserMemoryOperationResult | undefined> {
  const saved = await connection.execute<StoredMemoryOperation>(sql`
    SELECT result, revision FROM memory_operations
    WHERE agent_id = ${input.agentId} AND end_user_id = ${input.endUserId} AND operation_key = ${input.operationKey}
  `)
  const row = saved[0]
  if (!row) return undefined
  return { alreadyApplied: true, revision: row.revision,
    result: row.result ? { ...row.result, updatedAt: new Date(row.result.updatedAt) } : null }
}

/** Persist the mutation and its idempotency outcome in one transaction. Saved
 * outcomes win over revision checks on replay, so a later correction/forget can
 * never cause this older operation to execute again. Network work stays outside
 * the row lock; revision is checked again immediately before the mutation. */
export async function applyUserMemoryOperation(input: UserMemoryOperation): Promise<UserMemoryOperationResult> {
  if (!input.operationKey.trim() || input.operationKey.length > 2000) throw new Error('Invalid memory operation key')
  const saved = await readMemoryOperation(db, input)
  if (saved) return saved
  if (!['remember', 'update', 'forget'].includes(input.kind)) throw new Error('Invalid memory operation')
  const fact = input.fact?.trim()
  if (input.kind !== 'forget' && (!fact || fact.length > 500)) throw new Error('Invalid memory fact')
  if (input.kind !== 'remember' && !input.memoryId) throw new Error('Memory not found for this user')
  const observedRevision = await getMemoryRevision(input.agentId, input.endUserId)
  const expectedRevision = input.expectedRevision ?? observedRevision
  if (expectedRevision !== observedRevision) {
    // Another invocation of this exact operation may have committed between
    // the initial outcome read and the revision read.
    const concurrentReplay = await readMemoryOperation(db, input)
    if (concurrentReplay) return concurrentReplay
    throw memoryChangedError()
  }
  const embedding = input.kind === 'forget' ? undefined : await embedOne(fact!, 'document')

  return db.transaction(async (tx) => {
    const revision = await lockMemoryRevision(tx, input.agentId, input.endUserId)
    const replay = await readMemoryOperation(tx, input)
    if (replay) return replay
    if (expectedRevision !== revision) throw memoryChangedError()
    let result: PublicMemory | null = null
    const owner = and(eq(memories.agentId, input.agentId), eq(memories.endUserId, input.endUserId))
    if (input.kind === 'remember') {
      // Reaffirming an existing fact still fences older pending extraction.
      const [existing] = await tx.select(publicMemorySelection).from(memories)
        .where(and(owner, eq(memories.fact, fact!))).limit(1)
      if (existing) {
        const [updated] = await tx.update(memories).set(explicitEdit)
          .where(eq(memories.id, existing.id)).returning(publicMemorySelection)
        result = updated!
      } else {
        const [created] = await tx.insert(memories).values({ agentId: input.agentId, endUserId: input.endUserId,
          fact: fact!, embedding: embedding! }).returning(publicMemorySelection)
        result = created!
      }
    } else if (input.kind === 'update') {
      const [updated] = await tx.update(memories).set({ fact: fact!, embedding: embedding!, ...explicitEdit })
        .where(and(owner, eq(memories.id, input.memoryId!))).returning(publicMemorySelection)
      if (!updated) throw new Error('Memory not found for this user')
      result = updated
    } else {
      const deleted = await tx.delete(memories).where(and(owner, eq(memories.id, input.memoryId!)))
        .returning({ id: memories.id })
      if (!deleted.length) throw new Error('Memory not found for this user')
    }
    await bumpMemoryRevision(tx, input.agentId, input.endUserId)
    if (input.kind !== 'forget') await pruneWithin(tx, input.agentId, input.endUserId)
    await tx.execute(sql`
      INSERT INTO memory_operations (agent_id, end_user_id, operation_key, result, revision)
      VALUES (${input.agentId}, ${input.endUserId}, ${input.operationKey}, ${JSON.stringify(result)}::jsonb, ${revision + 1})
    `)
    return { result, alreadyApplied: false, revision: revision + 1 }
  })
}

export async function createMemory(input: {
  agentId: string
  endUserId: string | null
  fact: string
}): Promise<PublicMemory> {
  const embedding = await embedOne(input.fact, 'document')
  return db.transaction(async (tx) => {
    if (input.endUserId !== null) {
      await lockMemoryRevision(tx, input.agentId, input.endUserId)
      await bumpMemoryRevision(tx, input.agentId, input.endUserId)
    }
    const [created] = await tx.insert(memories).values({ ...input, embedding }).returning(publicMemorySelection)
    if (input.endUserId !== null) await pruneWithin(tx, input.agentId, input.endUserId)
    return created!
  })
}

export async function updateMemory(agentId: string, memoryId: string, fact: string): Promise<PublicMemory | null> {
  const [prior] = await db.select({ endUserId: memories.endUserId }).from(memories)
    .where(and(eq(memories.id, memoryId), eq(memories.agentId, agentId)))
  if (!prior) return null
  const embedding = await embedOne(fact, 'document')
  return db.transaction(async (tx) => {
    if (prior.endUserId !== null) await lockMemoryRevision(tx, agentId, prior.endUserId)
    const [updated] = await tx.update(memories).set({ fact, embedding, ...explicitEdit })
      .where(and(eq(memories.id, memoryId), eq(memories.agentId, agentId),
        prior.endUserId === null ? isNull(memories.endUserId) : eq(memories.endUserId, prior.endUserId)))
      .returning(publicMemorySelection)
    if (updated && prior.endUserId !== null) await bumpMemoryRevision(tx, agentId, prior.endUserId)
    return updated ?? null
  })
}

export async function deleteMemory(agentId: string, memoryId: string): Promise<boolean> {
  const [prior] = await db.select({ endUserId: memories.endUserId }).from(memories)
    .where(and(eq(memories.id, memoryId), eq(memories.agentId, agentId)))
  if (!prior) return false
  return db.transaction(async (tx) => {
    if (prior.endUserId !== null) await lockMemoryRevision(tx, agentId, prior.endUserId)
    const deleted = await tx.delete(memories)
      .where(and(eq(memories.id, memoryId), eq(memories.agentId, agentId),
        prior.endUserId === null ? isNull(memories.endUserId) : eq(memories.endUserId, prior.endUserId)))
      .returning({ id: memories.id })
    if (deleted.length && prior.endUserId !== null) await bumpMemoryRevision(tx, agentId, prior.endUserId)
    return deleted.length > 0
  })
}

export async function forgetUserMemories(agentId: string, endUserId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await lockMemoryRevision(tx, agentId, endUserId)
    // Increment even when no facts exist: an older pending extraction must not
    // recreate facts after the user asked us to forget them.
    await bumpMemoryRevision(tx, agentId, endUserId)
    const deleted = await tx.delete(memories).where(and(eq(memories.agentId, agentId), eq(memories.endUserId, endUserId)))
      .returning({ id: memories.id })
    return deleted.length
  })
}

/**
 * Top long-term memories to inject for THIS end user of an agent: facts learned
 * from this same user, plus agent-wide facts (endUserId IS NULL). Facts about a
 * different end user are never recalled — that would leak one user's data into
 * another user's prompt. Scoping is by (agentId, endUserId), not agentId alone.
 */
export async function recallMemories(
  agentId: string,
  endUserId: string,
  queryEmbedding: number[],
  k = RECALL_K,
): Promise<string[]> {
  // Order by raw cosine distance ascending so the HNSW index is actually used
  // (see retrieve.ts for why the `1 - distance DESC` form defeats it).
  const distance = cosineDistance(memories.embedding, queryEmbedding)
  const rows = await db
    .select({ fact: memories.fact })
    .from(memories)
    .where(and(eq(memories.agentId, agentId), or(eq(memories.endUserId, endUserId), isNull(memories.endUserId))))
    .orderBy(distance)
    .limit(k)
  return rows.map((r) => r.fact)
}

type MemorySource = { id: string; createdAt: string }

/** Retain PostgreSQL microseconds. A JS Date loses ordering within a millisecond. */
async function readMemorySource(agentId: string, endUserId: string, sourceTurnId: string) {
  const [source] = await db.select({
    id: messages.id, createdAt: sql<string>`${messages.createdAt}::text`,
    content: messages.content, extracted: messages.memoryExtracted,
  }).from(messages).innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.id, sourceTurnId), eq(messages.role, 'user'), eq(messages.completed, true),
      eq(conversations.agentId, agentId), eq(conversations.endUserId, endUserId), eq(conversations.visibility, 'private')))
  if (!source) throw new Error('Memory source turn not found in this user scope')
  return source
}

/** Extract durable facts from one turn. Queued work always supplies the user
 * message ID so retries use the original statement and order, even across chats. */
export async function extractAndStoreMemories(opts: {
  agentId: string
  endUserId: string
  userMessage: string
  assistantMessage: string
  llm: LlmConfig
  expectedRevision?: number
  sourceTurnId?: string
  onUsage?: (usage: Usage) => void
}): Promise<Usage> {
  const revision = opts.expectedRevision ?? await getMemoryRevision(opts.agentId, opts.endUserId)
  if (revision !== await getMemoryRevision(opts.agentId, opts.endUserId)) return { inputTokens: 0, outputTokens: 0 }
  const source = opts.sourceTurnId ? await readMemorySource(opts.agentId, opts.endUserId, opts.sourceTurnId) : undefined
  if (source?.extracted) return { inputTokens: 0, outputTokens: 0 }
  const res = await complete({
    config: opts.llm,
    system: MEMORY_EXTRACT_SYSTEM,
    messages: [{ role: 'user', content: memoryExtractUser(source?.content ?? opts.userMessage, opts.assistantMessage) }],
    maxTokens: 300,
  })

  // Failed parses and embedding failures also consume provider tokens.
  const usage = { inputTokens: res.inputTokens, outputTokens: res.outputTokens }
  opts.onUsage?.(usage)
  if (res.finishReason !== 'stop' || res.toolCalls?.length) throw new Error('Incomplete memory extraction response')
  const facts = parseFacts(res.text)
  const vectors = facts.length ? await embed(facts, 'document') : []
  await db.transaction(async (tx) => {
    if (await lockMemoryRevision(tx, opts.agentId, opts.endUserId) !== revision) return
    if (source) {
      const claimed = await tx.update(messages).set({ memoryExtracted: true })
        .where(and(eq(messages.id, source.id), eq(messages.memoryExtracted, false))).returning({ id: messages.id })
      if (!claimed.length) return
    }
    for (let i = 0; i < facts.length; i++) {
      await upsertMemory(tx, opts.agentId, opts.endUserId, facts[i]!, vectors[i]!, source)
    }
    if (facts.length) await pruneWithin(tx, opts.agentId, opts.endUserId)
  })
  return usage
}

const factTime = sql`coalesce(${memories.sourceCreatedAt}, ${memories.updatedAt})`

async function upsertMemory(tx: MemoryTransaction, agentId: string, endUserId: string, fact: string, embedding: number[], source?: MemorySource): Promise<void> {
  const distance = cosineDistance(memories.embedding, embedding)
  const similarity = sql<number>`1 - (${distance})`
  // Deduplicate only against THIS user's own facts. Scoping by agent alone would
  // let one user's near-identical fact suppress (refresh instead of insert)
  // another user's — corrupting per-user memory.
  const [nearest] = await tx
    .select({ id: memories.id, similarity })
    .from(memories)
    .where(and(eq(memories.agentId, agentId), eq(memories.endUserId, endUserId)))
    // Exact search over one user's bounded set. A filtered approximate search
    // can miss the matching fact and bypass its ordering check by inserting.
    .orderBy(sql`(${distance}) + 0`, memories.id)
    .limit(1)

  const provenance = source ? { sourceCreatedAt: source.createdAt, sourceMessageId: source.id } : explicitEdit
  if (nearest && nearest.similarity >= DEDUP_SIMILARITY) {
    // Compare the user's original turn, not worker completion time. A stale
    // match is skipped without suppressing unrelated facts in the same turn.
    const newer = source ? sql`(${factTime}, ${memories.sourceMessageId}) < (${source.createdAt}::timestamptz, ${source.id}::uuid)` : undefined
    await tx.update(memories).set({ fact, embedding, updatedAt: sql`now()`, ...provenance })
      .where(and(eq(memories.id, nearest.id), newer))
    return
  }
  await tx.insert(memories).values({ agentId, endUserId, fact, embedding, ...provenance })
}

/** Bound memory growth: keep only the most-recently-updated facts per user. */
export async function pruneMemories(agentId: string, endUserId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockMemoryRevision(tx, agentId, endUserId)
    await pruneWithin(tx, agentId, endUserId)
  })
}
async function pruneWithin(tx: MemoryTransaction, agentId: string, endUserId: string): Promise<void> {
  const keep = tx.select({ id: memories.id }).from(memories)
    .where(and(eq(memories.agentId, agentId), eq(memories.endUserId, endUserId)))
    .orderBy(desc(factTime), desc(memories.sourceMessageId), desc(memories.id)).limit(env.MEMORY_MAX_PER_USER)
  await tx.delete(memories).where(and(eq(memories.agentId, agentId), eq(memories.endUserId, endUserId), notInArray(memories.id, keep)))
}

function parseFacts(text: string): string[] {
  // Only a valid empty array means there is nothing to remember. Never put
  // provider output (which may contain private facts) in the error.
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error('Invalid memory extraction JSON') }
  if (!Array.isArray(value) || !value.every(fact => typeof fact === 'string' && fact.trim().length > 0)) {
    throw new Error('Invalid memory extraction facts')
  }
  return value.map(fact => fact.trim())
}
