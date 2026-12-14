import { Hono } from 'hono'
import { z } from 'zod'
import { orgAuth } from '../middleware/auth'
import { isUuid } from '../lib/uuid'
import { verifyEndUserToken } from '../lib/end-user-token'
import { isProd } from '../env'
import { captureUpvote, retractUpvote } from '../services/learning'
import { checkFeedback, getCorrection, saveFeedback } from '../services/corrections'
import type { AppEnv } from '../types'

export const feedbackRoute = new Hono<AppEnv>()
feedbackRoute.use('*', orgAuth)
const schema = z.discriminatedUnion('rating', [
  z.object({ rating: z.literal('up'), correction: z.undefined().optional() }),
  z.object({ rating: z.literal('down'), correction: z.string().trim().min(1).max(2000)
    .refine(text => !text.includes('\0')).nullable().optional() }),
])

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

  const { row, checkRevision } = await saveFeedback({ orgId, endUserId, messageId, ...parsed.data })
  if (!row) return c.json({ error: 'message not found' }, 404)
  if (!row.completed) return c.json({ error: 'feedback requires a completed answer' }, 409)
  if (parsed.data.correction !== undefined && !row.queryKey)
    return c.json({ error: 'corrections require a private interactive answer with a linked question' }, 409)

  if (parsed.data.rating === 'down') {
    await retractUpvote(row.agentId, row.endUserId, row.id)
    if (row.queryKey) {
      if (checkRevision) await checkFeedback(orgId, row, checkRevision)
      return c.json({ ok: true, correction: await getCorrection(row.agentId, row.endUserId, row.queryKey, row.id) })
    }
  } else if (row.question) {
    // Only the original assistant text and its explicitly linked question can
    // enter review. A customer's private correction never becomes a candidate.
    await captureUpvote({ orgId, agentId: row.agentId, endUserId: row.endUserId,
      question: row.question, answer: row.answer, messageId: row.id })
  }
  return c.json({ ok: true })
})
