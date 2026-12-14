import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { agentChannels, channelEvents } from '../db/schema'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import { channelEventQueueState, retryChannelEvent } from '../lib/queue'
import { getAgentInOrg } from '../db/guards'
import { orgAuth } from '../middleware/auth'
import type { AppEnv } from '../types'
import {
  ChannelError,
  connectTelegramChannel,
  disconnectChannel,
  listChannels,
} from '../services/channels'

export const channelsRoute = new Hono<AppEnv>()
channelsRoute.use('/channels', orgAuth)
channelsRoute.use('/agents/*', orgAuth)

const tokenSchema = z.object({ token: z.string().min(1).max(200) })

channelsRoute.get('/channels', async (c) => c.json(await listChannels(c.get('orgId'))))

channelsRoute.get('/agents/:id/channels', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  return c.json(await listChannels(agent.orgId, agent.id))
})

channelsRoute.get('/agents/:id/channel-events', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const { limit, offset } = pageParams(name => c.req.query(name))
  const rows = await db.select({ id: channelEvents.id, channelId: channelEvents.channelId,
    status: channelEvents.status, lastError: channelEvents.lastError, createdAt: channelEvents.createdAt, processedAt: channelEvents.processedAt })
    .from(channelEvents).innerJoin(agentChannels, eq(agentChannels.id, channelEvents.channelId))
    .where(and(eq(agentChannels.agentId, agent.id), eq(agentChannels.orgId, agent.orgId)))
    .orderBy(desc(channelEvents.createdAt), desc(channelEvents.id)).limit(limit).offset(offset)
  return c.json(await Promise.all(rows.map(async event => ({ ...event, ...await channelEventQueueState(event.id) }))))
})

channelsRoute.post('/agents/:id/channel-events/:eventId/retry', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('eventId')
  if (!isUuid(id)) return c.json({ error: 'event not found' }, 404)
  const [event] = await db.select({ status: channelEvents.status, channelStatus: agentChannels.status })
    .from(channelEvents).innerJoin(agentChannels, eq(agentChannels.id, channelEvents.channelId))
    .where(and(eq(channelEvents.id, id), eq(agentChannels.agentId, agent.id), eq(agentChannels.orgId, agent.orgId))).limit(1)
  if (!event) return c.json({ error: 'event not found' }, 404)
  if (event.status === 'processed' || event.channelStatus !== 'active' || !await retryChannelEvent(id))
    return c.json({ error: 'Event is already queued, processing, completed, or its channel is inactive' }, 409)
  return c.json({ ok: true, status: 'pending' }, 202)
})

channelsRoute.post('/agents/:id/channels/telegram', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const parsed = tokenSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  try {
    return c.json(await connectTelegramChannel({ orgId: agent.orgId, agentId: agent.id, token: parsed.data.token }), 201)
  } catch (error) {
    if (error instanceof ChannelError) return c.json({ error: error.message }, error.status as 400 | 409 | 502)
    throw error
  }
})

channelsRoute.delete('/agents/:id/channels/:channelId', async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  try {
    return c.json(await disconnectChannel({
      orgId: agent.orgId,
      agentId: agent.id,
      channelId: c.req.param('channelId'),
    }))
  } catch (error) {
    if (error instanceof ChannelError) return c.json({ error: error.message }, error.status as 400 | 404)
    throw error
  }
})
