import type { Context } from 'hono'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import type { AppEnv } from '../types'
import { documents, knowledgeBases } from '../db/schema'
import { verifyEndUserToken } from './end-user-token'

export class KnowledgeAccessError extends Error {
  constructor(message: string, readonly status: 401 | 403 | 404) { super(message) }
}

/** Absence means organization operator; a supplied token must always verify. */
export function knowledgeCustomer(c: Context<AppEnv>): string | undefined {
  const token = c.req.header('x-end-user-token')
  if (!token) return undefined
  try { return verifyEndUserToken(token, c.get('orgId')).sub }
  catch { throw new KnowledgeAccessError('invalid end-user token', 401) }
}

/** Pair with an organization predicate. A customer's collection is personal,
 * even if the originating agent no longer exists. */
export function businessKnowledge(agentId: string) {
  return and(
    isNull(knowledgeBases.endUserId),
    or(
      and(eq(knowledgeBases.isDefault, false), isNull(knowledgeBases.agentId)),
      and(eq(knowledgeBases.isDefault, true), eq(knowledgeBases.agentId, agentId)),
    ),
  )
}

/** Learned documents can become ready just before their publisher marks the
 * answer approved. Check the live review and its owner in the content query. */
export function approvedPublication() {
  return and(
    eq(documents.source, 'learned'),
    eq(documents.status, 'ready'),
    sql`EXISTS (
      SELECT 1 FROM learned_answers publication
      JOIN knowledge_bases owner ON owner.agent_id = publication.agent_id AND owner.org_id = publication.org_id
      WHERE publication.promoted_document_id = ${documents.id}
        AND owner.id = ${documents.knowledgeBaseId} AND owner.is_default AND owner.end_user_id IS NULL
        AND publication.status = 'approved' AND publication.reviewed_at IS NOT NULL
    )`,
  )
}

export function assertKnowledgeAccess(
  kb: typeof knowledgeBases.$inferSelect,
  customer: string | undefined,
  write = false,
): void {
  if (customer === undefined) return
  if (kb.endUserId !== null && kb.endUserId !== customer)
    throw new KnowledgeAccessError('knowledge base not found', 404)
  if (write && kb.endUserId !== customer)
    throw new KnowledgeAccessError('organization operator access required for shared knowledge changes', 403)
}
