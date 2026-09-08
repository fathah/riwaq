import { Hono } from 'hono'
import { z } from 'zod'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import {
  listLearnedAnswers,
  approveLearnedAnswer,
  rejectLearnedAnswer,
  getLearningReport,
  retryLearnedAnswer,
} from '../services/learning'
import type { AppEnv } from '../types'

// Operator-facing self-learning surface. Authenticated with the org API key (the
// operator), so end users — who only hold end-user tokens — can never approve or
// reject learned knowledge.
export const learningRoute = new Hono<AppEnv>()
learningRoute.use('*', orgAuth)
// Management endpoints expose raw review material and authorize publication.
// Reject end-user scoped proxy requests even when they carry the org transport key.
learningRoute.use('*', async (c, next) => {
  const isManagement = /^\/agents\/[^/]+\/(?:learned-answers(?:\/|$)|analytics\/learning$)/.test(c.req.path)
  if (isManagement && c.req.header('x-end-user-token')) return c.json({ error: 'operator access required' }, 403)
  await next()
})

const reviewSchema = z.object({
  question: z.string().trim().min(1).max(20_000),
  answer: z.string().trim().min(1).max(20_000),
  confirmShared: z.literal(true),
})

const statusSchema = z.enum(['pending', 'publishing', 'approved', 'rejected']).optional()

// The learning report: knowledge gaps, answer coverage, learned-answer pipeline.
learningRoute.get('/agents/:id/analytics/learning', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  return c.json(await getLearningReport(agent.id))
})

// List learned-answer candidates (optionally filtered by status).
learningRoute.get('/agents/:id/learned-answers', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const parsedStatus = statusSchema.safeParse(c.req.query('status') || undefined)
  if (!parsedStatus.success) return c.json({ error: 'invalid status' }, 400)

  const { limit, offset } = pageParams((n) => c.req.query(n))
  return c.json(await listLearnedAnswers(agent.id, parsedStatus.data, limit, offset))
})

// Operator approves a candidate → it is promoted into the agent's knowledge base.
learningRoute.post('/agents/:id/learned-answers/:laId/approve', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const laId = c.req.param('laId')
  if (!isUuid(laId)) return c.json({ error: 'learned answer not found' }, 404)

  const parsed = reviewSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const result = await approveLearnedAnswer(agent.id, laId, parsed.data)
  if (result === 'noop') return c.json({ error: 'no pending learned answer with that id' }, 404)
  return c.json({ ok: true, status: 'publishing' }, 202)
})

// Operator rejects a candidate → never re-clustered or promoted.
learningRoute.post('/agents/:id/learned-answers/:laId/reject', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const laId = c.req.param('laId')
  if (!isUuid(laId)) return c.json({ error: 'learned answer not found' }, 404)

  const ok = await rejectLearnedAnswer(agent.id, laId)
  if (!ok) return c.json({ error: 'no pending learned answer with that id' }, 404)
  return c.json({ ok: true, status: 'rejected' })
})

// Retry the saved reviewed publication; leases prevent overlapping attempts.
learningRoute.post('/agents/:id/learned-answers/:laId/retry', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const laId = c.req.param('laId')
  if (!isUuid(laId)) return c.json({ error: 'learned answer not found' }, 404)
  const ok = await retryLearnedAnswer(agent.id, laId)
  if (!ok) return c.json({ error: 'publication is not retryable or is already in progress' }, 409)
  return c.json({ ok: true, status: 'publishing' }, 202)
})
