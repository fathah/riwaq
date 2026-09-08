import { Hono } from 'hono'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { sql } from '../db/client'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import type { AppEnv } from '../types'

export const learningJobsRoute = new Hono<AppEnv>()
learningJobsRoute.use('/agents/:id/learning-jobs', orgAuth)
learningJobsRoute.use('/agents/:id/learning-jobs/*', orgAuth)

learningJobsRoute.get('/agents/:id/learning-jobs', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const { limit, offset } = pageParams(n => c.req.query(n))
  const rows = await sql`SELECT job.message_id AS "messageId", job.attempts,
    CASE WHEN job.completed_at IS NOT NULL THEN 'completed'
      WHEN job.leased_until > now() THEN 'processing'
      WHEN job.attempts >= 5 THEN 'error' ELSE 'pending' END AS status,
    job.next_attempt_at AS "nextAttemptAt", job.last_error AS "lastError"
    FROM learning_jobs job JOIN messages m ON m.id = job.message_id
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.agent_id = ${agent.id} ORDER BY m.created_at DESC LIMIT ${limit} OFFSET ${offset}`
  return c.json(rows)
})

learningJobsRoute.post('/agents/:id/learning-jobs/:messageId/retry', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('messageId')
  if (!isUuid(id)) return c.json({ error: 'job not found' }, 404)
  const rows = await sql`UPDATE learning_jobs job SET attempts = 0, next_attempt_at = now(), leased_until = NULL, lease_token = NULL, last_error = NULL
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE job.message_id = ${id} AND m.id = job.message_id AND c.agent_id = ${agent.id}
      AND job.completed_at IS NULL AND (job.leased_until IS NULL OR job.leased_until < now())
    RETURNING job.message_id`
  if (!rows.length) return c.json({ error: 'No retryable job with that ID' }, 404)
  return c.json({ ok: true, status: 'pending' }, 202)
})
