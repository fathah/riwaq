import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { AppEnv } from '../src/types'

const mocks = vi.hoisted(() => ({ complete: vi.fn(), enqueue: vi.fn() }))
vi.mock('../src/lib/embeddings', () => ({ EMBEDDING_DIM: 8, embed: async (texts: string[]) => texts.map(() => [1,0,0,0,0,0,0,0]), embedOne: async () => [1,0,0,0,0,0,0,0] }))
vi.mock('../src/lib/llm', async original => ({ ...await original<typeof import('../src/lib/llm')>(), complete: mocks.complete }))
vi.mock('../src/lib/queue', async original => ({ ...await original<typeof import('../src/lib/queue')>(), enqueueChannelEvent: mocks.enqueue }))

import { whatsappManagementRoute, whatsappWebhookRoute } from '../src/routes/whatsapp'
import { organizationsRoute } from '../src/routes/organizations'
import { agentsRoute } from '../src/routes/agents'
import { channelsRoute } from '../src/routes/channels'
import { migrate } from '../src/db/migrate'
import { db, sql } from '../src/db/client'
import { agents, agentChannels, channelEvents, channelSessions, conversations, reminderDeliveries, reminders } from '../src/db/schema'
import { decryptSecret } from '../src/lib/crypto'
import { signEndUserToken } from '../src/lib/end-user-token'
import { parseWhatsAppWebhook, sendWhatsAppMessage, verifyWhatsAppSignature, withinWhatsAppWindow } from '../src/lib/whatsapp'
import { openWhatsAppCredential, privateWhatsAppDestination, processWhatsAppEvent, recoverWhatsAppEvents } from '../src/services/whatsapp'
import { processChannelEvent } from '../src/services/channels'
import { createMemory } from '../src/services/memory'
import { connectEndUser } from '../src/services/users'
import { createUserReminder, runReminderTick } from '../src/services/reminders'

// Public callback comes first: later management routers use wildcard org auth.
const app = new Hono<AppEnv>().route('/', whatsappWebhookRoute).route('/', organizationsRoute)
  .route('/', agentsRoute).route('/', channelsRoute).route('/', whatsappManagementRoute)
const accessToken = 'fixture-whatsapp-access-token-123456789'
const appSecret = 'abcdef0123456789abcdef0123456789'
const verifyToken = 'fixture-verification-token-123456789'
const accountId = '500000000000001'
const bsuid = 'US.123456789012345'
let serial = 100000000000000
const sends: Array<Record<string, any>> = []
let failSendAt = 0

async function request(method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await app.request(path, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) })
  const text = await response.text()
  let data: any
  try { data = JSON.parse(text) } catch { data = text }
  return { response, status: response.status, data, text }
}

function payload(phoneNumberId: string, messageId: string, options: { group?: string; text?: string; timestamp?: number; sender?: string; phone?: boolean } = {}) {
  const sender = options.sender ?? bsuid
  return { object: 'whatsapp_business_account', entry: [{ id: accountId, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId },
    contacts: [{ ...(options.phone ? { wa_id: sender } : { user_id: sender }), profile: { name: 'Fixture customer' } }],
    messages: [{ id: messageId, timestamp: String(options.timestamp ?? Math.floor(Date.now() / 1000)),
      ...(options.phone ? { from: sender } : { from_user_id: sender }), ...(options.group ? { group_id: options.group } : {}),
      type: 'text', text: { body: options.text ?? 'Hello' } }],
  } }] }] }
}

async function setup(options: { template?: boolean; groups?: boolean } = {}) {
  const org = await request('POST', '/organizations', 'test-admin-token', { name: `whatsapp-${serial}` })
  expect(org.status).toBe(201)
  const agent = await request('POST', '/agents', org.data.apiKey, { name: 'WhatsApp fixture' })
  const phoneNumberId = String(++serial)
  const result = await request('POST', `/agents/${agent.data.agent.id}/channels/whatsapp`, org.data.apiKey, {
    phoneNumberId, businessAccountId: accountId, accessToken, appSecret, verifyToken,
    groupsEnabled: options.groups ?? true, ...(options.template ? { reminderTemplateName: 'reminder_notice' } : {}),
  })
  expect(result.status).toBe(201)
  return { key: org.data.apiKey as string, orgId: org.data.id as string, agentId: agent.data.agent.id as string,
    channelId: result.data.id as string, phoneNumberId, result }
}

