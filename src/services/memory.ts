import { and, desc, eq, isNull, notInArray, or, sql, cosineDistance } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, endUsers, conversations, memories, memoryState, messages } from '../db/schema'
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

type MemoryTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type CustomerOwner = { orgId: string; endUserId: string }
type MemoryOwner = string | CustomerOwner

// Derive the organization from the agent. A client cannot supply an alternative
// organization ID alongside an agent to expand its memory scope.
async function agentOrganization(agentId: string): Promise<string> {
  const [row] = await db.select({ id: agents.orgId }).from(agents).where(eq(agents.id, agentId)).limit(1)
  if (!row) throw new Error('Agent not found')
  return row.id
}

export const customerFacts = (orgId: string, endUserId: string) =>
  and(eq(memories.orgId, orgId), eq(memories.endUserId, endUserId))

function accessibleFacts(orgId: string, agentId: string, endUserId?: string) {
  return and(
    eq(memories.orgId, orgId),
    or(
      endUserId === undefined ? sql`${memories.endUserId} IS NOT NULL` : eq(memories.endUserId, endUserId),
      and(isNull(memories.endUserId), eq(memories.agentId, agentId)),
    ),
  )
}

/** Operator view of customer facts in this organization and this agent's own facts. */
export async function listMemories(
  agentId: string,
  limit: number,
  offset: number,
  scope: 'agent' | 'all' = 'all',
): Promise<PublicMemory[]> {
  const orgId = await agentOrganization(agentId)
  const where =
    scope === 'agent'
      ? and(eq(memories.orgId, orgId), eq(memories.agentId, agentId), isNull(memories.endUserId))
      : accessibleFacts(orgId, agentId)
  return db
    .select(publicMemorySelection)
    .from(memories)
    .where(where)
    .orderBy(desc(memories.updatedAt), desc(memories.id))
    .limit(limit)
    .offset(offset)
}

const stateWhere = (orgId: string, endUserId: string) =>
  and(eq(memoryState.orgId, orgId), eq(memoryState.endUserId, endUserId))

export async function getCustomerRevision(orgId: string, endUserId: string): Promise<number> {
  await db.insert(memoryState).values({ orgId, endUserId }).onConflictDoNothing()
  const [state] = await db
    .select({ revision: memoryState.revision })
    .from(memoryState)
    .where(stateWhere(orgId, endUserId))
  return state!.revision
}

export async function getMemoryRevision(agentId: string, endUserId: string): Promise<number> {
  return getCustomerRevision(await agentOrganization(agentId), endUserId)
}

async function lockMemoryRevision(tx: MemoryTransaction, orgId: string, endUserId: string): Promise<number> {
  await tx.insert(memoryState).values({ orgId, endUserId }).onConflictDoNothing()
  const [state] = await tx
    .select({ revision: memoryState.revision })
    .from(memoryState)
    .where(stateWhere(orgId, endUserId))
    .for('update')
  return state!.revision
}

