import { Hono } from 'hono'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, conversations, messages } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { isUuid } from '../lib/uuid'
import { verifyEndUserToken } from '../lib/end-user-token'
import { isProd } from '../env'
import { captureUpvote, retractUpvote } from '../services/learning'
import type { AppEnv } from '../types'

export const feedbackRoute = new Hono<AppEnv>()
feedbackRoute.use('*', orgAuth)
const schema = z.object({ rating: z.enum(['up', 'down']) })

feedbackRoute.post('/messages/:id/feedback', async (c) => {
  const orgId = c.get('orgId')
  const messageId = c.req.param('id')
  if (!isUuid(messageId)) return c.json({ error: 'message not found' }, 404)
  const parsed = schema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  let endUserId: string | undefined
  const identityToken = c.req.header('x-end-user-token')
  if (identityToken) {
    try {
      endUserId = verifyEndUserToken(identityToken, orgId).sub
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'invalid end-user token' }, 401)
    }
  } else if (isProd && !c.get('adminScoped')) {
    return c.json({ error: 'X-End-User-Token is required in production' }, 401)
  }

  const [row] = await db.select({
    id: messages.id, content: messages.content, conversationId: messages.conversationId,
    replyToMessageId: messages.replyToMessageId, completed: messages.completed,
    agentId: conversations.agentId, endUserId: conversations.endUserId,
  }).from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(agents, eq(agents.id, conversations.agentId))
    .where(and(eq(messages.id, messageId), eq(agents.orgId, orgId), eq(messages.role, 'assistant'),
      ...(endUserId ? [eq(conversations.endUserId, endUserId)] : [])))
    .limit(1)
  if (!row) return c.json({ error: 'message not found' }, 404)
  if (!row.completed) return c.json({ error: 'feedback requires a completed answer' }, 409)

  await db.update(messages).set({ feedback: parsed.data.rating }).where(eq(messages.id, messageId))
  if (parsed.data.rating === 'down') {
    await retractUpvote(row.agentId, row.endUserId, row.id)
  } else if (row.replyToMessageId) {
    // A persisted turn link is reliable even when concurrent messages share a
    // timestamp. Legacy answers lacking a link remain rateable but are not learned.
    const [question] = await db.select({ content: messages.content }).from(messages)
      .where(and(eq(messages.id, row.replyToMessageId), eq(messages.conversationId, row.conversationId),
        eq(messages.role, 'user'))).limit(1)
    if (question) {
      // Await capture so clients can retry a failed write. The vote operation is
      // idempotent; a crash after feedback but before capture is repairable.
      await captureUpvote({ orgId, agentId: row.agentId, endUserId: row.endUserId,
        question: question.content, answer: row.content, messageId: row.id })
    }
  }
  return c.json({ ok: true })
})
