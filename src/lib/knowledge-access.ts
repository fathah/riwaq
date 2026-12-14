import type { Context } from 'hono'
import type { AppEnv } from '../types'
import type { knowledgeBases } from '../db/schema'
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