async function bumpMemoryRevision(tx: MemoryTransaction, orgId: string, endUserId: string): Promise<void> {
  await tx
    .update(memoryState)
    .set({ revision: sql`${memoryState.revision} + 1`, updatedAt: new Date() })
    .where(stateWhere(orgId, endUserId))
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
type StoredMemoryOperation = {
  result: (Omit<PublicMemory, 'updatedAt'> & { updatedAt: string }) | null
  revision: number
}
const memoryChangedError = () =>
  new Error('Memory changed since this action was requested; list memories again.')

async function readMemoryOperation(
  connection: typeof db | MemoryTransaction,
  input: UserMemoryOperation,
): Promise<UserMemoryOperationResult | undefined> {
  const saved = await connection.execute<StoredMemoryOperation>(sql`
    SELECT result, revision FROM memory_operations
    WHERE agent_id = ${input.agentId} AND end_user_id = ${input.endUserId} AND operation_key = ${input.operationKey}
  `)
  const row = saved[0]
  if (!row) return undefined
  return {
    alreadyApplied: true,
    revision: row.revision,
    result: row.result ? { ...row.result, updatedAt: new Date(row.result.updatedAt) } : null,
  }
}

/** Persist the mutation and its idempotency outcome in one transaction. Saved
 * outcomes win over revision checks on replay, so a later correction/forget can
 * never cause this older operation to execute again. Network work stays outside
 * the row lock; revision is checked again immediately before the mutation. */
export async function applyUserMemoryOperation(input: UserMemoryOperation): Promise<UserMemoryOperationResult> {
  if (!input.operationKey.trim() || input.operationKey.length > 2000)
    throw new Error('Invalid memory operation key')
  const saved = await readMemoryOperation(db, input)
  if (saved) return saved
  if (!['remember', 'update', 'forget'].includes(input.kind)) throw new Error('Invalid memory operation')
  const fact = input.fact?.trim()
  if (input.kind !== 'forget' && (!fact || fact.length > 500)) throw new Error('Invalid memory fact')
  if (input.kind !== 'remember' && !input.memoryId) throw new Error('Memory not found for this user')
  const orgId = await agentOrganization(input.agentId)
  const observedRevision = await getCustomerRevision(orgId, input.endUserId)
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
    const revision = await lockMemoryRevision(tx, orgId, input.endUserId)
    const replay = await readMemoryOperation(tx, input)
    if (replay) return replay
    if (expectedRevision !== revision) throw memoryChangedError()
    let result: PublicMemory | null = null
    const owner = customerFacts(orgId, input.endUserId)
    if (input.kind === 'remember') {
      // Reaffirming an existing fact still fences older pending extraction.
      const [existing] = await tx
        .select(publicMemorySelection)
        .from(memories)
        .where(and(owner, eq(memories.fact, fact!)))
        .limit(1)
      if (existing) {
        const [updated] = await tx
          .update(memories)
          .set(explicitEdit)
          .where(eq(memories.id, existing.id))
          .returning(publicMemorySelection)
        result = updated!
      } else {
        await tx.insert(endUsers).values({ orgId, id: input.endUserId }).onConflictDoNothing()
        const [created] = await tx
          .insert(memories)
          .values({
            orgId,
            agentId: input.agentId,
            endUserId: input.endUserId,
            fact: fact!,
            embedding: embedding!,
          })
          .returning(publicMemorySelection)
        result = created!
      }
    } else if (input.kind === 'update') {
      const [updated] = await tx
        .update(memories)
        .set({ fact: fact!, embedding: embedding!, ...explicitEdit })
        .where(and(owner, eq(memories.id, input.memoryId!)))
        .returning(publicMemorySelection)
      if (!updated) throw new Error('Memory not found for this user')
      result = updated
    } else {
      const deleted = await tx
        .delete(memories)
        .where(and(owner, eq(memories.id, input.memoryId!)))
        .returning({ id: memories.id })
      if (!deleted.length) throw new Error('Memory not found for this user')
    }
    await bumpMemoryRevision(tx, orgId, input.endUserId)
    if (input.kind !== 'forget') await pruneWithin(tx, orgId, input.endUserId)
    await tx.execute(sql`
      INSERT INTO memory_operations (agent_id, end_user_id, operation_key, result, revision)
      VALUES (${input.agentId}, ${input.endUserId}, ${input.operationKey}, ${JSON.stringify(result)}::jsonb, ${revision + 1})
    `)
    return { result, alreadyApplied: false, revision: revision + 1 }
  })
}

export async function createMemory(
  input: { fact: string } & ({ agentId: string; endUserId: string | null } | CustomerOwner),
): Promise<PublicMemory> {
  const agentId = 'agentId' in input ? input.agentId : null
  const orgId = 'agentId' in input ? await agentOrganization(input.agentId) : input.orgId
  const { endUserId, fact } = input
  const embedding = await embedOne(fact, 'document')
  return db.transaction(async (tx) => {
    if (endUserId !== null) {
      await tx.insert(endUsers).values({ orgId, id: endUserId }).onConflictDoNothing()
      await lockMemoryRevision(tx, orgId, endUserId)
      await bumpMemoryRevision(tx, orgId, endUserId)
    }
    const [created] = await tx
      .insert(memories)
      .values({ orgId, agentId, endUserId, fact, embedding })
      .returning(publicMemorySelection)
    if (endUserId !== null) await pruneWithin(tx, orgId, endUserId)
    return created!
  })
}

async function findOwnedFact(owner: MemoryOwner, memoryId: string) {
  const orgId = typeof owner === 'string' ? await agentOrganization(owner) : owner.orgId
  const scope =
    typeof owner === 'string' ? accessibleFacts(orgId, owner) : customerFacts(orgId, owner.endUserId)
  const [prior] = await db
    .select({ endUserId: memories.endUserId })
    .from(memories)
    .where(and(eq(memories.id, memoryId), scope))
  if (!prior) return null
  const where = and(
    eq(memories.id, memoryId),
    scope,
    prior.endUserId === null ? isNull(memories.endUserId) : eq(memories.endUserId, prior.endUserId),
  )
  return { orgId, endUserId: prior.endUserId, where }
}

