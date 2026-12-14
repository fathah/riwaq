import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
const model = vi.hoisted(() => ({ complete: vi.fn(), rateLimit: vi.fn(async () => ({ allowed: true, remaining: 999, retryAfter: 0 })) }))
vi.mock('../src/lib/embeddings', () => ({ EMBEDDING_DIM: 8, embed: async (s: string[]) => s.map(() => [1,0,0,0,0,0,0,0]), embedOne: async () => [1,0,0,0,0,0,0,0] }))
vi.mock('../src/lib/llm', async original => ({ ...await original<typeof import('../src/lib/llm')>(), complete: model.complete }))
vi.mock('../src/lib/rate-limit', () => ({ checkRateLimit: model.rateLimit }))
import { app } from '../src/index'
import { migrate } from '../src/db/migrate'
import { db, sql } from '../src/db/client'
import { agentChannels, channelEvents, channelSessions, agents, endUsers } from '../src/db/schema'
import { eq } from 'drizzle-orm'
import {
  renderTelegramMarkdown,
  sendTelegramMessage,
  startTelegramTyping,
} from '../src/lib/telegram'
import { conversationForChannel, processChannelEvent, recordTelegramUpdate } from '../src/services/channels'
import { budgetHistory } from '../src/services/chat'
import { startTelegramPolling, stopTelegramPolling } from '../src/services/telegram-polling'
import { createMemory } from '../src/services/memory'
import { hasPrivateReminderDestination } from '../src/services/reminders'
import { connectEndUser } from '../src/services/users'
import { env } from '../src/env'

async function api(method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { status: response.status, json: await response.json().catch(() => null) as any }
}

const token = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
let key: string
let agentId: string
let channelId: string
const telegramCalls: Array<{ method: string; body: Record<string, any> }> = []
const pendingUpdates: Array<Record<string, unknown>> = []
let rejectNextFormattedMessage = false

beforeAll(async () => {
  await migrate()
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = url.split('/').pop() ?? ''
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>
    telegramCalls.push({ method, body })
    if (method === 'getMe') {
      return Response.json({ ok: true, result: { id: 9001, is_bot: true, first_name: 'Riwaq Test', username: 'riwaq_test_bot' } })
    }
    if (method === 'getUpdates') {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return Response.json({ ok: true, result: pendingUpdates.splice(0) })
    }
    if (method === 'sendMessage' && body.parse_mode === 'HTML' && rejectNextFormattedMessage) {
      rejectNextFormattedMessage = false
      return Response.json(
        { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
        { status: 400 },
      )
    }
    return Response.json({ ok: true, result: true })
  }))

  const org = (await api('POST', '/organizations', 'test-admin-token', { name: 'channels-org' })).json
  key = org.apiKey
  agentId = (await api('POST', '/agents', key, { name: 'telegram-agent' })).json.agent.id
})

afterAll(async () => {
  await stopTelegramPolling()
  vi.unstubAllGlobals()
  await sql.end({ timeout: 5 })
})

