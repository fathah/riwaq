import { Hono } from 'hono'
import { z } from 'zod'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import {
  createReminder,
  listReminders,
  getReminder,
  cancelReminder,
  listDeliveries,
  retryReminder,
  ReminderInputError,
} from '../services/reminders'
import type { AppEnv } from '../types'
import { parseReminderDateTime, validTimezone } from '../lib/reminder-time'

export const remindersRoute = new Hono<AppEnv>()
remindersRoute.use('*', orgAuth)

const createSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    message: z.string().min(1).max(4000).optional(),
    prompt: z.string().min(1).max(4000).optional(),
    dueAt: z.string().min(10).max(40), // ISO with an offset or local time + timezone
    timezone: z.string().max(100).refine(validTimezone, 'invalid IANA timezone').default('UTC'),
    recurrence: z.enum(['daily', 'weekly', 'monthly', 'yearly']).nullable().optional(),
    endUserId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })

const listStatus = z.enum(['scheduled', 'firing', 'completed', 'error', 'cancelled']).optional()

// Schedule a reminder for an agent. dueAt must be in the future.
remindersRoute.post('/agents/:id/reminders', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const parsed = createSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  const dueAt = parseReminderDateTime(parsed.data.dueAt, parsed.data.timezone)
  if (!dueAt) return c.json({ error: 'dueAt must be a valid ISO date/time; nonexistent daylight-saving times are rejected' }, 400)

  try {
    const row = await createReminder({
    orgId: agent.orgId,
    agentId: agent.id,
    dueAt,
    timezone: parsed.data.timezone,
    title: parsed.data.title,
    ...(parsed.data.message ? { message: parsed.data.message } : {}),
    ...(parsed.data.prompt ? { prompt: parsed.data.prompt } : {}),
    ...(parsed.data.recurrence !== undefined ? { recurrence: parsed.data.recurrence } : {}),
    ...(parsed.data.endUserId ? { endUserId: parsed.data.endUserId } : {}),
    ...(parsed.data.idempotencyKey ? { idempotencyKey: parsed.data.idempotencyKey } : {}),
  })
    return c.json(row, 201)
  } catch (error) {
    if (error instanceof ReminderInputError) return c.json({ error: error.message }, 400)
    throw error
  }
})

remindersRoute.get('/agents/:id/reminders', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const status = listStatus.safeParse(c.req.query('status') || undefined)
  if (!status.success) return c.json({ error: 'invalid status' }, 400)
  const { limit, offset } = pageParams((n) => c.req.query(n))
  return c.json(await listReminders(agent.id, status.data, limit, offset))
})

remindersRoute.get('/agents/:id/reminders/:rid', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const rid = c.req.param('rid')
  if (!isUuid(rid)) return c.json({ error: 'reminder not found' }, 404)

  const row = await getReminder(agent.id, rid)
  if (!row) return c.json({ error: 'reminder not found' }, 404)
  return c.json(row)
})

remindersRoute.delete('/agents/:id/reminders/:rid', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const rid = c.req.param('rid')
  if (!isUuid(rid)) return c.json({ error: 'reminder not found' }, 404)

  const ok = await cancelReminder(agent.id, rid)
  if (!ok) return c.json({ error: 'no cancellable reminder with that id' }, 404)
  return c.json({ ok: true, status: 'cancelled' })
})

remindersRoute.post('/agents/:id/reminders/:rid/retry', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('rid')
  if (!isUuid(id)) return c.json({ error: 'reminder not found' }, 404)
  if (!await retryReminder(agent.id, id)) return c.json({ error: 'no failed or abandoned reminder with that id' }, 404)
  return c.json({ ok: true, status: 'scheduled' })
})

// Delivery audit trail for one reminder.
remindersRoute.get('/agents/:id/reminders/:rid/deliveries', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const rid = c.req.param('rid')
  if (!isUuid(rid)) return c.json({ error: 'reminder not found' }, 404)
  const row = await getReminder(agent.id, rid)
  if (!row) return c.json({ error: 'reminder not found' }, 404)

  const { limit, offset } = pageParams((n) => c.req.query(n))
  return c.json(await listDeliveries(rid, limit, offset))
})
