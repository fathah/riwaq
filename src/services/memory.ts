import { and, desc, eq, isNull, notInArray, or, sql, cosineDistance } from 'drizzle-orm'
import { db } from '../db/client'
import { memories, memoryState } from '../db/schema'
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
        const [updated] = await tx.update(memories).set({ updatedAt: new Date() })
          .where(eq(memories.id, existing.id)).returning(publicMemorySelection)
        result = updated!
      } else {
        const [created] = await tx.insert(memories).values({ agentId: input.agentId, endUserId: input.endUserId,
          fact: fact!, embedding: embedding! }).returning(publicMemorySelection)
        result = created!
      }
    } else if (input.kind === 'update') {
      const [updated] = await tx.update(memories).set({ fact: fact!, embedding: embedding!, updatedAt: new Date() })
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
    const [updated] = await tx.update(memories).set({ fact, embedding, updatedAt: new Date() })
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

/**
 * Extract durable facts from one turn (cheap Haiku call) and upsert them.
 * Near-duplicates are skipped/refreshed so memory doesn't balloon.
 */
export async function extractAndStoreMemories(opts: {
  agentId: string
  endUserId: string
  userMessage: string
  assistantMessage: string
  llm: LlmConfig
  expectedRevision?: number
}): Promise<Usage> {
  const revision = opts.expectedRevision ?? await getMemoryRevision(opts.agentId, opts.endUserId)
  if (revision !== await getMemoryRevision(opts.agentId, opts.endUserId)) return { inputTokens: 0, outputTokens: 0 }
  const res = await complete({
    config: opts.llm,
    system: MEMORY_EXTRACT_SYSTEM,
    messages: [{ role: 'user', content: memoryExtractUser(opts.userMessage, opts.assistantMessage) }],
    maxTokens: 300,
  })

  const facts = parseFacts(res.text)
  if (facts.length === 0) return { inputTokens: res.inputTokens, outputTokens: res.outputTokens }

  const vectors = await embed(facts, 'document')
  await db.transaction(async (tx) => {
    if (await lockMemoryRevision(tx, opts.agentId, opts.endUserId) !== revision) return
    for (let i = 0; i < facts.length; i++) {
      await upsertMemory(tx, opts.agentId, opts.endUserId, facts[i]!, vectors[i]!)
    }
    await pruneWithin(tx, opts.agentId, opts.endUserId)
  })
  return { inputTokens: res.inputTokens, outputTokens: res.outputTokens }
}

async function upsertMemory(tx: MemoryTransaction, agentId: string, endUserId: string, fact: string, embedding: number[]): Promise<void> {
  const distance = cosineDistance(memories.embedding, embedding)
  const similarity = sql<number>`1 - (${distance})`
  // Deduplicate only against THIS user's own facts. Scoping by agent alone would
  // let one user's near-identical fact suppress (refresh instead of insert)
  // another user's — corrupting per-user memory.
  const [nearest] = await tx
    .select({ id: memories.id, similarity })
    .from(memories)
    .where(and(eq(memories.agentId, agentId), eq(memories.endUserId, endUserId)))
    .orderBy(distance)
    .limit(1)

  if (nearest && nearest.similarity >= DEDUP_SIMILARITY) {
    // Near-identical to an existing fact: the NEW phrasing wins (latest-writer
    // supersede), so a refreshed fact like "upgraded to Pro" replaces the stale
    // "on the Free plan" instead of the old text living forever.
    await tx.update(memories).set({ fact, embedding, updatedAt: new Date() }).where(eq(memories.id, nearest.id))
    return
  }
  await tx.insert(memories).values({ agentId, endUserId, fact, embedding })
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
    .orderBy(desc(memories.updatedAt), desc(memories.id)).limit(env.MEMORY_MAX_PER_USER)
  await tx.delete(memories).where(and(eq(memories.agentId, agentId), eq(memories.endUserId, endUserId), notInArray(memories.id, keep)))
}

function parseFacts(text: string): string[] {
  // The model is told to return a JSON array; be defensive about stray prose.
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start === -1 || end === -1 || end < start) return []
  try {
    const arr = JSON.parse(text.slice(start, end + 1))
    if (!Array.isArray(arr)) return []
    return arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim())
  } catch {
    return []
  }
}