async function deliver(fixture: Awaited<ReturnType<typeof setup>>, id: string, options: Parameters<typeof payload>[2] = {}) {
  const raw = JSON.stringify(payload(fixture.phoneNumberId, id, options))
  const signature = 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex')
  const result = await request('POST', `/webhooks/whatsapp/${fixture.channelId}`, undefined, raw, { 'x-hub-signature-256': signature })
  const [event] = await db.select().from(channelEvents).where(and(eq(channelEvents.channelId, fixture.channelId), eq(channelEvents.providerEventId, id)))
  return { ...result, event }
}

beforeAll(async () => {
  await migrate()
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname !== 'graph.facebook.com') throw new Error('Unexpected external fixture request')
    if (init?.method === 'GET') return Response.json({ id: url.pathname.split('/').at(-1), verified_name: 'Fixture WhatsApp', display_phone_number: '+15550000000' })
    const body = JSON.parse(String(init?.body))
    sends.push(body)
    if (failSendAt && sends.length === failSendAt) return Response.json({ error: { code: 131000, message: 'temporary provider failure' } }, { status: 500 })
    return Response.json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.out.${sends.length}` }] })
  }))
})
beforeEach(() => {
  sends.length = 0
  failSendAt = 0
  mocks.enqueue.mockReset().mockResolvedValue(undefined)
  mocks.complete.mockReset().mockResolvedValue({ text: 'Fixture answer', inputTokens: 10, outputTokens: 4, finishReason: 'stop' })
})
afterAll(async () => { vi.unstubAllGlobals(); await sql.end({ timeout: 5 }) })

describe('WhatsApp webhook and identity contract', () => {
  it('verifies exact raw bytes and rejects missing, malformed and altered signatures', () => {
    const raw = Buffer.from('{"message":"hello"}')
    const signature = 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex')
    expect(verifyWhatsAppSignature(raw, signature, appSecret)).toBe(true)
    expect(verifyWhatsAppSignature(Buffer.from('{ "message":"hello"}'), signature, appSecret)).toBe(false)
    for (const value of [undefined, 'sha256=xx', 'sha1=' + 'a'.repeat(64)]) expect(verifyWhatsAppSignature(raw, value, appSecret)).toBe(false)
  })

  it('parses username-only BSUID group messages and ignores other WABAs, phones and status updates', () => {
    const raw = payload('100000000000001', 'group-message', { group: 'opaque-api-group' })
    expect(parseWhatsAppWebhook(raw, '100000000000001', accountId)[0]).toMatchObject({ senderId: bsuid, senderKind: 'bsuid', chatId: 'opaque-api-group', visibility: 'group' })
    expect(parseWhatsAppWebhook(raw, '100000000000002', accountId)).toEqual([])
    expect(parseWhatsAppWebhook(raw, '100000000000001', '500000000000002')).toEqual([])
    const value = raw.entry[0]!.changes[0]!.value as any
    delete value.messages
    value.statuses = [{ id: 'status', status: 'delivered' }]
    expect(parseWhatsAppWebhook(raw, '100000000000001', accountId)).toEqual([])
  })

  it('stores encrypted channel credentials and serves public verification without exposing secrets', async () => {
    const fixture = await setup()
    expect(JSON.stringify(fixture.result.data)).not.toContain(accessToken)
    expect(JSON.stringify(fixture.result.data)).not.toContain(appSecret)
    expect(JSON.stringify(fixture.result.data)).not.toContain(verifyToken)
    const [stored] = await db.select().from(agentChannels).where(eq(agentChannels.id, fixture.channelId))
    expect(stored!.credentialEncrypted).toBe(true)
    expect(stored!.credential).not.toContain(appSecret)
    expect(JSON.parse(decryptSecret(stored!.credential, true))).toMatchObject({ accessToken, appSecret })
    const verified = await request('GET', `/webhooks/whatsapp/${fixture.channelId}?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=123456`)
    expect(verified.status).toBe(200)
    expect(verified.text).toBe('123456')
    expect((await request('GET', `/webhooks/whatsapp/${fixture.channelId}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status).toBe(403)
    expect((await request('GET', '/webhooks/whatsapp/not-a-uuid?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1')).status).toBe(403)
  })

  it('rejects unauthenticated payloads before persistence and deduplicates durable provider event IDs', async () => {
    const fixture = await setup()
    expect((await request('POST', `/webhooks/whatsapp/${fixture.channelId}`, undefined, payload(fixture.phoneNumberId, 'forged'))).status).toBe(401)
    expect(await db.select().from(channelEvents).where(eq(channelEvents.channelId, fixture.channelId))).toHaveLength(0)
    const first = await deliver(fixture, 'wamid.same')
    const second = await deliver(fixture, 'wamid.same')
    expect(first.status).toBe(200)
    expect(second.event!.id).toBe(first.event!.id)
    expect(await db.select().from(channelEvents).where(eq(channelEvents.channelId, fixture.channelId))).toHaveLength(1)
    expect(mocks.enqueue).toHaveBeenCalledWith({ eventId: first.event!.id })
  })

  it('keeps accepted input durable when queue submission fails and retries the existing event', async () => {
    const fixture = await setup()
    mocks.enqueue.mockRejectedValueOnce(new Error('queue offline'))
    const first = await deliver(fixture, 'queue-recovery')
    expect(first.status).toBe(503)
    expect(first.event!.status).toBe('pending')
    const second = await deliver(fixture, 'queue-recovery')
    expect(second.status).toBe(200)
    expect(second.event!.id).toBe(first.event!.id)
  })

  it('recovers persisted unfinished events and skips processed deliveries', async () => {
    const fixture = await setup()
    const unfinished = await deliver(fixture, 'outbox-pending')
    const completed = await deliver(fixture, 'outbox-processed')
    await db.update(channelEvents).set({ status: 'processed' }).where(eq(channelEvents.id, completed.event!.id))
    mocks.enqueue.mockClear()
    await recoverWhatsAppEvents()
    expect(mocks.enqueue).toHaveBeenCalledWith({ eventId: unfinished.event!.id })
    expect(mocks.enqueue).not.toHaveBeenCalledWith({ eventId: completed.event!.id })
  })

  it('rotates webhook and access secrets without deleting sessions or accepted work', async () => {
    const fixture = await setup()
    const accepted = await deliver(fixture, 'before-rotation')
    const replacementSecret = '0123456789abcdef0123456789abcdef'
    const replacementToken = 'replacement-verification-token-123456789'
    const rotated = await request('PATCH', `/agents/${fixture.agentId}/channels/${fixture.channelId}/whatsapp`, fixture.key,
      { appSecret: replacementSecret, verifyToken: replacementToken, reminderTemplateName: 'reminder_updated' })
    expect(rotated.status).toBe(200)
    expect(JSON.stringify(rotated.data)).not.toContain(replacementSecret)
    expect(JSON.stringify(rotated.data)).not.toContain(replacementToken)
    expect(await db.select().from(channelEvents).where(eq(channelEvents.id, accepted.event!.id))).toHaveLength(1)
    expect((await request('GET', `/webhooks/whatsapp/${fixture.channelId}?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status).toBe(403)
    expect((await request('GET', `/webhooks/whatsapp/${fixture.channelId}?hub.mode=subscribe&hub.verify_token=${replacementToken}&hub.challenge=1`)).status).toBe(200)
    const raw = JSON.stringify(payload(fixture.phoneNumberId, 'after-rotation'))
    const oldSignature = 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex')
    expect((await request('POST', `/webhooks/whatsapp/${fixture.channelId}`, undefined, raw, { 'x-hub-signature-256': oldSignature })).status).toBe(401)
    const newSignature = 'sha256=' + createHmac('sha256', replacementSecret).update(raw).digest('hex')
    expect((await request('POST', `/webhooks/whatsapp/${fixture.channelId}`, undefined, raw, { 'x-hub-signature-256': newSignature })).status).toBe(200)
  })

  it('requires operator scope and refuses cross-organization agent connections', async () => {
    const fixture = await setup()
    const body = { phoneNumberId: String(++serial), businessAccountId: accountId, accessToken, appSecret, verifyToken }
    const identity = signEndUserToken({ sub: 'fixture-customer', orgId: fixture.orgId, exp: Math.floor(Date.now() / 1000) + 60 })
    expect((await request('POST', `/agents/${fixture.agentId}/channels/whatsapp`, fixture.key, body, { 'x-end-user-token': identity })).status).toBe(403)
    const other = await request('POST', '/organizations', 'test-admin-token', { name: 'other-whatsapp-org' })
    expect((await request('POST', `/agents/${fixture.agentId}/channels/whatsapp`, other.data.apiKey, body)).status).toBe(404)
  })
})

describe('WhatsApp canonical chat and delivery', () => {
  it('requires explicit group enablement before accepting group AI turns', async () => {
    const fixture = await setup({ groups: false })
    const ignored = await deliver(fixture, 'disabled-group', { group: 'api-managed-group' })
    expect(ignored.status).toBe(200)
    expect(ignored.event).toBeUndefined()
    expect(mocks.enqueue).not.toHaveBeenCalled()
    expect(mocks.complete).not.toHaveBeenCalled()
  })

  it('dispatches private BSUID chats through canonical customer memory and replies to recipient instead of phone', async () => {
    const fixture = await setup()
    const accepted = await deliver(fixture, 'private-turn', { text: 'What do you remember about me?' })
    await processChannelEvent(accepted.event!.id)
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({ recipient_type: 'individual', recipient: bsuid, type: 'text' })
    expect(sends[0]).not.toHaveProperty('to')
    const [session] = await db.select().from(channelSessions).where(eq(channelSessions.channelId, fixture.channelId))
    const [conversation] = await db.select().from(conversations).where(eq(conversations.id, session!.conversationId))
    expect(conversation!.endUserId).toBe(`whatsapp:${accountId}:${bsuid}`)
    expect(conversation!.visibility).toBe('private')
  })

  it('keeps private customer memory and tools out of group replies', async () => {
    const fixture = await setup()
    const user = `whatsapp:${accountId}:${bsuid}`
    await connectEndUser({ orgId: fixture.orgId, userId: user, provider: 'whatsapp', namespace: accountId, externalUserId: bsuid })
    const secret = 'PRIVATE_WHATSAPP_MEMORY_SENTINEL'
    await createMemory({ agentId: fixture.agentId, endUserId: user, fact: secret })
    const accepted = await deliver(fixture, 'group-turn', { group: 'api-managed-group', text: 'What do you remember about me?' })
    await processWhatsAppEvent(accepted.event!.id)
    expect(sends[0]).toMatchObject({ recipient_type: 'group', to: 'api-managed-group' })
    expect(JSON.stringify(mocks.complete.mock.calls)).not.toContain(secret)
    for (const [call] of mocks.complete.mock.calls) expect(call.tools?.map((tool: any) => tool.name) ?? []).not.toContain('list_memories')
    const [session] = await db.select().from(channelSessions).where(eq(channelSessions.channelId, fixture.channelId))
    const [conversation] = await db.select().from(conversations).where(eq(conversations.id, session!.conversationId))
    expect(conversation!.visibility).toBe('group')
    expect(await privateWhatsAppDestination({ orgId: fixture.orgId, agentId: fixture.agentId, endUserId: user })).toBeNull()
  })

  it('retries cached partial delivery without rerunning the model or resending recorded parts', async () => {
    const fixture = await setup()
    mocks.complete.mockResolvedValue({ text: 'x'.repeat(4100), inputTokens: 10, outputTokens: 4, finishReason: 'stop' })
    const accepted = await deliver(fixture, 'partial-send')
    failSendAt = 2
    await expect(processWhatsAppEvent(accepted.event!.id)).rejects.toThrow('WhatsApp request failed')
    const [partial] = await db.select().from(channelEvents).where(eq(channelEvents.id, accepted.event!.id))
    expect(partial!.sentPartCount).toBe(1)
    expect(partial!.responseText).toHaveLength(4100)
    mocks.complete.mockClear()
    failSendAt = 0
    await processWhatsAppEvent(accepted.event!.id)
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(sends).toHaveLength(3)
    expect(sends[2]!.text.body).toHaveLength(100)
    const [completed] = await db.select().from(channelEvents).where(eq(channelEvents.id, accepted.event!.id))
    expect(completed!.status).toBe('processed')
  })

  it('honors an existing worker lease without calling the model or sending', async () => {
    const fixture = await setup()
    const accepted = await deliver(fixture, 'active-lease')
    await sql`UPDATE channel_events SET dispatch_lease_token = gen_random_uuid(), dispatch_lease_until = now() + interval '5 minutes' WHERE id = ${accepted.event!.id}`
    await expect(processWhatsAppEvent(accepted.event!.id)).rejects.toMatchObject({ status: 409 })
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(sends).toHaveLength(0)
  })

  it('uses the latest incoming message to reopen the service window for an older queued event', async () => {
    const fixture = await setup({ template: false })
    const old = await deliver(fixture, 'old-queued-message', { timestamp: Math.floor(Date.now() / 1000) - 2 * 86400 })
    await deliver(fixture, 'new-service-window-message')
    await processWhatsAppEvent(old.event!.id)
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({ type: 'text', recipient: bsuid })
  })
})

describe('WhatsApp private reminders', () => {
  it('enforces the service window and uses configured approved templates for later reminders', async () => {
    const fixture = await setup({ template: true })
    const accepted = await deliver(fixture, 'reminder-destination')
    await processWhatsAppEvent(accepted.event!.id)
    const scope = { orgId: fixture.orgId, agentId: fixture.agentId, endUserId: `whatsapp:${accountId}:${bsuid}` }
    const row = await createUserReminder({ ...scope, title: 'Tomorrow follow-up', message: 'Please check the order', dueAt: new Date(Date.now() + 2 * 86400_000) })
    // Move the last incoming fixture outside the service window to represent
    // delivery days later, while leaving the provider call itself mocked.
    const expiredTimestamp = String(Math.floor(Date.now() / 1000) - 2 * 86400)
    await sql`UPDATE channel_events SET payload = jsonb_set(payload, '{timestamp}', ${JSON.stringify(expiredTimestamp)}::jsonb) WHERE id = ${accepted.event!.id}`
    await db.update(reminders).set({ nextFireAt: new Date(Date.now() - 1000) }).where(eq(reminders.id, row.id))
    sends.length = 0
    await runReminderTick()
    expect(sends[0]).toMatchObject({ recipient: bsuid, type: 'template', template: { name: 'reminder_notice', language: { code: 'en_US' } } })
    expect(sends[0]!.template.components[0].parameters[0].text).toBe('Please check the order')
    const [delivery] = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, row.id))
    expect(delivery).toMatchObject({ transport: 'whatsapp', status: 'ok' })
  })

  it('rejects later scheduling without an approved template and never falls back to a group', async () => {
    const fixture = await setup({ template: false })
    const accepted = await deliver(fixture, 'no-template')
    await processWhatsAppEvent(accepted.event!.id)
    await expect(createUserReminder({ orgId: fixture.orgId, agentId: fixture.agentId, endUserId: `whatsapp:${accountId}:${bsuid}`,
      title: 'Too late for freeform', dueAt: new Date(Date.now() + 2 * 86400_000) })).rejects.toThrow('No delivery route')
  })

  it('rechecks the actual send time when a delayed reminder outlives the service window', async () => {
    const fixture = await setup({ template: false })
    const accepted = await deliver(fixture, 'delayed-reminder')
    await processWhatsAppEvent(accepted.event!.id)
    const scope = { orgId: fixture.orgId, agentId: fixture.agentId, endUserId: `whatsapp:${accountId}:${bsuid}` }
    const row = await createUserReminder({ ...scope, title: 'A delayed follow-up', dueAt: new Date(Date.now() + 3600_000) })
    const twoDaysAgo = new Date(Date.now() - 2 * 86400_000)
    await sql`UPDATE channel_events SET payload = jsonb_set(payload, '{timestamp}', ${JSON.stringify(String(Math.floor(twoDaysAgo.getTime() / 1000)))}::jsonb) WHERE id = ${accepted.event!.id}`
    await db.update(reminders).set({ dueAt: new Date(twoDaysAgo.getTime() + 3600_000), nextFireAt: new Date(Date.now() - 1000) }).where(eq(reminders.id, row.id))
    sends.length = 0
    await runReminderTick()
    expect(sends).toHaveLength(0)
    const [delivery] = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, row.id))
    expect(delivery).toMatchObject({ status: 'skipped', transport: null })
  })

  it('bounds the 24-hour window and supports legacy phone recipients', async () => {
    const now = new Date('2026-11-19T12:00:00Z')
    expect(withinWhatsAppWindow(String(now.getTime() / 1000 - 3600), now)).toBe(true)
    expect(withinWhatsAppWindow(String(now.getTime() / 1000 - 86400), now)).toBe(false)
    expect(withinWhatsAppWindow(String(now.getTime() / 1000 + 3600), now)).toBe(false)
    const fixture = await setup()
    const [channel] = await db.select().from(agentChannels).where(eq(agentChannels.id, fixture.channelId))
    await sendWhatsAppMessage(fixture.phoneNumberId, openWhatsAppCredential(channel!), { chatId: '15551234567', senderKind: 'phone', visibility: 'private' }, 'Phone reply')
    expect(sends.at(-1)).toMatchObject({ recipient_type: 'individual', to: '15551234567' })
  })
})
