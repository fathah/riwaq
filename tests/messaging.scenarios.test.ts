import { createHmac } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { createScenarioDatabase } from './helpers/scenario-db'

// Only provider/model/queue boundaries are replaced. Intake, identity linking,
// ingestion, chat preparation, tool execution, memory and delivery state use the
// same services and PostgreSQL transactions as a running deployment.
const boundary = vi.hoisted(() => ({ complete: vi.fn(), enqueue: vi.fn(), ingest: vi.fn() }))
vi.mock('../src/lib/embeddings', () => ({
  EMBEDDING_DIM: 8,
  embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]),
  embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0],
}))
vi.mock('../src/lib/llm', async original => ({ ...await original<typeof import('../src/lib/llm')>(), complete: boundary.complete }))
vi.mock('../src/lib/queue', async original => ({
  ...await original<typeof import('../src/lib/queue')>(), enqueueChannelEvent: boundary.enqueue, enqueueIngest: boundary.ingest,
}))

const scenarioDatabase = await createScenarioDatabase()
const { app } = await import('../src/index')
const { db, sql } = await import('../src/db/client')
const { agentChannels, channelEvents, channelSessions, chunks, conversations, documents, endUserIdentities, memories, messages, reminderDeliveries, reminders } = await import('../src/db/schema')
const { decryptSecret } = await import('../src/lib/crypto')
const { processChannelEvent } = await import('../src/services/channels')
const { privateWhatsAppDestination, recoverWhatsAppEvents } = await import('../src/services/whatsapp')
const { recoverUnfinishedEvents, startTelegramPolling, stopTelegramPolling } = await import('../src/services/telegram-polling')
const { processPendingIngestionJob } = await import('../src/services/ingestion-jobs')
const { runReminderTick } = await import('../src/services/reminders')

type Provider = 'whatsapp' | 'telegram'
type Fixture = {
  provider: Provider; orgId: string; key: string; agentId: string; channelId: string;
  customer: string; sender: string; phone: string; token: string; appSecret: string;
}
type ProviderCall = { provider: Provider; method: string; credential: string; body: Record<string, any>; ok: boolean }
const account = '600000000000001'
const originalAppSecret = '0123456789abcdef0123456789abcdef'
const verificationToken = 'journey-verification-token-123456789'
const calls: ProviderCall[] = []
const polls = new Map<string, Array<Record<string, unknown>>>()
let serial = 710000
let sendAttempt = 0
let failSendAttempt = 0
const answer = (text = 'Your request is complete.') => ({ text, inputTokens: 12, outputTokens: 5, finishReason: 'stop' as const })
const action = (name: string, args: Record<string, unknown>) => ({
  ...answer(''), finishReason: 'tool_use' as const,
  toolCalls: [{ id: `journey-${name}`, name, arguments: JSON.stringify(args) }],
})

async function api(method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }))
  const text = await response.text()
  let data: any
  try { data = JSON.parse(text) } catch { data = text }
  return { status: response.status, data }
}

async function link(fixture: Fixture, customer = fixture.customer, mergeExisting = false) {
  const result = await api('POST', '/users/connect', fixture.key, {
    userId: customer, provider: fixture.provider, externalUserId: fixture.sender,
    ...(fixture.provider === 'whatsapp' ? { namespace: account } : {}), mergeExisting,
  })
  expect(result.status).toBe(200)
}

async function setup(provider: Provider, options: { link?: boolean; template?: boolean } = {}): Promise<Fixture> {
  const sequence = ++serial
  const org = await api('POST', '/organizations', 'test-admin-token', { name: `${provider}-journey-${sequence}` })
  expect(org.status).toBe(201)
  const created = await api('POST', '/agents', org.data.apiKey, { name: `${provider} customer care` })
  expect(created.status).toBe(201)
  const phone = `170000000${sequence}`
  const token = provider === 'telegram' ? `${sequence}:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` : `journey-access-token-${sequence}-123456789`
  const connected = await api('POST', `/agents/${created.data.agent.id}/channels/${provider}`, org.data.apiKey,
    provider === 'telegram' ? { token } : {
      phoneNumberId: phone, businessAccountId: account, accessToken: token,
      appSecret: originalAppSecret, verifyToken: verificationToken, groupsEnabled: true,
      ...(options.template ? { reminderTemplateName: 'appointment_reminder', reminderTemplateLanguage: 'en_GB', apiVersion: 'v26.0' } : {}),
    })
  expect(connected.status).toBe(201)
  expect(JSON.stringify(connected.data)).not.toContain(token)
  const fixture: Fixture = { provider, orgId: org.data.id, key: org.data.apiKey, agentId: created.data.agent.id,
    channelId: connected.data.id, customer: `crm-customer-${sequence}`, sender: provider === 'telegram' ? String(sequence + 100000) : `US.123456789${sequence}`,
    phone, token, appSecret: originalAppSecret }
  if (options.link !== false) await link(fixture)
  return fixture
}

