import { and, inArray, eq, isNull, or, sql, cosineDistance } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, chunks, documents, knowledgeBases } from '../db/schema'
import { env } from '../env'

export type RetrievedChunk = {
  id: string
  content: string
  documentId: string
  documentName: string
  knowledgeBaseId: string
  kbName: string
  similarity: number
}

/**
 * An agent can read its default KB and organization-wide shared knowledge.
 * A private customer turn can additionally read that customer's KBs owned by
 * this agent. Omitting customer scope or using group delivery excludes them.
 */
export type KnowledgeScope = { endUserId?: string; visibility?: 'private' | 'group' }

function scopePredicate(agentId: string, scope: KnowledgeScope) {
  return or(
    and(isNull(knowledgeBases.endUserId), or(eq(knowledgeBases.isDefault, false), eq(knowledgeBases.agentId, agentId))),
    scope.endUserId && scope.visibility !== 'group'
      ? and(eq(knowledgeBases.agentId, agentId), eq(knowledgeBases.endUserId, scope.endUserId))
      : undefined,
  )
}

export async function resolveAgentKbIds(agentId: string, scope: KnowledgeScope = {}): Promise<string[]> {
  const [agent] = await db
    .select({ orgId: agents.orgId })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1)
  if (!agent) return []

  const rows = await db
    .select({ kbId: knowledgeBases.id })
    .from(knowledgeBases)
    .where(
      and(
        eq(knowledgeBases.orgId, agent.orgId),
        scopePredicate(agentId, scope),
      ),
    )
  return rows.map((r) => r.kbId)
}

/**
 * Top-k chunks by cosine similarity, restricted to the agent's KB set. Joins
 * document + KB names so callers can build citations showing the source.
 */
export async function searchChunks(
  agentId: string,
  queryEmbedding: number[],
  k = 6,
  scope: KnowledgeScope = {},
): Promise<RetrievedChunk[]> {
  const kbIds = await resolveAgentKbIds(agentId, scope)
  if (kbIds.length === 0) return []

  // CRITICAL: order by the raw cosine DISTANCE ascending (`embedding <=> query`).
  // Only this exact shape lets the planner use the HNSW index. Ordering by
  // `1 - distance DESC` (arithmetic-wrapped, reversed) forces a full scan + sort —
  // fine on a toy table, catastrophic once a tenant's KB set holds real volume.
  // Similarity is derived in the projection for display/thresholding only.
  const distance = cosineDistance(chunks.embedding, queryEmbedding)
  const similarity = sql<number>`1 - (${distance})`

  const rows = await db.transaction(async (tx) => {
    // Raise the ANN candidate list so the per-KB filter doesn't starve recall
    // (the classic filtered-HNSW cliff). SET LOCAL is scoped to this transaction.
    await tx.execute(sql.raw(`SET LOCAL hnsw.ef_search = ${env.RETRIEVAL_HNSW_EF_SEARCH}`))
    return tx
      .select({
        id: chunks.id,
        content: chunks.content,
        documentId: chunks.documentId,
        documentName: documents.name,
        knowledgeBaseId: chunks.knowledgeBaseId,
        kbName: knowledgeBases.name,
        similarity,
      })
      .from(chunks)
      .innerJoin(documents, eq(documents.id, chunks.documentId))
      .innerJoin(knowledgeBases, eq(knowledgeBases.id, chunks.knowledgeBaseId))
      .innerJoin(agents, and(eq(agents.id, agentId), eq(knowledgeBases.orgId, agents.orgId)))
      // Recheck the current owner on the final query, not only the KB-ID lookup:
      // customer identity merges may reassign a KB while retrieval is preparing.
      .where(and(inArray(chunks.knowledgeBaseId, kbIds), eq(documents.status, 'ready'), scopePredicate(agentId, scope)))
      .orderBy(distance)
      .limit(k)
  })

  // Post-filter: drop weakly-relevant chunks below RETRIEVAL_MIN_SIMILARITY
  // (reduces cost, prompt-injection surface, and fabricated citations), then pack
  // under a character budget so the prompt can't grow unbounded. The total injected
  // content never exceeds the budget — even a single oversized top hit is truncated
  // rather than blowing past it.
  const out: RetrievedChunk[] = []
  let budget = env.RETRIEVAL_CHAR_BUDGET
  for (const r of rows) {
    if (r.similarity < env.RETRIEVAL_MIN_SIMILARITY) continue
    if (budget <= 0) break
    const content = r.content.length > budget ? r.content.slice(0, budget) : r.content
    out.push({ ...r, content })
    budget -= content.length
  }
  return out
}
