import { Hono } from 'hono'
import { z } from 'zod'
import type { Context } from 'hono'
import type { AppEnv } from '../types'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { verifyEndUserToken } from '../lib/end-user-token'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import { parseReminderDateTime, validTimezone } from '../lib/reminder-time'
import { createSchedule, listSchedules, getSchedule, cancelSchedule, retrySchedule, listScheduleRuns, ScheduleInputError, type ScheduleScope } from '../services/schedules'

export const schedulesRoute = new Hono<AppEnv>()
schedulesRoute.use('*', orgAuth)

const createSchema = z.object({
  title: z.string().trim().min(1).max(200), prompt: z.string().trim().min(1).max(4000),
  timezone: z.string().max(100).refine(validTimezone, 'Use a valid IANA timezone'),
  cronExpression: z.string().trim().min(1).max(200).optional(),
  runAt: z.string().min(16).max(40).regex(/T\d{2}:\d{2}/, 'Provide an explicit date and time').optional(),
  endUserId: z.string().min(1).max(500).optional(), idempotencyKey: z.string().min(1).max(200).optional(),
}).strict().refine(value => !!value.cronExpression !== !!value.runAt, 'Provide exactly one of cronExpression or runAt')

class ScopeError extends Error { constructor(message: string, public status: 400 | 401 | 403) { super(message) } }
function identity(c: Context<AppEnv>, orgId: string, requested?: string): string | undefined {
  const token = c.req.header('x-end-user-token')
  if (!token) return requested
  let sub: string
  try { sub = verifyEndUserToken(token, orgId).sub }
  catch { throw new ScopeError('Invalid end-user token', 401) }
  if (requested !== undefined && requested !== sub) throw new ScopeError('Customer scope does not match end-user identity', 403)
  return sub
}

async function scope(c: Context<AppEnv>, requested?: string): Promise<ScheduleScope | null> {
  const agent = await getAgentInOrg(c.req.param('id') ?? '', c.get('orgId'))
  if (!agent) return null
  return { orgId: agent.orgId, agentId: agent.id, endUserId: identity(c, agent.orgId, requested) }
}

schedulesRoute.onError((error, c) => {
  if (error instanceof ScopeError) return c.json({ error: error.message }, error.status)
  if (error instanceof ScheduleInputError) return c.json({ error: error.message }, 400)
  throw error
})

schedulesRoute.post('/agents/:id/schedules', async c => {
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const owner = await scope(c, parsed.data.endUserId)
  if (!owner) return c.json({ error: 'agent not found' }, 404)
  if (!owner.endUserId) return c.json({ error: 'endUserId is required' }, 400)
  const runAt = parsed.data.runAt ? parseReminderDateTime(parsed.data.runAt, parsed.data.timezone) : undefined
  if (parsed.data.runAt && !runAt) return c.json({ error: 'Invalid date/time or nonexistent daylight-saving time' }, 400)
  const created = await createSchedule({ ...parsed.data, ...owner, endUserId: owner.endUserId, runAt: runAt ?? undefined,
    requireDelivery: !!c.req.header('x-end-user-token') })
  return c.json(created, 201)
})

schedulesRoute.get('/agents/:id/schedules', async c => {
  const owner = await scope(c, c.req.query('endUserId'))
  if (!owner) return c.json({ error: 'agent not found' }, 404)
  const status = z.enum(['active', 'completed', 'cancelled', 'error']).optional().safeParse(c.req.query('status') || undefined)
  if (!status.success) return c.json({ error: 'Invalid schedule status' }, 400)
  const { limit, offset } = pageParams(name => c.req.query(name))
  return c.json(await listSchedules(owner, status.data, limit, offset))
})

schedulesRoute.get('/agents/:id/schedules/:scheduleId', async c => {
  const owner = await scope(c)
  if (!owner) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('scheduleId')
  if (!isUuid(id)) return c.json({ error: 'schedule not found' }, 404)
  const row = await getSchedule(owner, id)
  if (!row) return c.json({ error: 'schedule not found' }, 404)
  return c.json(row)
})

schedulesRoute.delete('/agents/:id/schedules/:scheduleId', async c => {
  const owner = await scope(c)
  if (!owner) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('scheduleId')
  if (!isUuid(id) || !await cancelSchedule(owner, id)) return c.json({ error: 'No cancellable schedule found' }, 404)
  return c.json({ ok: true, status: 'cancelled' })
})

schedulesRoute.get('/agents/:id/schedules/:scheduleId/runs', async c => {
  const owner = await scope(c)
  if (!owner) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('scheduleId')
  if (!isUuid(id)) return c.json({ error: 'schedule not found' }, 404)
  const { limit, offset } = pageParams(name => c.req.query(name))
  const runs = await listScheduleRuns(owner, id, limit, offset)
  if (!runs) return c.json({ error: 'schedule not found' }, 404)
  return c.json(runs)
})

schedulesRoute.post('/agents/:id/schedules/:scheduleId/retry', async c => {
  const owner = await scope(c)
  if (!owner) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('scheduleId')
  if (!isUuid(id) || !await retrySchedule(owner, id)) return c.json({ error: 'No failed or abandoned schedule found' }, 404)
  return c.json({ ok: true, status: 'active' }, 202)
})