describe('Telegram channel management', () => {
  it('verifies the bot, clears stale webhooks, and never returns credentials', async () => {
    const response = await api('POST', `/agents/${agentId}/channels/telegram`, key, { token })
    expect(response.status).toBe(201)
    expect(response.json).toMatchObject({ agentId, provider: 'telegram', externalUsername: 'riwaq_test_bot', status: 'active' })
    expect(JSON.stringify(response.json)).not.toContain(token)
    expect(JSON.stringify(response.json)).not.toContain('credential')
    channelId = response.json.id

    expect(telegramCalls.some((call) => call.method === 'deleteWebhook')).toBe(true)
    expect(telegramCalls.some((call) => call.method === 'setWebhook')).toBe(false)

    const listed = await api('GET', '/channels', key)
    expect(listed.status).toBe(200)
    expect(listed.json).toEqual([expect.objectContaining({ id: channelId, agentId })])
    expect(JSON.stringify(listed.json)).not.toContain(token)
    const [stored] = await db
      .select({ credential: agentChannels.credential, encrypted: agentChannels.credentialEncrypted })
      .from(agentChannels)
      .where(eq(agentChannels.id, channelId))
    expect(stored?.encrypted).toBe(true)
    expect(stored?.credential).not.toContain(token)
  })

  it('receives messages through outbound polling and runs the canonical channel worker', async () => {
    pendingUpdates.push({
      update_id: 101,
      message: {
        message_id: 501,
        text: '/help',
        from: { id: 42, is_bot: false, first_name: 'Local User' },
        chat: { id: 42, type: 'private' },
      },
    })
    await startTelegramPolling()
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [event] = await db
        .select({ status: channelEvents.status })
        .from(channelEvents)
        .where(eq(channelEvents.providerEventId, '101'))
      if (event?.status === 'processed') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await stopTelegramPolling()

    const [event] = await db.select().from(channelEvents).where(eq(channelEvents.providerEventId, '101'))
    expect(event?.status).toBe('processed')
    expect(event?.responseText).toContain('powered by Riwaq')
    expect(telegramCalls.some((call) => call.method === 'getUpdates')).toBe(true)
    expect(telegramCalls.some((call) => call.method === 'sendMessage' && call.body.parse_mode === 'HTML')).toBe(true)
  })

  it('allows a repeated poll to recover an event that was stored but not queued', async () => {
    const first = await recordTelegramUpdate(channelId, { update_id: 102 })
    const retry = await recordTelegramUpdate(channelId, { update_id: 102 })
    expect(retry).toEqual({ eventId: first.eventId, shouldEnqueue: true })
    await db.delete(channelEvents).where(eq(channelEvents.id, first.eventId))
  })

  it('deduplicates Telegram update IDs', async () => {
    const first = await recordTelegramUpdate(channelId, { update_id: 103 })
    const retry = await recordTelegramUpdate(channelId, { update_id: 103 })
    expect(retry.eventId).toBe(first.eventId)
    const events = await db.select().from(channelEvents).where(eq(channelEvents.providerEventId, '103'))
    expect(events).toHaveLength(1)
    await db.delete(channelEvents).where(eq(channelEvents.id, first.eventId))
  })

  it('reuses active context but rotates after inactivity or the turn cap', async () => {
    const input = {
      channelId,
      agentId,
      externalChatId: '77',
      externalUserId: '77',
      endUserId: 'telegram:77',
    }
    const first = await conversationForChannel(input)
    const second = await conversationForChannel(input)
    expect(second).toBe(first)

    let [session] = await db.select().from(channelSessions).where(eq(channelSessions.externalChatId, '77'))
    expect(session?.turnCount).toBe(2)

    await db
      .update(channelSessions)
      .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
      .where(eq(channelSessions.id, session!.id))
    const afterIdle = await conversationForChannel(input)
    expect(afterIdle).not.toBe(first)

    ;[session] = await db.select().from(channelSessions).where(eq(channelSessions.id, session!.id))
    expect(session).toMatchObject({ conversationId: afterIdle, turnCount: 1 })
    await db
      .update(channelSessions)
      .set({ turnCount: 20, updatedAt: new Date() })
      .where(eq(channelSessions.id, session!.id))
    const afterCap = await conversationForChannel(input)
    expect(afterCap).not.toBe(afterIdle)
    ;[session] = await db.select().from(channelSessions).where(eq(channelSessions.id, session!.id))
    expect(session).toMatchObject({ conversationId: afterCap, turnCount: 1 })
  })

  it('/start opens a private destination and /new resets only the conversation', async () => {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId))
    const scope = { agentId, orgId: agent!.orgId, endUserId: 'telegram:79' }
    const sender = { from: { id: 79, is_bot: false }, chat: { id: 79, type: 'private' } }
    const session = async () => (await db.select().from(channelSessions).where(eq(channelSessions.externalChatId, '79')))[0]!
    const first = await recordTelegramUpdate(channelId, {
      update_id: 109, message: { message_id: 509, text: '/start', ...sender },
    })
    await processChannelEvent(first.eventId)
    const opened = await session()
    expect(opened.turnCount).toBe(0)
    expect(await hasPrivateReminderDestination(scope)).toBe(true)
    const turn = { channelId, agentId, endUserId: scope.endUserId, externalChatId: '79', externalUserId: '79' }
    expect(await conversationForChannel(turn)).toBe(opened.conversationId)
    const help = await recordTelegramUpdate(channelId, {
      update_id: 110, message: { message_id: 510, text: '/help', ...sender },
    })
    await processChannelEvent(help.eventId)
    expect(await session()).toMatchObject({ conversationId: opened.conversationId, turnCount: 1 })
    const recorded = await recordTelegramUpdate(channelId, {
      update_id: 104, message: { message_id: 504, text: '/new', ...sender },
    })
    await processChannelEvent(recorded.eventId)
    const reset = await session()
    expect(reset).toMatchObject({ id: opened.id, turnCount: 0 })
    expect(reset.conversationId).not.toBe(opened.conversationId)
    expect(await hasPrivateReminderDestination(scope)).toBe(true)
    expect(await conversationForChannel(turn)).toBe(reset.conversationId)
    expect((await session()).turnCount).toBe(1)
  })

  it('does not create a private delivery route from a group /new command', async () => {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId))
    const first = await recordTelegramUpdate(channelId, {
      update_id: 111, message: { message_id: 511, text: '/new', from: { id: 80, is_bot: false }, chat: { id: -80, type: 'group' } },
    })
    await processChannelEvent(first.eventId)
    expect(await hasPrivateReminderDestination({ agentId, orgId: agent!.orgId, endUserId: 'telegram:80' })).toBe(false)
  })

  it('delivers group answers without the sender’s private memory or personal tools', async () => {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId))
    await connectEndUser({ orgId: agent!.orgId, userId: 'telegram:88', provider: 'telegram', externalUserId: '88' })
    await db.update(endUsers).set({ timezone: 'Asia/Dubai' }).where(eq(endUsers.orgId, agent!.orgId))
    await createMemory({ agentId, endUserId: 'telegram:88', fact: 'Private-only secret: customer account balance is 12345' })
    // Legacy group context must not be resumed after the new privacy boundary.
    const legacy = await conversationForChannel({ channelId, agentId, externalChatId: '-88', externalUserId: '88', endUserId: 'telegram:88' })
    model.complete.mockResolvedValueOnce({ text: 'Please continue privately for personal information.', inputTokens: 20, outputTokens: 5, finishReason: 'stop' })
    const recorded = await recordTelegramUpdate(channelId, { update_id: 105, message: {
      message_id: 505, text: 'What is my account balance?', from: { id: 88, is_bot: false }, chat: { id: -88, type: 'supergroup' },
    } })
    const rateChecks = model.rateLimit.mock.calls.length
    await processChannelEvent(recorded.eventId)
    expect(model.rateLimit).toHaveBeenCalledTimes(rateChecks + 1)
    expect(model.rateLimit).toHaveBeenLastCalledWith(`org:${agent!.orgId}`, env.RATE_LIMIT_PER_ORG, env.RATE_LIMIT_WINDOW_SECONDS)
    const call = model.complete.mock.calls.at(-1)![0]
    expect(call.system).not.toContain('12345')
    expect(call.system).not.toContain('Asia/Dubai')
    expect(call.tools.map((tool: { name: string }) => tool.name)).toEqual(['current_time', 'search_knowledge'])
    const [session] = await db.select().from(channelSessions).where(eq(channelSessions.externalUserId, 'group:88'))
    expect(session!.conversationId).not.toBe(legacy)
    const sent = telegramCalls.filter(call => call.method === 'sendMessage' && call.body.chat_id === '-88')
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent)).not.toContain('12345')
    const [job] = await sql`SELECT payload FROM learning_jobs WHERE payload->>'userMessage' = 'What is my account balance?'`
    expect(job!.payload).toMatchObject({ skipMemoryExtraction: true, skipReminderExtraction: true })
  })

  it('does not charge organization generation limits for commands or cached delivery', async () => {
    const commandEvent = await recordTelegramUpdate(channelId, { update_id: 106, message: {
      message_id: 506, text: '/help', from: { id: 99, is_bot: false }, chat: { id: 99, type: 'private' },
    } })
    const cachedEvent = await recordTelegramUpdate(channelId, { update_id: 107, message: {
      message_id: 507, text: 'Previously generated question', from: { id: 99, is_bot: false }, chat: { id: 99, type: 'private' },
    } })
    await db.update(channelEvents).set({ responseText: 'Already generated answer', status: 'responding' }).where(eq(channelEvents.id, cachedEvent.eventId))
    const rateChecks = model.rateLimit.mock.calls.length
    const modelCalls = model.complete.mock.calls.length
    await processChannelEvent(commandEvent.eventId)
    await processChannelEvent(cachedEvent.eventId)
    expect(model.rateLimit).toHaveBeenCalledTimes(rateChecks)
    expect(model.complete).toHaveBeenCalledTimes(modelCalls)
    const [cached] = await db.select().from(channelEvents).where(eq(channelEvents.id, cachedEvent.eventId))
    expect(cached!.status).toBe('processed')
  })

  it('keeps rate-limited events retryable and rejects before model generation or session creation', async () => {
    const recorded = await recordTelegramUpdate(channelId, { update_id: 108, message: {
      message_id: 508, text: 'A new rate-limited question', from: { id: 100, is_bot: false }, chat: { id: 100, type: 'private' },
    } })
    model.rateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfter: 60 })
    const modelCalls = model.complete.mock.calls.length
    await expect(processChannelEvent(recorded.eventId)).rejects.toThrow('Organization rate limit exceeded')
    expect(model.complete).toHaveBeenCalledTimes(modelCalls)
    expect(await db.select().from(channelSessions).where(eq(channelSessions.externalUserId, '100'))).toHaveLength(0)
    const [deferred] = await db.select().from(channelEvents).where(eq(channelEvents.id, recorded.eventId))
    expect(deferred).toMatchObject({ status: 'error', responseText: null, processedAt: null, sentPartCount: 0 })
    model.complete.mockResolvedValueOnce({ text: 'Recovered answer', inputTokens: 20, outputTokens: 5, finishReason: 'stop' })
    await processChannelEvent(recorded.eventId)
    const [recovered] = await db.select().from(channelEvents).where(eq(channelEvents.id, recorded.eventId))
    expect(recovered).toMatchObject({ status: 'processed', responseText: 'Recovered answer' })
    expect(model.complete).toHaveBeenCalledTimes(modelCalls + 1)
  })

  it('quarantines cached legacy group answers on upgrade, including partially sent answers', async () => {
    const group = { message: { chat: { type: 'group' } } }
    const privateChat = { message: { chat: { type: 'private' } } }
    const rows = await db.insert(channelEvents).values([
      { channelId, providerEventId: 'legacy-group-pending', payload: group, status: 'error', responseText: 'Private cached answer' },
      { channelId, providerEventId: 'legacy-group-partial', payload: group, status: 'responding', responseText: 'Private cached answer', sentPartCount: 1 },
      { channelId, providerEventId: 'legacy-private', payload: privateChat, status: 'error', responseText: 'Private cached answer' },
      { channelId, providerEventId: 'legacy-group-complete', payload: group, status: 'processed', responseText: 'Already delivered' },
    ]).returning({ id: channelEvents.id })
    await sql.unsafe(await readFile(new URL('../src/db/migrations/0023_group_privacy.sql', import.meta.url), 'utf8'))
    for (const row of rows.slice(0, 2)) {
      const [event] = await db.select().from(channelEvents).where(eq(channelEvents.id, row!.id))
      expect(event).toMatchObject({ responseText: null, sentPartCount: 0, status: 'pending' })
    }
    const [privateEvent] = await db.select().from(channelEvents).where(eq(channelEvents.id, rows[2]!.id))
    expect(privateEvent).toMatchObject({ responseText: 'Private cached answer', status: 'error' })
    const [complete] = await db.select().from(channelEvents).where(eq(channelEvents.id, rows[3]!.id))
    expect(complete).toMatchObject({ responseText: 'Already delivered', status: 'processed' })
  })

  it('stops polling and removes the local connection', async () => {
    const response = await api('DELETE', `/agents/${agentId}/channels/${channelId}`, key)
    expect(response).toEqual({ status: 200, json: { ok: true } })
    expect(telegramCalls.some((call) => call.method === 'deleteWebhook')).toBe(true)
    expect(await db.select().from(agentChannels).where(eq(agentChannels.id, channelId))).toHaveLength(0)
  })
})

