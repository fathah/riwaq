import { and, eq, ne, or, sql, cosineDistance } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, chunks, documents, knowledgeBases } from '../db/schema'
import { env } from '../env'
import { approvedPublication, businessKnowledge } from '../lib/knowledge-access'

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
 * A private customer turn can additionally read that customer's KBs across
 * agents in its organization. Group delivery and anonymous searches exclude them.
 */
export type KnowledgeScope = { endUserId?: string; visibility?: 'private' | 'group' }

function scopePredicate(agentId: string, scope: KnowledgeScope) {
  return or(
    businessKnowledge(agentId),
    scope.endUserId && scope.visibility !== 'group'
      ? eq(knowledgeBases.endUserId, scope.endUserId)
      : undefined,
  )
}

export async function resolveAgentKbIds(agentId: string, scope: KnowledgeScope = {}): Promise<string[]> {
  const rows = await db
    .select({ kbId: knowledgeBases.id })
    .from(knowledgeBases)
    .innerJoin(agents, and(eq(agents.id, agentId), eq(knowledgeBases.orgId, agents.orgId)))
    .where(scopePredicate(agentId, scope))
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
    // Resolve ownership in the same statement as the content. This also
    // avoids expanding every visible KB into a separate SQL parameter.
    const scoped = () => tx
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
      .innerJoin(documents, and(eq(documents.id, chunks.documentId), eq(documents.knowledgeBaseId, chunks.knowledgeBaseId)))
      .innerJoin(knowledgeBases, eq(knowledgeBases.id, chunks.knowledgeBaseId))
      .innerJoin(agents, and(eq(agents.id, agentId), eq(knowledgeBases.orgId, agents.orgId)))
      .where(and(
        sql`NOT ('search_knowledge' = ANY(${agents.disabledCapabilities}))`,
        scopePredicate(agentId, scope),
        eq(documents.status, 'ready'),
        or(ne(documents.source, 'learned'), approvedPublication()),
      ))
    const approximate = await scoped().orderBy(distance).limit(k)
    if (approximate.length === k) return approximate

    // The global HNSW candidate window can consist entirely of other tenants'
    // documents. On a short result, order exactly within the same access scope.
    // Adding zero prevents Postgres from choosing the same ANN scan again.
    return scoped().orderBy(sql`(${distance}) + 0`, chunks.id).limit(k)
  })

  // Post-filter: drop weakly-relevant chunks below RETRIEVAL_MIN_SIMILARITY
  // (reduces cost, prompt-injection surface, and fabricated citations), then pack
  // under a character budget so the prompt can't grow unbounded. The total injected
  // content never exceeds the budget — even a single oversized top hit is truncated
  // rather than blowing past it.
  const out: RetrievedChunk[] = []
  let budget = env.RETRIEVAL_CHAR_BUDGET
  for (const r of rows) {
    if (!Number.isFinite(r.similarity) || r.similarity < env.RETRIEVAL_MIN_SIMILARITY) continue
    if (budget <= 0) break
    const content = r.content.length > budget ? r.content.slice(0, budget) : r.content
    out.push({ ...r, content })
    budget -= content.length
  }
  return out
}