export async function updateMemory(
  owner: MemoryOwner,
  memoryId: string,
  fact: string,
): Promise<PublicMemory | null> {
  const prior = await findOwnedFact(owner, memoryId)
  if (!prior) return null
  const embedding = await embedOne(fact, 'document')
  return db.transaction(async (tx) => {
    if (prior.endUserId !== null) await lockMemoryRevision(tx, prior.orgId, prior.endUserId)
    const [updated] = await tx
      .update(memories)
      .set({ fact, embedding, ...explicitEdit })
      .where(prior.where)
      .returning(publicMemorySelection)
    if (updated && prior.endUserId !== null) await bumpMemoryRevision(tx, prior.orgId, prior.endUserId)
    return updated ?? null
  })
}

export async function deleteMemory(owner: MemoryOwner, memoryId: string): Promise<boolean> {
  const prior = await findOwnedFact(owner, memoryId)
  if (!prior) return false
  return db.transaction(async (tx) => {
    if (prior.endUserId !== null) await lockMemoryRevision(tx, prior.orgId, prior.endUserId)
    const deleted = await tx.delete(memories).where(prior.where).returning({ id: memories.id })
    if (deleted.length && prior.endUserId !== null) await bumpMemoryRevision(tx, prior.orgId, prior.endUserId)
    return deleted.length > 0
  })
}

export async function forgetCustomerMemories({ orgId, endUserId }: CustomerOwner): Promise<number> {
  return db.transaction(async (tx) => {
    await lockMemoryRevision(tx, orgId, endUserId)
    // Advance even when empty. Older jobs from any agent must stay invalid.
    await bumpMemoryRevision(tx, orgId, endUserId)
    const deleted = await tx
      .delete(memories)
      .where(customerFacts(orgId, endUserId))
      .returning({ id: memories.id })
    return deleted.length
  })
}

export async function forgetUserMemories(agentId: string, endUserId: string): Promise<number> {
  return forgetCustomerMemories({ orgId: await agentOrganization(agentId), endUserId })
}

// Exact scoring on a bounded customer set avoids losing matches when other
// organizations dominate the global ANN index. Without a query vector, recent
// personal facts still provide context for follow-ups routed to a tool.
export async function recallMemories(
  agentId: string,
  endUserId: string,
  queryEmbedding?: number[],
  k = RECALL_K,
): Promise<string[]> {
  const orgId = await agentOrganization(agentId)
  const rank = queryEmbedding
    ? sql`(${cosineDistance(memories.embedding, queryEmbedding)}) + 0`
    : desc(factTime)
  const rows = await db
    .select({ fact: memories.fact })
    .from(memories)
    .where(queryEmbedding ? accessibleFacts(orgId, agentId, endUserId) : customerFacts(orgId, endUserId))
    .orderBy(rank, sql`${memories.endUserId} IS NULL`, desc(factTime), desc(memories.id))
    .limit(k)
  return rows.map((r) => r.fact)
}

type MemorySource = { id: string; createdAt: string }