describe('Telegram answer framing', () => {
  it('keeps only recent history that fits the context character budget', () => {
    const history = [
      { role: 'user' as const, content: 'a'.repeat(6_000) },
      { role: 'assistant' as const, content: 'b'.repeat(3_000) },
    ]
    expect(budgetHistory(history, 8_000)).toEqual([history[1]])
  })

  it('refreshes the typing action until processing stops', async () => {
    const before = telegramCalls.filter((call) => call.method === 'sendChatAction').length
    const typing = startTelegramTyping(token, { chatId: '42', refreshMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 35))
    await typing.stop()
    const afterStop = telegramCalls.filter((call) => call.method === 'sendChatAction').length
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(afterStop - before).toBeGreaterThanOrEqual(2)
    expect(telegramCalls.filter((call) => call.method === 'sendChatAction')).toHaveLength(afterStop)
  })

  it('splits long answers within Telegram limits without losing content', () => {
    const text = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`
    const parts = renderTelegramMarkdown(text)
    expect(parts.length).toBe(2)
    expect(parts.every((part) => Array.from(part.plainText).length <= 3900)).toBe(true)
    expect(parts.map((part) => part.plainText).join('\n')).toBe(text)
  })

  it('renders canonical Markdown as safe Telegram HTML', () => {
    const [part] = renderTelegramMarkdown([
      '## Tech Stack',
      '',
      '- **Web:** Next.js',
      '- Use `<unsafe>` and [docs](https://example.com)',
      '',
      '```ts',
      'const value = a < b',
      '```',
    ].join('\n'))

    expect(part?.html).toContain('<b>Tech Stack</b>')
    expect(part?.html).toContain('• <b>Web:</b> Next.js')
    expect(part?.html).toContain('<code>&lt;unsafe&gt;</code>')
    expect(part?.html).toContain('<a href="https://example.com">docs</a>')
    expect(part?.html).toContain('<pre>const value = a &lt; b</pre>')
    expect(part?.plainText).not.toContain('**')
    expect(part?.plainText).not.toContain('##')
  })

  it('retries as plain text when Telegram rejects formatted HTML', async () => {
    const before = telegramCalls.length
    rejectNextFormattedMessage = true
    await sendTelegramMessage(token, {
      chatId: '42',
      text: '<b>Hello</b>',
      parseMode: 'HTML',
      fallbackText: 'Hello',
    })
    const calls = telegramCalls.slice(before).filter((call) => call.method === 'sendMessage')

    expect(calls).toHaveLength(2)
    expect(calls[0]?.body).toMatchObject({ text: '<b>Hello</b>', parse_mode: 'HTML' })
    expect(calls[1]?.body).toMatchObject({ text: 'Hello' })
    expect(calls[1]?.body).not.toHaveProperty('parse_mode')
  })
})
