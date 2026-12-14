import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { AppEnv } from '../types'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { connectWhatsAppChannel, recordWhatsAppWebhook, updateWhatsAppChannel, verifyWhatsAppWebhook, WhatsAppChannelError } from '../services/whatsapp'
import { WhatsAppApiError } from '../lib/whatsapp'

// Mount this public router before protected wildcard subrouters.
export const whatsappWebhookRoute = new Hono<AppEnv>()
whatsappWebhookRoute.use('/webhooks/whatsapp/*', bodyLimit({ maxSize: 10 * 1024 * 1024, onError: c => c.json({ error: 'WhatsApp webhook is too large' }, 413) }))
whatsappWebhookRoute.get('/webhooks/whatsapp/:channelId', async c => {
  const challenge = c.req.query('hub.challenge')
  const token = c.req.query('hub.verify_token')
  if (c.req.query('hub.mode') !== 'subscribe' || !challenge || challenge.length > 1000 || !token || token.length > 256
    || !await verifyWhatsAppWebhook(c.req.param('channelId'), token)) return c.json({ error: 'Webhook verification failed' }, 403)
  return c.text(challenge)
})
whatsappWebhookRoute.post('/webhooks/whatsapp/:channelId', async c => {
  try {
    const raw = new Uint8Array(await c.req.arrayBuffer())
    await recordWhatsAppWebhook(c.req.param('channelId'), raw, c.req.header('x-hub-signature-256'))
    return c.json({ ok: true })
  } catch (error) {
    if (error instanceof WhatsAppChannelError) return c.json({ error: error.message }, error.status as 400 | 401 | 404)
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid WhatsApp webhook payload' }, 400)
    // No success acknowledgement until durable persistence and queue submission.
    return c.json({ error: 'WhatsApp webhook could not be queued; retry later' }, 503)
  }
})

export const whatsappManagementRoute = new Hono<AppEnv>()
whatsappManagementRoute.use('/agents/*', orgAuth)
whatsappManagementRoute.post('/agents/:id/channels/whatsapp', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const connection = await c.req.json().catch(() => null)
  try {
    return c.json(await connectWhatsAppChannel({ orgId: agent.orgId, agentId: agent.id, connection }), 201)
  } catch (error) {
    if (error instanceof z.ZodError) return c.json({ error: 'Invalid WhatsApp connection settings' }, 400)
    if (error instanceof WhatsAppChannelError || error instanceof WhatsAppApiError) return c.json({ error: error.message }, error.status as 400 | 409 | 502)
    throw error
  }
})
whatsappManagementRoute.patch('/agents/:id/channels/:channelId/whatsapp', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  try {
    return c.json(await updateWhatsAppChannel({ orgId: agent.orgId, agentId: agent.id, channelId: c.req.param('channelId'), settings: await c.req.json().catch(() => null) }))
  } catch (error) {
    if (error instanceof z.ZodError) return c.json({ error: 'Invalid WhatsApp connection settings' }, 400)
    if (error instanceof WhatsAppChannelError || error instanceof WhatsAppApiError) return c.json({ error: error.message }, error.status as 400 | 404 | 409 | 502)
    throw error
  }
})