async function acceptedEvent(fixture: Fixture, eventId: string) {
  const [event] = await db.select().from(channelEvents).where(and(
    eq(channelEvents.channelId, fixture.channelId), eq(channelEvents.providerEventId, eventId),
  ))
  return event
}

async function intake(fixture: Fixture, text: string, options: { id?: string; group?: string; sender?: string; phone?: string; timestamp?: number; secret?: string } = {}) {
  const id = options.id ?? String(++serial)
  const sender = options.sender ?? fixture.sender
  if (fixture.provider === 'whatsapp') {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: account, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: fixture.phone },
      contacts: [{ user_id: sender, profile: { name: 'Journey customer' } }],
      messages: [{ id, from_user_id: sender, ...(options.phone ? { from: options.phone } : {}),
        timestamp: String(options.timestamp ?? Math.floor(Date.now() / 1000)),
        ...(options.group ? { group_id: options.group } : {}), type: 'text', text: { body: text } }],
    } }] }] })
    const signature = 'sha256=' + createHmac('sha256', options.secret ?? fixture.appSecret).update(raw).digest('hex')
    const response = await api('POST', `/webhooks/whatsapp/${fixture.channelId}`, undefined, raw, { 'x-hub-signature-256': signature })
    return { ...response, event: await acceptedEvent(fixture, id), id }
  }
  polls.set(fixture.token, [{ update_id: Number(id), message: {
    message_id: Number(id), date: options.timestamp ?? Math.floor(Date.now() / 1000), text,
    from: { id: Number(sender), is_bot: false, first_name: 'Journey customer' },
    chat: { id: Number(options.group ?? sender), type: options.group ? 'supergroup' : 'private' },
    ...(options.group ? { message_thread_id: 17 } : {}),
  } }])
  await startTelegramPolling()
  try {
    await vi.waitFor(async () => expect(await acceptedEvent(fixture, id)).toBeDefined(), { timeout: 3000, interval: 10 })
  } finally { await stopTelegramPolling() }
  return { status: 200, data: null, event: await acceptedEvent(fixture, id), id }
}

async function deliver(fixture: Fixture, text: string, options: Parameters<typeof intake>[2] = {}) {
  const accepted = await intake(fixture, text, options)
  expect(accepted.status).toBe(200)
  expect(accepted.event).toBeDefined()
  await processChannelEvent(accepted.event!.id)
  return accepted
}

function outbound(provider: Provider) { return calls.filter(call => call.provider === provider && ['messages', 'sendMessage'].includes(call.method)) }
function bodyText(call: ProviderCall) { return call.provider === 'whatsapp' ? call.body.text?.body : call.body.text }
async function recover(provider: Provider) { return provider === 'whatsapp' ? recoverWhatsAppEvents() : recoverUnfinishedEvents() }
async function conversationRows(fixture: Fixture) {
  return db.select({ session: channelSessions, conversation: conversations }).from(channelSessions)
    .innerJoin(conversations, eq(conversations.id, channelSessions.conversationId)).where(eq(channelSessions.channelId, fixture.channelId))
}
async function upload(fixture: Fixture, text: string, customerPrivate: boolean) {
  let token: string | undefined
  let path = `/agents/${fixture.agentId}/documents`
  if (customerPrivate) {
    const minted = await api('POST', `/users/${fixture.customer}/token`, fixture.key, {})
    expect(minted.status).toBe(201)
    token = minted.data.token
    const kb = await api('POST', `/agents/${fixture.agentId}/customer-knowledge-bases`, undefined,
      { name: 'My customer account' }, { 'x-end-user-token': token! })
    expect(kb.status).toBe(201)
    path = `/knowledge-bases/${kb.data.id}/documents`
  }
  const uploaded = await api('POST', path, customerPrivate ? undefined : fixture.key,
    { name: customerPrivate ? 'Private account' : 'Customer policy', text }, token ? { 'x-end-user-token': token } : {})
  expect(uploaded.status).toBe(202)
  expect(boundary.ingest).toHaveBeenCalledWith(expect.objectContaining({ documentId: uploaded.data.documentId }))
  expect(await processPendingIngestionJob(uploaded.data.documentId)).toBe(true)
  const [document] = await db.select().from(documents).where(eq(documents.id, uploaded.data.documentId))
  expect(document?.status).toBe('ready')
  return (await db.select().from(chunks).where(eq(chunks.documentId, document!.id))).map(chunk => chunk.id)
}

beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (url.hostname === 'graph.facebook.com') {
      if (init?.method === 'GET') return Response.json({ id: url.pathname.split('/').at(-1), verified_name: 'Journey business' })
      const credential = new Headers(init?.headers).get('authorization') ?? ''
      const ok = ++sendAttempt !== failSendAttempt
      calls.push({ provider: 'whatsapp', method: 'messages', credential, body, ok })
      return ok ? Response.json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.journey.${sendAttempt}` }] })
        : Response.json({ error: { code: 131000, message: 'Fixture temporary outage' } }, { status: 503 })
    }
    if (url.hostname === 'api.telegram.org') {
      const [, bot, method = ''] = url.pathname.split('/')
      const credential = bot!.slice(3)
      if (method === 'getUpdates') {
        await new Promise(resolve => setTimeout(resolve, 10))
        const updates = polls.get(credential) ?? []
        polls.delete(credential)
        calls.push({ provider: 'telegram', method, credential, body, ok: true })
        return Response.json({ ok: true, result: updates })
      }
      if (method === 'getMe') return Response.json({ ok: true, result: { id: Number(credential.split(':')[0]), is_bot: true, first_name: 'Journey bot', username: 'journey_bot' } })
      const ok = method !== 'sendMessage' || ++sendAttempt !== failSendAttempt
      calls.push({ provider: 'telegram', method, credential, body, ok })
      return ok ? Response.json({ ok: true, result: method === 'sendMessage' ? { message_id: sendAttempt } : true })
        : Response.json({ ok: false, error_code: 503, description: 'Fixture temporary outage' }, { status: 503 })
    }
    throw new Error('Unexpected external request in messaging scenario')
  }))
})
beforeEach(() => {
  calls.length = 0; polls.clear(); sendAttempt = 0; failSendAttempt = 0
  boundary.complete.mockReset().mockResolvedValue(answer())
  boundary.enqueue.mockReset().mockResolvedValue(undefined)
  boundary.ingest.mockReset().mockResolvedValue(undefined)
})
afterEach(() => stopTelegramPolling())
afterAll(async () => {
  try { await stopTelegramPolling() }
  finally {
    vi.unstubAllGlobals()
    try { await sql.end({ timeout: 5 }) }
    finally { await scenarioDatabase.dispose() }
  }
})

it('recalls one linked phone order across channels and agents only for the right business and customer', async () => {
  const sales = await setup('telegram')
  const otherAgent = await api('POST', '/agents', sales.key, { name: 'Returns' })
  const phone = '919876543210'
  const sender = 'IN.123456789'
  const attach = async (agentId: string): Promise<Fixture> => {
    const businessPhone = `170000000${++serial}`
    const token = `journey-access-token-${serial}-123456789`
    const connected = await api('POST', `/agents/${agentId}/channels/whatsapp`, sales.key, {
      phoneNumberId: businessPhone, businessAccountId: account, accessToken: token,
      appSecret: sales.appSecret, verifyToken: verificationToken,
    })
    expect(connected.status).toBe(201)
    return { ...sales, provider: 'whatsapp', sender, agentId, channelId: connected.data.id, phone: businessPhone, token }
  }
  const whatsapp = await attach(sales.agentId)
  const returns = await attach(otherAgent.data.agent.id)
  const bind = { userId: sales.customer, provider: 'whatsapp', namespace: account, externalUserId: '+' + phone }
  expect((await api('POST', '/users/connect', sales.key, bind)).data.identity.externalUserId).toBe(phone)
  const fact = 'Ordered mobile phone SKU-725 for delivery next week.'
  const sop = 'SALES_ONLY_SOP_199'
  await upload(sales, sop, false)
  boundary.complete.mockResolvedValueOnce(action('remember_fact', { fact })).mockResolvedValueOnce(answer('Order recorded.'))
  await deliver(sales, 'Please remember my mobile phone order.')
  await deliver(whatsapp, 'Which phone did I order?', { phone })
  expect(boundary.complete.mock.calls.at(-1)![0].system).toContain(fact)
  expect(boundary.complete.mock.calls.at(-1)![0].system).toContain(sop)
  await deliver(returns, 'Which phone can I return?', { phone })
  expect(boundary.complete.mock.calls.at(-1)![0].system).toContain(fact)
  expect(boundary.complete.mock.calls.at(-1)![0].system).not.toContain(sop)
  expect((await conversationRows(returns))[0]!.conversation.endUserId).toBe(sales.customer)
  const linked = await api('GET', '/users/' + sales.customer, sales.key)
  expect(linked.data.identities).toHaveLength(2)

  await deliver(returns, 'What is my order?', { sender: 'IN.987654321' })
  expect(JSON.stringify(boundary.complete.mock.calls.at(-1))).not.toContain(fact)
  const stranger = await setup('whatsapp', { link: false })
  expect((await api('POST', '/users/connect', stranger.key, bind)).status).toBe(200)
  await deliver(stranger, 'What is my order?', { phone, sender })
  expect((await conversationRows(stranger))[0]!.conversation.endUserId).toBe(sales.customer)
  expect(JSON.stringify(boundary.complete.mock.calls.at(-1))).not.toContain(fact)
  expect(JSON.stringify(boundary.complete.mock.calls.at(-1))).not.toContain(sop)

  // Two explicit links that disagree must not be silently merged or used for delivery.
  const destination = { orgId: sales.orgId, agentId: returns.agentId, endUserId: sales.customer }
  expect((await privateWhatsAppDestination(destination))?.chatId).toBe(phone)
  await link(returns, 'different-owner')
  expect(await privateWhatsAppDestination(destination)).toBeNull()
  const before = outbound('whatsapp').length
  const generations = boundary.complete.mock.calls.length
  const conflicting = await deliver(returns, 'What is my order?', { phone })
  expect(outbound('whatsapp')).toHaveLength(before)
  expect(boundary.complete).toHaveBeenCalledTimes(generations)
  expect((await acceptedEvent(returns, conflicting.id))?.lastError).toContain('skipped')
})

for (const provider of ['whatsapp', 'telegram'] as const) describe(`${provider} real customer journeys`, () => {
  it('retains the same verified sender when an operator merges a queued message into a CRM profile', async () => {
    const fixture = await setup(provider, { link: false })
    const queued = await intake(fixture, 'What is the status of my order?')
    await link(fixture, fixture.customer, true)
    await processChannelEvent(queued.event!.id)
    expect((await conversationRows(fixture))[0]?.conversation.endUserId).toBe(fixture.customer)
    expect((await acceptedEvent(fixture, queued.id))?.senderIdentityId).toBe(queued.event!.senderIdentityId)
    expect(outbound(provider)).toHaveLength(1)
  })

  it('never forwards queued questions or cached answers after disconnect and reassignment', async () => {
    const fixture = await setup(provider)
    const old = await intake(fixture, 'Tell me about my last order.')
    boundary.complete.mockResolvedValueOnce(answer('Private receipt R77.'))
    failSendAttempt = 1
    await expect(processChannelEvent(old.event!.id)).rejects.toThrow()
    const queued = await intake(fixture, 'Please help with private order R77.')
    const disconnect = await api('DELETE', `/users/${fixture.customer}/identities/${old.event!.senderIdentityId}`, fixture.key)
    expect(disconnect.status).toBe(200)
    await link(fixture, 'other-customer')
    failSendAttempt = 0
    await processChannelEvent(old.event!.id)
    await processChannelEvent(queued.event!.id)
    expect(outbound(provider)).toHaveLength(1)
    expect(boundary.complete).toHaveBeenCalledTimes(1)
    for (const blocked of [old, queued]) {
      expect(await acceptedEvent(fixture, blocked.id)).toMatchObject({
        status: 'processed', lastError: expect.stringContaining('skipped'),
      })
    }
    await deliver(fixture, 'New question from the new owner.')
    expect(outbound(provider)).toHaveLength(2)
    expect(JSON.stringify(boundary.complete.mock.calls.at(-1))).not.toContain('R77')
  })

  it('drops a disconnected reminder destination and starts a clean conversation after reassignment', async () => {
    const fixture = await setup(provider, { template: true })
    boundary.complete.mockResolvedValueOnce(action('create_reminder', {
      title: 'Original reminder', message: 'Message for the original customer', timezone: 'UTC',
      dueAt: new Date(Date.now() + 3600_000).toISOString(),
    })).mockResolvedValueOnce(answer('Scheduled.'))
    await deliver(fixture, 'Remind me in an hour to check my booking.')
    const [old] = await conversationRows(fixture)
    const [reminder] = await db.select().from(reminders).where(eq(reminders.agentId, fixture.agentId))
    expect(reminder?.endUserId).toBe(fixture.customer)
    const [identity] = await db.select().from(endUserIdentities).where(eq(endUserIdentities.orgId, fixture.orgId))
    const unlink = await api('DELETE', `/users/${fixture.customer}/identities/${identity!.id}`, fixture.key)
    expect(unlink.status).toBe(200)
    if (provider === 'whatsapp') {
      const other = await api('POST', '/users/connect', fixture.key, {
        userId: fixture.customer, provider, externalUserId: fixture.sender, namespace: 'another-account',
      })
      expect(other.status).toBe(200)
    }
    const nextOwner = `${fixture.customer}-new`
    await link(fixture, nextOwner)
    const previousSends = outbound(provider).length
    await db.update(reminders).set({ nextFireAt: new Date(Date.now() - 1000) }).where(eq(reminders.id, reminder!.id))
    await runReminderTick()
    expect(outbound(provider)).toHaveLength(previousSends)
    const [audit] = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, reminder!.id))
    expect(audit).toMatchObject({ status: 'skipped', transport: null })
    await deliver(fixture, 'Hello from the new customer.')
    const [fresh] = await conversationRows(fixture)
    expect(fresh!.conversation.id).not.toBe(old!.conversation.id)
    expect(fresh!.conversation.endUserId).toBe(nextOwner)
    expect(boundary.complete.mock.calls.at(-1)![0].messages).toHaveLength(1)
  })

  it('recovers an intake queue outage, remembers a linked customer preference, and ignores completed provider replays', async () => {
    const fixture = await setup(provider)
    const fact = 'I prefer delivery after 6 pm.'
    const question = 'Please remember that I prefer delivery after 6 pm.'
    boundary.enqueue.mockRejectedValueOnce(new Error('Fixture queue restart'))
    const accepted = await intake(fixture, question)
    expect(accepted.status).toBe(provider === 'whatsapp' ? 503 : 200)
    expect(accepted.event?.status).toBe('pending')
    expect(boundary.complete).not.toHaveBeenCalled()
    await recover(provider)
    expect(boundary.enqueue).toHaveBeenCalledWith({ eventId: accepted.event!.id })
    boundary.complete.mockResolvedValueOnce(action('remember_fact', { fact })).mockResolvedValueOnce(answer('I will remember your evening delivery preference.'))
    await processChannelEvent(accepted.event!.id)
    const [storedFact] = await db.select().from(memories).where(and(eq(memories.agentId, fixture.agentId), eq(memories.endUserId, fixture.customer)))
    expect(storedFact?.fact).toBe(fact)
    const [identity] = await db.select().from(endUserIdentities).where(and(eq(endUserIdentities.orgId, fixture.orgId), eq(endUserIdentities.externalUserId, fixture.sender)))
    expect(identity?.endUserId).toBe(fixture.customer)
    const [context] = await conversationRows(fixture)
    expect(context?.conversation).toMatchObject({ endUserId: fixture.customer, visibility: 'private' })
    const transcript = await db.select().from(messages).where(eq(messages.conversationId, context!.conversation.id))
    expect(transcript).toHaveLength(2)
    expect(transcript.find(message => message.role === 'assistant')?.actions).toEqual([{ name: 'remember_fact', status: 'ok', summary: 'Remembered your fact' }])
    expect(JSON.parse(boundary.complete.mock.calls[1]![0].messages.at(-1).content)).toMatchObject({ ok: true })
    const replay = await intake(fixture, question, { id: accepted.id })
    expect(replay.event!.id).toBe(accepted.event!.id)
    await processChannelEvent(replay.event!.id)
    expect(await db.select().from(channelEvents).where(eq(channelEvents.channelId, fixture.channelId))).toHaveLength(1)
    expect(outbound(provider)).toHaveLength(1)
    expect(bodyText(outbound(provider)[0]!)).toContain('evening delivery')
    expect(boundary.complete).toHaveBeenCalledTimes(2)
    expect((await acceptedEvent(fixture, accepted.id))?.status).toBe('processed')
  })

  it('answers a customer from their uploaded account and memory, then keeps both out of a multi-participant group', async () => {
    const fixture = await setup(provider)
    const accountSecret = `${provider.toUpperCase()}_PRIVATE_ACCOUNT_86420`
    const fact = 'My confidential delivery code is 4321.'
    const publicPolicy = 'Shared policy: deliveries arrive within three working days.'
    const privateChunkIds = await upload(fixture, `Only this customer account: ${accountSecret}`, true)
    const publicChunkIds = await upload(fixture, publicPolicy, false)
    boundary.complete.mockResolvedValueOnce(action('remember_fact', { fact })).mockResolvedValueOnce(answer('Your private code is saved.'))
    await deliver(fixture, `Please remember that ${fact}`)
    boundary.complete.mockImplementationOnce(async (input: any) => {
      expect(input.system).toContain(accountSecret)
      expect(input.system).toContain(fact)
      expect(input.system).toContain(publicPolicy)
      return answer(`Your account is ${accountSecret}.`)
    })
    await deliver(fixture, 'Check my account and delivery preference.')
    const group = provider === 'whatsapp' ? 'api-managed-eligible-group-journey' : '-100700000001'
    const safeAnswer = 'Deliveries arrive within three working days.'
    boundary.complete.mockImplementation(async (input: any) => {
      expect(JSON.stringify(input)).not.toContain(accountSecret)
      expect(JSON.stringify(input)).not.toContain(fact)
      expect(JSON.stringify(input)).not.toContain('Your private code is saved')
      expect(input.system).toContain(publicPolicy)
      expect(input.tools.map((tool: any) => tool.name)).toEqual(['current_time', 'search_knowledge'])
      return answer(safeAnswer)
    })
    await deliver(fixture, 'Can this group see my account and the delivery policy?', { group })
    const otherSender = provider === 'whatsapp' ? `US.987654321${++serial}` : String(++serial)
    await deliver(fixture, 'What is the delivery policy?', { group, sender: otherSender })
    const contexts = await conversationRows(fixture)
    expect(contexts).toHaveLength(3)
    const groups = contexts.filter(context => context.conversation.visibility === 'group')
    expect(new Set(groups.map(context => context.conversation.id)).size).toBe(2)
    for (const context of groups) {
      const [reply] = await db.select().from(messages).where(and(eq(messages.conversationId, context.conversation.id), eq(messages.role, 'assistant')))
      expect(reply?.content).toBe(safeAnswer)
      expect(reply!.usedChunkIds).toEqual(expect.arrayContaining(publicChunkIds))
      expect(reply!.usedChunkIds.some(id => privateChunkIds.includes(id))).toBe(false)
    }
    const groupSends = outbound(provider).slice(-2)
    for (const sent of groupSends) {
      expect(sent.body).toMatchObject(provider === 'whatsapp' ? { to: group, recipient_type: 'group' } : { chat_id: group, message_thread_id: 17 })
      expect(JSON.stringify(sent.body)).not.toContain(accountSecret)
    }
  })

  it('resumes an interrupted long grounded answer after worker recovery without regenerating or repeating acknowledged parts', async () => {
    const fixture = await setup(provider)
    const evidence = 'Warranty guide: standard coverage lasts 24 months; keep the purchase receipt.'
    const cited = await upload(fixture, evidence, false)
    const longAnswer = `Warranty summary: ${'Coverage applies to manufacturing defects. '.repeat(220)}Keep your purchase receipt.`
    boundary.complete.mockImplementationOnce(async (input: any) => { expect(input.system).toContain(evidence); return answer(longAnswer) })
    const accepted = await intake(fixture, 'Give me the detailed warranty guide to share with my household.')
    failSendAttempt = 2
    await expect(processChannelEvent(accepted.event!.id)).rejects.toThrow()
    const partial = await acceptedEvent(fixture, accepted.id)
    expect(partial).toMatchObject({ status: 'error', responseText: longAnswer, sentPartCount: 1 })
    const acknowledged = outbound(provider).filter(call => call.ok)
    expect(acknowledged).toHaveLength(1)
    const firstPart = bodyText(acknowledged[0]!)
    boundary.enqueue.mockClear()
    await recover(provider)
    expect(boundary.enqueue).toHaveBeenCalledWith({ eventId: accepted.event!.id })
    failSendAttempt = 0
    await processChannelEvent(accepted.event!.id)
    await processChannelEvent(accepted.event!.id)
    expect(boundary.complete).toHaveBeenCalledTimes(1)
    const completed = await acceptedEvent(fixture, accepted.id)
    expect(completed?.status).toBe('processed')
    const sentParts = outbound(provider).filter(call => call.ok)
    expect(sentParts).toHaveLength(completed!.sentPartCount)
    expect(sentParts.filter(call => bodyText(call) === firstPart)).toHaveLength(1)
    expect(sentParts.map(bodyText).join('')).toBe(longAnswer)
    const [context] = await conversationRows(fixture)
    const transcript = await db.select().from(messages).where(eq(messages.conversationId, context!.conversation.id))
    expect(transcript).toHaveLength(2)
    expect(transcript.find(message => message.role === 'assistant')).toMatchObject({ content: longAnswer, completed: true, usedChunkIds: cited })
  })

  it(provider === 'whatsapp'
    ? 'delivers a delayed reminder to a merged customer using the rotated secret and approved template, with a stable retry audit'
    : 'delivers a merged customer reminder privately after bot token replacement, /new and group activity, with a stable retry audit', async () => {
    let fixture = await setup(provider, { link: false, template: true })
    const dueAt = new Date(Date.now() + 2 * 86400000).toISOString()
    const reminderMessage = 'Please bring your receipt to the service appointment.'
    boundary.complete.mockResolvedValueOnce(action('create_reminder', {
      title: 'Service appointment', message: reminderMessage, dueAt, timezone: 'Asia/Kolkata',
    })).mockResolvedValueOnce(answer('Your service appointment reminder is scheduled.'))
    await deliver(fixture, 'Remind me about my service appointment in two days. My timezone is Asia/Kolkata.')
    const [created] = await db.select().from(reminders).where(eq(reminders.agentId, fixture.agentId))
    expect(created).toMatchObject({ status: 'scheduled', source: 'tool', message: reminderMessage,
      endUserId: provider === 'whatsapp' ? `whatsapp:${account}:${fixture.sender}` : `telegram:${fixture.sender}` })
    await link(fixture, fixture.customer, true)
    const [merged] = await db.select().from(reminders).where(eq(reminders.id, created!.id))
    expect(merged?.endUserId).toBe(fixture.customer)
    let replacementToken: string
    if (provider === 'whatsapp') {
      replacementToken = `rotated-whatsapp-token-${++serial}-123456789`
      const replacementSecret = 'abcdef0123456789abcdef0123456789'
      const rotated = await api('PATCH', `/agents/${fixture.agentId}/channels/${fixture.channelId}/whatsapp`, fixture.key,
        { accessToken: replacementToken, appSecret: replacementSecret, verifyToken: 'rotated-verification-token-123456789', reminderTemplateName: 'service_appointment_v2' })
      expect(rotated.status).toBe(200)
      expect(rotated.data.groupsEnabled).toBe(true)
      const rejected = await intake(fixture, 'An old signature must not create accepted work.', { secret: fixture.appSecret })
      expect(rejected.status).toBe(401)
      expect(rejected.event).toBeUndefined()
      fixture = { ...fixture, token: replacementToken, appSecret: replacementSecret }
    } else {
      replacementToken = `${fixture.token.split(':')[0]}:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`
      expect((await api('DELETE', `/agents/${fixture.agentId}/channels/${fixture.channelId}`, fixture.key)).status).toBe(200)
      expect((await db.select().from(reminders).where(eq(reminders.id, created!.id)))[0]!.status).toBe('scheduled')
      const reconnected = await api('POST', `/agents/${fixture.agentId}/channels/telegram`, fixture.key, { token: replacementToken })
      expect(reconnected.status).toBe(201)
      fixture = { ...fixture, channelId: reconnected.data.id, token: replacementToken }
      boundary.complete.mockResolvedValue(answer('Your private chat is connected again.'))
      await deliver(fixture, 'I reconnected my private chat after replacing the bot token.')
    }
    const [prior] = await conversationRows(fixture)
    const beforeReset = boundary.complete.mock.calls.length
    await deliver(fixture, '/new')
    const [fresh] = await conversationRows(fixture)
    expect(fresh!.session.id).toBe(prior!.session.id)
    expect(fresh!.conversation.id).not.toBe(prior!.conversation.id)
    expect(fresh!.conversation).toMatchObject({ endUserId: fixture.customer, visibility: 'private' })
    expect(boundary.complete).toHaveBeenCalledTimes(beforeReset)
    if (provider === 'whatsapp') {
      // No further private contacts for two days. A group message cannot reopen
      // this customer's private free-form service window.
      const expired = String(Math.floor(Date.now() / 1000) - 2 * 86400)
      await sql`UPDATE channel_events SET payload = jsonb_set(payload, '{timestamp}', ${JSON.stringify(expired)}::jsonb)
        WHERE channel_id = ${fixture.channelId} AND payload->>'visibility' = 'private'`
    }
    const [credential] = await db.select().from(agentChannels).where(eq(agentChannels.id, fixture.channelId))
    expect(credential?.credentialEncrypted).toBe(true)
    const plain = decryptSecret(credential!.credential, true)
    expect(plain).toContain(replacementToken)
    expect(credential!.credential).not.toContain(replacementToken)
    if (provider === 'whatsapp') expect(JSON.parse(plain)).toMatchObject({ apiVersion: 'v26.0', reminderTemplateLanguage: 'en_GB', groupsEnabled: true })
    boundary.complete.mockResolvedValue(answer('The service desk opens at 9 am.'))
    await deliver(fixture, 'When does the service desk open?', { group: provider === 'whatsapp' ? 'eligible-service-group' : '-100700000002' })
    const sentBeforeReminder = outbound(provider).length
    failSendAttempt = sendAttempt + 1
    await db.update(reminders).set({ nextFireAt: new Date(Date.now() - 1000) }).where(eq(reminders.id, created!.id))
    expect(await runReminderTick()).toBe(1)
    expect((await db.select().from(reminders).where(eq(reminders.id, created!.id)))[0]!.status).toBe('scheduled')
    failSendAttempt = 0
    await db.update(reminders).set({ nextFireAt: new Date(Date.now() - 1000) }).where(eq(reminders.id, created!.id))
    expect(await runReminderTick()).toBe(1)
    expect(await runReminderTick()).toBe(0)
    const deliveries = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, created!.id))
    expect(deliveries.map(delivery => delivery.status).sort()).toEqual(['failed', 'ok'])
    expect(new Set(deliveries.map(delivery => delivery.occurrenceId)).size).toBe(1)
    expect(deliveries.every(delivery => delivery.transport === provider && delivery.message === reminderMessage)).toBe(true)
    const delivered = outbound(provider).slice(sentBeforeReminder)
    expect(delivered).toHaveLength(2)
    for (const call of delivered) {
      expect(call.credential).toBe(provider === 'whatsapp' ? `Bearer ${replacementToken}` : replacementToken)
      expect(call.body).toMatchObject(provider === 'whatsapp'
        ? { recipient: fixture.sender, recipient_type: 'individual', type: 'template', template: { name: 'service_appointment_v2', language: { code: 'en_GB' } } }
        : { chat_id: fixture.sender, text: reminderMessage })
    }
    if (provider === 'whatsapp') expect(delivered[1]!.body.template.components[0].parameters[0].text).toBe(reminderMessage)
    const [finished] = await db.select().from(reminders).where(eq(reminders.id, created!.id))
    expect(finished).toMatchObject({ endUserId: fixture.customer, status: 'completed', fireCount: 1, attemptCount: 0 })
    if (provider === 'whatsapp') {
      const disabled = await api('PATCH', `/agents/${fixture.agentId}/channels/${fixture.channelId}/whatsapp`, fixture.key, { groupsEnabled: false })
      expect(disabled.status).toBe(200)
      expect(disabled.data.groupsEnabled).toBe(false)
      const sentCount = outbound(provider).length
      const modelCount = boundary.complete.mock.calls.length
      const ignored = await intake(fixture, 'Do not process this group after operator disablement.', { group: 'eligible-service-group' })
      expect(ignored.status).toBe(200)
      expect(ignored.event).toBeUndefined()
      expect(outbound(provider)).toHaveLength(sentCount)
      expect(boundary.complete).toHaveBeenCalledTimes(modelCount)
    }
  })
})