/** Retain PostgreSQL microseconds. A JS Date loses ordering within a millisecond. */
async function readMemorySource(agentId: string, endUserId: string, sourceTurnId: string) {
  const [source] = await db
    .select({
      id: messages.id,
      createdAt: sql<string>`${messages.createdAt}::text`,
      content: messages.content,
      extracted: messages.memoryExtracted,
    })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(
      and(
        eq(messages.id, sourceTurnId),
        eq(messages.role, 'user'),
        eq(messages.completed, true),
        eq(conversations.agentId, agentId),
        eq(conversations.endUserId, endUserId),
        eq(conversations.visibility, 'private'),
      ),
    )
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
  const orgId = await agentOrganization(opts.agentId)
  const revision = await getCustomerRevision(orgId, opts.endUserId)
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== revision)
    return { inputTokens: 0, outputTokens: 0 }
  const source = opts.sourceTurnId
    ? await readMemorySource(opts.agentId, opts.endUserId, opts.sourceTurnId)
    : undefined
  if (source?.extracted) return { inputTokens: 0, outputTokens: 0 }
  const res = await complete({
    config: opts.llm,
    system: MEMORY_EXTRACT_SYSTEM,
    messages: [
      { role: 'user', content: memoryExtractUser(source?.content ?? opts.userMessage, opts.assistantMessage) },
    ],
    maxTokens: 300,
  })

  // Failed parses and embedding failures also consume provider tokens.
  const usage = { inputTokens: res.inputTokens, outputTokens: res.outputTokens }
  opts.onUsage?.(usage)
  if (res.finishReason !== 'stop' || res.toolCalls?.length)
    throw new Error('Incomplete memory extraction response')
  const facts = parseFacts(res.text)
  const vectors = facts.length ? await embed(facts, 'document') : []
  await db.transaction(async (tx) => {
    if ((await lockMemoryRevision(tx, orgId, opts.endUserId)) !== revision) return
    if (source) {
      const claimed = await tx
        .update(messages)
        .set({ memoryExtracted: true })
        .where(and(eq(messages.id, source.id), eq(messages.memoryExtracted, false)))
        .returning({ id: messages.id })
      if (!claimed.length) return
    }
    for (let i = 0; i < facts.length; i++) {
      await upsertMemory(tx, orgId, opts.agentId, opts.endUserId, facts[i]!, vectors[i]!, source)
    }
    if (facts.length) await pruneWithin(tx, orgId, opts.endUserId)
  })
  return usage
}

const factTime = sql`coalesce(${memories.sourceCreatedAt}, ${memories.updatedAt})`

async function upsertMemory(
  tx: MemoryTransaction,
  orgId: string,
  agentId: string,
  endUserId: string,
  fact: string,
  embedding: number[],
  source?: MemorySource,
): Promise<void> {
  const distance = cosineDistance(memories.embedding, embedding)
  const similarity = sql<number>`1 - (${distance})`
  // Deduplicate only against THIS user's own facts. Scoping by agent alone would
  // let one user's near-identical fact suppress (refresh instead of insert)
  // another user's — corrupting per-user memory.
  const [nearest] = await tx
    .select({ id: memories.id, similarity })
    .from(memories)
    .where(customerFacts(orgId, endUserId))
    // Exact search over one user's bounded set. A filtered approximate search
    // can miss the matching fact and bypass its ordering check by inserting.
    .orderBy(sql`(${distance}) + 0`, desc(factTime), desc(memories.id))
    .limit(1)

  const provenance = source ? { sourceCreatedAt: source.createdAt, sourceMessageId: source.id } : explicitEdit
  if (nearest && nearest.similarity >= DEDUP_SIMILARITY) {
    // Compare the user's original turn, not worker completion time. A stale
    // match is skipped without suppressing unrelated facts in the same turn.
    const newer = source
      ? sql`(${factTime}, ${memories.sourceMessageId}) < (${source.createdAt}::timestamptz, ${source.id}::uuid)`
      : undefined
    await tx
      .update(memories)
      .set({ fact, embedding, updatedAt: sql`now()`, ...provenance })
      .where(and(eq(memories.id, nearest.id), newer))
    return
  }
  await tx.insert(endUsers).values({ orgId, id: endUserId }).onConflictDoNothing()
  await tx.insert(memories).values({ orgId, agentId, endUserId, fact, embedding, ...provenance })
}

/** Bound memory growth: keep only the most-recently-updated facts per user. */
export async function pruneMemories(agentId: string, endUserId: string): Promise<void> {
  const orgId = await agentOrganization(agentId)
  await db.transaction(async (tx) => {
    await lockMemoryRevision(tx, orgId, endUserId)
    await pruneWithin(tx, orgId, endUserId)
  })
}
async function pruneWithin(tx: MemoryTransaction, orgId: string, endUserId: string): Promise<void> {
  const keep = tx
    .select({ id: memories.id })
    .from(memories)
    .where(customerFacts(orgId, endUserId))
    .orderBy(desc(factTime), desc(memories.sourceMessageId), desc(memories.id))
    .limit(env.MEMORY_MAX_PER_USER)
  await tx.delete(memories).where(and(customerFacts(orgId, endUserId), notInArray(memories.id, keep)))
}

function parseFacts(text: string): string[] {
  // Only a valid empty array means there is nothing to remember. Never put
  // provider output (which may contain private facts) in the error.
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('Invalid memory extraction JSON')
  }
  if (!Array.isArray(value) || !value.every((fact) => typeof fact === 'string' && fact.trim().length > 0)) {
    throw new Error('Invalid memory extraction facts')
  }
  return value.map((fact) => fact.trim())
}
