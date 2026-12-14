import { logError } from '../lib/log-error'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { prepareChatTurn, runPrepared, streamPrepared, ChatError } from '../services/chat'
import { serializeResult, createStreamSerializer, parseFormat } from '../serializers'
import type { AppEnv } from '../types'
import { isProd } from '../env'
import { verifyEndUserToken } from '../lib/end-user-token'
import { InvalidProviderApiKeyError } from '../lib/provider-api-key'

export const chatRoute = new Hono<AppEnv>()
chatRoute.use('*', orgAuth)

const chatSchema = z.object({
  conversationId: z.string().uuid().optional(),
  endUserId: z.string().min(1).optional(),
  message: z.string().min(1).max(20_000),
  timezone: z.string().max(100).optional(),
})

// Native contract (our own shape, in and out). `?format=openai` projects the same
// canonical result to the OpenAI shape via the shared serializer.
chatRoute.post('/agents/:id/chat', async (c) => {
  const orgId = c.get('orgId')
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const parsed = chatSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  let endUserId = parsed.data.endUserId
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
  if (!endUserId) return c.json({ error: 'endUserId is required' }, 400)

  const format = parseFormat(c.req.query('format'))
  const requestKey = c.req.header('idempotency-key')?.trim()
  if (requestKey && requestKey.length > 200) return c.json({error:'Idempotency-Key is too long'},400)
  const input = {
    agent,
    endUserId,
    message: parsed.data.message,
    timezone: parsed.data.timezone,
    ...(requestKey ? {requestKey:`http:${requestKey}`} : {}),
    ...(parsed.data.conversationId ? { conversationId: parsed.data.conversationId } : {}),
  }

  // Prepare BEFORE opening any stream so pre-flight failures (quota 429, unknown
  // conversation 404, identity mismatch 403) return a real HTTP status instead of
  // an error event on a 200 SSE response.
  let prepared
  try {
    prepared = await prepareChatTurn(input)
  } catch (err) {
    if (err instanceof ChatError && err.status === 503) return c.json({ error: err.message, code: 'embedding_unavailable' }, 503)
    if (err instanceof ChatError) return c.json({ error: err.message }, err.status as 400 | 403 | 404 | 409 | 429)
    if (err instanceof InvalidProviderApiKeyError) return c.json({ error: err.message }, 400)
    throw err
  }

  if (c.req.query('stream') === '1') {
    const ser = createStreamSerializer(format, { model: agent.id, includeUsage: true })
    return streamSSE(c, async (sse) => {
      const controller = new AbortController()
      sse.onAbort(() => controller.abort())
      try {
        for await (const ev of streamPrepared(prepared, { signal: controller.signal })) {
          for (const frame of ser.frames(ev)) await sse.writeSSE(frame)
        }
      } catch (err) {
        const message = err instanceof ChatError ? err.message : 'internal error'
        await sse.writeSSE({ event: 'error', data: JSON.stringify({ error: message }) })
      }
    })
  }

  try {
    const result = await runPrepared(prepared, { signal: c.req.raw.signal })
    return c.json(serializeResult(result, format, agent.id) as object)
  } catch (err) {
    if ((err as {status?:number}).status === 409) return c.json({error:'Idempotency key conflicts with an active or different request'},409)
    logError('chat.model_failed', err, { requestId: c.get('requestId'), resourceId: agent.id })
    return c.json({ error: 'The chat model did not respond. Check the organization’s model and API key in Settings.' }, 502)
  }
})
