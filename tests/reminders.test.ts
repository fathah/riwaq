import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest'
import { eq } from 'drizzle-orm'

// Capture webhook deliveries instead of making real HTTP calls (assertPublicUrl
// would block a localhost test server anyway). One mock, controllable per test.
const sent: Array<{ url: string; secret: string; payload: any }> = []
let nextResult: { ok: boolean; status: number } | (() => never) = { ok: true, status: 200 }
let beforeSend: (() => Promise<void>) | undefined
const telegramSent: Array<{ chatId: string; text: string }> = []
let extractionText = '[]'
vi.mock('../src/lib/llm', async (orig) => ({
  ...await orig<typeof import('../src/lib/llm')>(),
  complete: vi.fn(async () => ({ text: extractionText, inputTokens: 20, outputTokens: 10, finishReason: 'stop' })),
}))
vi.mock('../src/lib/telegram', async (orig) => ({
  ...await orig<typeof import('../src/lib/telegram')>(),
  sendTelegramMessage: vi.fn(async (_token: string, input: { chatId: string; text: string }) => { telegramSent.push(input) }),
}))
vi.mock('../src/lib/webhook', async (orig) => {
  const actual = await orig<typeof import('../src/lib/webhook')>()
  return {
    ...actual, // keep the real signWebhook for the signature test
    postSignedWebhook: vi.fn(async (url: string, secret: string, payload: unknown) => {
      sent.push({ url, secret, payload })
      if (beforeSend) await beforeSend()
      if (typeof nextResult === 'function') return nextResult()
      return nextResult
    }),
  }
})

const { app } = await import('../src/index')
const { migrate } = await import('../src/db/migrate')
const { db, sql } = await import('../src/db/client')
const schema = await import('../src/db/schema')
const { runReminderTick, parseReminderExtractions, createReminder, createUserReminder, listUserReminders, cancelUserReminder, extractReminders } = await import('../src/services/reminders')
const { nextReminderOccurrence, parseReminderDateTime } = await import('../src/lib/reminder-time')
const { signWebhook } = await import('../src/lib/webhook')
const { complete } = await import('../src/lib/llm')
const { processLearn } = await import('../src/services/learn')
const { env } = await import('../src/env')

const { reminders, reminderDeliveries } = schema

async function api(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  )
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}

async function makeOrgAgent(name: string) {
  const org = (await api('POST', '/organizations', 'test-admin-token', { name: `${name}-org` })).json
  const agent = (await api('POST', '/agents', org.apiKey, { name })).json
  return { orgId: org.id, key: org.apiKey, agentId: agent.agent.id }
}

async function extractionTurn(agentId: string, endUserId: string, content: string, createdAt: Date) {
  const [conversation] = await db.insert(schema.conversations).values({ agentId, endUserId }).returning()
  const [message] = await db.insert(schema.messages).values({ conversationId: conversation!.id, role: 'user', content, createdAt }).returning()
  return message!
}

const future = () => new Date(Date.now() + 3600_000).toISOString()
// The API refuses a past dueAt, so to exercise the scheduler we create a future
// reminder then move its next_fire_at into the past (as time would).
async function makeDue(id: string) {
  await db.update(reminders).set({ nextFireAt: new Date(Date.now() - 1000) }).where(eq(reminders.id, id))
}

beforeAll(async () => {
  await migrate()
})
afterAll(async () => {
  await sql.end({ timeout: 5 })
})
beforeEach(() => {
  sent.length = 0
  nextResult = { ok: true, status: 200 }
  beforeSend = undefined
  telegramSent.length = 0
  extractionText = '[]'
})

describe('reminders API', () => {
  it('creates, lists, and cancels a reminder', async () => {
    const a = await makeOrgAgent('crud')
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, {
      title: 'Renew SSL cert',
      message: 'Your SSL certificate renews soon.',
      dueAt: future(),
    })
    expect(created.status).toBe(201)
    expect(created.json.status).toBe('scheduled')

    const list = await api('GET', `/agents/${a.agentId}/reminders`, a.key)
    expect(list.json).toHaveLength(1)

    const cancel = await api('DELETE', `/agents/${a.agentId}/reminders/${created.json.id}`, a.key)
    expect(cancel.status).toBe(200)
    const [row] = await db.select().from(reminders).where(eq(reminders.id, created.json.id))
    expect(row!.status).toBe('cancelled')
  })

  it('rejects a past dueAt and defaults the message to the title', async () => {
    const a = await makeOrgAgent('validate')
    const past = new Date(Date.now() - 1000).toISOString()
    expect((await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 't', message: 'm', dueAt: past })).status).toBe(400)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 't', dueAt: future() })
    expect(created.status).toBe(201)
    expect(created.json.message).toBe('t')
  })

  it('isolates reminders across orgs', async () => {
    const a = await makeOrgAgent('owner')
    const b = await makeOrgAgent('intruder')
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 't', message: 'm', dueAt: future() })
    expect((await api('GET', `/agents/${a.agentId}/reminders`, b.key)).status).toBe(404)
    expect((await api('DELETE', `/agents/${a.agentId}/reminders/${created.json.id}`, b.key)).status).toBe(404)
  })
})

// A literal public IP so the SSRF guard passes without needing DNS (delivery
// itself is mocked). 93.184.216.34 is example.com's address — public, not blocked.
const WEBHOOK_URL = 'https://93.184.216.34/riwaq'
async function configureWebhook(key: string) {
  const res = await api('PUT', '/organizations/webhook', key, { url: WEBHOOK_URL })
  return res.json.webhook.secret as string
}

describe('reminder scheduler', () => {
  it('fires a due reminder to the signed webhook and completes a one-off', async () => {
    const a = await makeOrgAgent('fire')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, {
      title: 'Renewal',
      message: 'Time to renew.',
      dueAt: future(),
    })
    await makeDue(created.json.id)

    const fired = await runReminderTick()
    expect(fired).toBeGreaterThanOrEqual(1)

    // Delivered to the configured webhook with the reminder payload.
    const mine = sent.filter((s) => s.payload.reminderId === created.json.id)
    expect(mine).toHaveLength(1)
    expect(mine[0].url).toBe(WEBHOOK_URL)
    expect(mine[0].payload).toMatchObject({ type: 'reminder', title: 'Renewal', message: 'Time to renew.' })

    const [row] = await db.select().from(reminders).where(eq(reminders.id, created.json.id))
    expect(row!.status).toBe('completed') // one-off done
    expect(row!.fireCount).toBe(1)

    const deliveries = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, created.json.id))
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.status).toBe('ok')
  })

  it('advances a recurring reminder to the next occurrence', async () => {
    const a = await makeOrgAgent('recurring')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, {
      title: 'Weekly report',
      message: 'Send the weekly report.',
      dueAt: future(),
      recurrence: 'weekly',
    })
    await makeDue(created.json.id)

    await runReminderTick()
    const [row] = await db.select().from(reminders).where(eq(reminders.id, created.json.id))
    expect(row!.status).toBe('scheduled') // still active
    expect(row!.fireCount).toBe(1)
    expect(new Date(row!.nextFireAt).getTime()).toBeGreaterThan(Date.now()) // moved into the future
  })

  it('marks a reminder errored when no webhook is configured', async () => {
    const a = await makeOrgAgent('nohook') // no webhook set
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 't', message: 'm', dueAt: future() })
    await makeDue(created.json.id)
    await runReminderTick()
    const [row] = await db.select().from(reminders).where(eq(reminders.id, created.json.id))
    expect(row!.status).toBe('error')
    const [delivery] = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, created.json.id))
    expect(delivery!.status).toBe('skipped')
  })

  it('retries (stays scheduled) when the webhook fails, up to the cap', async () => {
    const a = await makeOrgAgent('retry')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 't', message: 'm', dueAt: future() })
    await makeDue(created.json.id)
    nextResult = { ok: false, status: 500 }

    await runReminderTick()
    const [row] = await db.select().from(reminders).where(eq(reminders.id, created.json.id))
    expect(row!.status).toBe('scheduled') // rescheduled for retry
    expect(row!.attemptCount).toBe(1)
    expect(new Date(row!.nextFireAt).getTime()).toBeGreaterThan(Date.now())
  })
})

describe('webhook signing', () => {
  it('produces a stable HMAC over timestamp + body', () => {
    const sig = signWebhook('secret', '1700000000', '{"a":1}')
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/)
    // Deterministic for the same inputs, different when the body changes.
    expect(signWebhook('secret', '1700000000', '{"a":1}')).toBe(sig)
    expect(signWebhook('secret', '1700000000', '{"a":2}')).not.toBe(sig)
  })
})

describe('reminder auto-extraction (pure parse + guardrails)', () => {
  const now = new Date('2026-07-11T00:00:00Z')
  it('keeps future dated items and drops past / out-of-horizon / malformed ones', () => {
    const raw = `Here you go: [
      {"title":"Renew domain","dueDate":"2027-01-01","recurrence":"yearly"},
      {"title":"Past thing","dueDate":"2020-01-01"},
      {"title":"Too far","dueDate":"2099-01-01"},
      {"title":"","dueDate":"2027-02-02"},
      {"title":"No date"}
    ]`
    const out = parseReminderExtractions(raw, now, 1825)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ title: 'Renew domain', recurrence: 'yearly' })
    expect(out[0]!.dueAt.toISOString().slice(0, 10)).toBe('2027-01-01')
  })

  it('returns [] for non-array or junk output', () => {
    expect(parseReminderExtractions('no json here', now, 1825)).toEqual([])
    expect(parseReminderExtractions('{"not":"array"}', now, 1825)).toEqual([])
  })
})

describe('reminder recovery and delivery guarantees', () => {
  it('reclaims an expired firing claim while concurrent ticks deliver one occurrence', async () => {
    const a = await makeOrgAgent('abandoned')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 'recovered', dueAt: future() })
    await db.update(reminders).set({ status: 'firing', claimUntil: new Date(Date.now() - 1000), attemptCount: 1 }).where(eq(reminders.id, created.json.id))
    await Promise.all([runReminderTick(), runReminderTick()])
    expect(sent.filter((s) => s.payload.reminderId === created.json.id)).toHaveLength(1)
    const row = (await db.select().from(reminders).where(eq(reminders.id, created.json.id)))[0]!
    expect(row.status).toBe('completed')
    expect(row.fireCount).toBe(1)
    expect(row.claimUntil).toBeNull()
  })

  it('does not steal a live claim and lets an operator cancel it', async () => {
    const a = await makeOrgAgent('live-claim')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 'busy', dueAt: future() })
    await db.update(reminders).set({ status: 'firing', claimUntil: new Date(Date.now() + 60_000) }).where(eq(reminders.id, created.json.id))
    await runReminderTick()
    expect(sent.filter((s) => s.payload.reminderId === created.json.id)).toHaveLength(0)
    expect((await api('DELETE', `/agents/${a.agentId}/reminders/${created.json.id}`, a.key)).status).toBe(200)
  })

  it('cannot resurrect a reminder cancelled while delivery is in flight', async () => {
    const a = await makeOrgAgent('cancel-race')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 'cancel me', dueAt: future(), recurrence: 'daily' })
    await makeDue(created.json.id)
    beforeSend = async () => { await api('DELETE', `/agents/${a.agentId}/reminders/${created.json.id}`, a.key) }
    await runReminderTick()
    const row = (await db.select().from(reminders).where(eq(reminders.id, created.json.id)))[0]!
    expect(row.status).toBe('cancelled')
    expect(row.fireCount).toBe(0)
  })

  it('retries the same occurrence and body, then advances from the original schedule', async () => {
    const a = await makeOrgAgent('stable-retry')
    await configureWebhook(a.key)
    const dueAt = new Date(Date.now() + 3_600_000)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 'daily', prompt: 'Write a friendly reminder', dueAt: dueAt.toISOString(), recurrence: 'daily' })
    await makeDue(created.json.id)
    extractionText = 'First generated body'
    nextResult = { ok: false, status: 500 }
    await runReminderTick()
    let row = (await db.select().from(reminders).where(eq(reminders.id, created.json.id)))[0]!
    expect(row.attemptCount).toBe(1)
    expect(row.scheduledFor.toISOString()).toBe(dueAt.toISOString())
    expect(row.nextFireAt.toISOString()).not.toBe(row.scheduledFor.toISOString())
    await makeDue(created.json.id)
    extractionText = 'Changed model response'
    nextResult = { ok: true, status: 200 }
    await runReminderTick()
    const mine = sent.filter((s) => s.payload.reminderId === created.json.id)
    expect(mine).toHaveLength(2)
    expect(mine[0]!.payload.occurrenceId).toBe(mine[1]!.payload.occurrenceId)
    expect(mine[1]!.payload.message).toBe('First generated body')
    row = (await db.select().from(reminders).where(eq(reminders.id, created.json.id)))[0]!
    expect(row.scheduledFor.toISOString()).toBe(new Date(dueAt.getTime() + 86_400_000).toISOString())
  })

  it('bounds abandoned attempts and allows explicit recovery after fixing delivery', async () => {
    const a = await makeOrgAgent('exhausted')
    await configureWebhook(a.key)
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { title: 'retry', dueAt: future() })
    await db.update(reminders).set({ status: 'firing', claimUntil: null, attemptCount: 5 }).where(eq(reminders.id, created.json.id))
    await runReminderTick()
    let row = (await db.select().from(reminders).where(eq(reminders.id, created.json.id)))[0]!
    expect(row.status).toBe('error')
    const retry = await api('POST', `/agents/${a.agentId}/reminders/${created.json.id}/retry`, a.key)
    expect(retry.status).toBe(200)
    await runReminderTick()
    row = (await db.select().from(reminders).where(eq(reminders.id, created.json.id)))[0]!
    expect(row.status).toBe('completed')
  })
})

describe('user-scoped reminder actions', () => {
  it('deduplicates concurrent tool retries and prevents access to another user or organization', async () => {
    const a = await makeOrgAgent('user-scope')
    const b = await makeOrgAgent('other-org')
    await configureWebhook(a.key)
    await configureWebhook(b.key)
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const input = { ...scope, title: 'Private appointment', dueAt: new Date(future()), timezone: 'Asia/Kolkata', idempotencyKey: 'turn-123:1', sourceTurnId: 'turn-123' }
    const [first, replay] = await Promise.all([createUserReminder(input), createUserReminder(input)])
    expect(first.id).toBe(replay.id)
    expect(first.source).toBe('tool')
    expect(first.timezone).toBe('Asia/Kolkata')
    expect(await listUserReminders(scope)).toHaveLength(1)
    expect(await listUserReminders({ ...scope, endUserId: 'bob' })).toEqual([])
    expect(await cancelUserReminder({ ...scope, endUserId: 'bob' }, first.id)).toBe(false)
    expect(await cancelUserReminder({ ...scope, orgId: b.orgId }, first.id)).toBe(false)
    await expect(createUserReminder({ ...input, orgId: b.orgId })).rejects.toThrow('agent not found')
    expect(await cancelUserReminder(scope, first.id)).toBe(true)
    expect(await cancelUserReminder(scope, first.id)).toBe(true)
  })

  it('accepts local API times, validates DST gaps, and uses idempotency on replay', async () => {
    const a = await makeOrgAgent('timezone-api')
    const body = { title: 'Coffee', dueAt: '2030-09-08T17:00', timezone: 'Asia/Kolkata', idempotencyKey: 'client-unique' }
    const created = await api('POST', `/agents/${a.agentId}/reminders`, a.key, body)
    expect(created.status).toBe(201)
    expect(created.json.dueAt).toBe('2030-09-08T11:30:00.000Z')
    expect((await api('POST', `/agents/${a.agentId}/reminders`, a.key, body)).json.id).toBe(created.json.id)
    expect((await api('POST', `/agents/${a.agentId}/reminders`, a.key, { ...body, dueAt: '2030-03-10T02:30', timezone: 'America/New_York', idempotencyKey: 'gap' })).status).toBe(400)
  })
})

async function telegramFixture(name: string, privateChat: boolean) {
  const a = await makeOrgAgent(name)
  const identity = '7654321'
  await db.insert(schema.endUsers).values({ orgId: a.orgId, id: 'canonical-customer' })
  await db.insert(schema.endUserIdentities).values({ orgId: a.orgId, endUserId: 'canonical-customer', provider: 'telegram', externalUserId: identity })
  const [channel] = await db.insert(schema.agentChannels).values({ orgId: a.orgId, agentId: a.agentId, provider: 'telegram', externalId: a.agentId, displayName: 'Test bot', credential: 'test-token', status: 'active' }).returning()
  const [conversation] = await db.insert(schema.conversations).values({ agentId: a.agentId, endUserId: 'canonical-customer' }).returning()
  await db.insert(schema.channelSessions).values({ channelId: channel!.id, externalUserId: identity, externalChatId: privateChat ? identity : '-100123456', conversationId: conversation!.id })
  return a
}

describe('private Telegram reminder delivery', () => {
  it('rejects tool scheduling without a usable delivery route', async () => {
    const a = await makeOrgAgent('no-delivery-route')
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    await expect(createUserReminder({ ...scope, title: 'Send nothing', dueAt: new Date(future()) })).rejects.toThrow('No delivery route')
    expect(await listUserReminders(scope)).toEqual([])
  })
  it('resolves a canonical user to this agent private chat without an org webhook', async () => {
    const a = await telegramFixture('telegram-reminder', true)
    const reminder = await createUserReminder({ orgId: a.orgId, agentId: a.agentId, endUserId: 'canonical-customer', title: 'Private reminder', dueAt: new Date(future()) })
    await makeDue(reminder.id)
    await runReminderTick()
    expect(telegramSent).toEqual([{ chatId: '7654321', text: 'Private reminder' }])
    expect((await db.select().from(reminders).where(eq(reminders.id, reminder.id)))[0]!.status).toBe('completed')
    expect((await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, reminder.id)))[0]!.transport).toBe('telegram')
  })

  it('never sends a private reminder to a group-only session', async () => {
    const a = await telegramFixture('telegram-group', false)
    await expect(createUserReminder({ orgId: a.orgId, agentId: a.agentId, endUserId: 'canonical-customer', title: 'Private reminder', dueAt: new Date(future()) })).rejects.toThrow('No delivery route')
    const reminder = await api('POST', `/agents/${a.agentId}/reminders`, a.key, { endUserId: 'canonical-customer', title: 'Private reminder', dueAt: future() })
    await makeDue(reminder.json.id)
    await runReminderTick()
    expect(telegramSent).toEqual([])
    expect((await db.select().from(reminders).where(eq(reminders.id, reminder.json.id)))[0]!.status).toBe('error')
  })

  it('honors an explicitly configured webhook before Telegram', async () => {
    const a = await telegramFixture('telegram-webhook', true)
    await configureWebhook(a.key)
    const reminder = await createUserReminder({ orgId: a.orgId, agentId: a.agentId, endUserId: 'canonical-customer', title: 'Private reminder', dueAt: new Date(future()) })
    await makeDue(reminder.id)
    await runReminderTick()
    expect(telegramSent).toEqual([])
    expect(sent.filter((s) => s.payload.reminderId === reminder.id)).toHaveLength(1)
  })
})

describe('timezone and recurrence semantics', () => {
  it('retains same-day time, explicit offsets, and rejects invalid dates', () => {
    const now = new Date('2030-09-08T09:00:00Z')
    const parsed = parseReminderExtractions(JSON.stringify([
      { title: 'today at 5pm', dueAt: '2030-09-08T17:00', timezone: 'Asia/Kolkata' },
      { title: 'in 30 minutes', dueAt: '2030-09-08T09:30:00Z', timezone: 'UTC' },
      { title: 'calendar typo', dueAt: '2030-02-30T12:00:00Z' },
    ]), now, 365)
    expect(parsed.map((p) => p.dueAt.toISOString())).toEqual(['2030-09-08T11:30:00.000Z', '2030-09-08T09:30:00.000Z'])
    expect(parseReminderDateTime('2030-09-08', 'Asia/Kolkata')!.toISOString()).toBe('2030-09-08T03:30:00.000Z')
    expect(parseReminderDateTime('2030-09-08T12:00:00+05:30')!.toISOString()).toBe('2030-09-08T06:30:00.000Z')
    expect(parseReminderDateTime('2030-13-08T12:00')).toBeNull()
    expect(parseReminderDateTime('2030-09-08T25:00')).toBeNull()
    expect(parseReminderExtractions('[{"title":"missing time","dueDate":"2030-09-09"}]', now, 365, 'UTC', true)).toEqual([])
  })

  it('preserves month-end and leap-day anchors after clamped occurrences', () => {
    const january = new Date('2030-01-31T09:00:00Z')
    const february = nextReminderOccurrence(january, 'monthly', january)
    expect(february.toISOString()).toBe('2030-02-28T09:00:00.000Z')
    expect(nextReminderOccurrence(january, 'monthly', february).toISOString()).toBe('2030-03-31T09:00:00.000Z')
    expect(nextReminderOccurrence(new Date('2028-02-29T09:00:00Z'), 'yearly', new Date('2031-03-01T00:00:00Z')).toISOString()).toBe('2032-02-29T09:00:00.000Z')
  })

  it('preserves wall time through DST and shifts nonexistent recurrence times forward', () => {
    const before = parseReminderDateTime('2030-03-09T09:00', 'America/New_York')!
    expect(nextReminderOccurrence(before, 'daily', before, 'America/New_York').toISOString()).toBe('2030-03-10T13:00:00.000Z')
    expect(parseReminderDateTime('2030-03-10T02:30', 'America/New_York')).toBeNull()
    const gapAnchor = parseReminderDateTime('2030-03-09T02:30', 'America/New_York')!
    expect(nextReminderOccurrence(gapAnchor, 'daily', gapAnchor, 'America/New_York').toISOString()).toBe('2030-03-10T07:30:00.000Z')
    expect(parseReminderDateTime('2030-11-03T01:30', 'America/New_York')!.toISOString()).toBe('2030-11-03T05:30:00.000Z')
  })

  it('does not let completed history or another occurrence with the same title block extraction', async () => {
    const a = await makeOrgAgent('extraction-dedup')
    await configureWebhook(a.key)
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const completed = await createUserReminder({ ...scope, title: 'Take medication', dueAt: new Date('2030-09-08T09:00:00Z') })
    await db.update(reminders).set({ status: 'completed' }).where(eq(reminders.id, completed.id))
    extractionText = JSON.stringify([
      { title: 'Take medication', dueAt: '2030-09-08T17:00:00Z' },
      { title: 'Take medication', dueAt: '2030-09-09T17:00:00Z' },
    ])
    const userMessage = 'Remind me today and tomorrow at 5pm'
    const turn = await extractionTurn(a.agentId, scope.endUserId, userMessage, new Date('2030-09-08T10:00:00Z'))
    const opts = { ...scope, userMessage, sourceTurnId: turn.id, llm: { provider: 'anthropic' as const, apiKey: 'test-key', model: 'test' } }
    await extractReminders(opts)
    await extractReminders(opts)
    expect(await listUserReminders(scope)).toHaveLength(2)
  })

  it('keeps extraction slots idempotent when a retry changes model wording and dates', async () => {
    const a = await makeOrgAgent('extraction-stable-slots')
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const userMessage = 'Remind me to call in 30 minutes'
    const turn = await extractionTurn(a.agentId, scope.endUserId, userMessage, new Date('2030-09-08T10:00:00Z'))
    const opts = { ...scope, userMessage, sourceTurnId: turn.id, llm: { provider: 'anthropic' as const, apiKey: 'test-key', model: 'test' } }
    extractionText = '[{"title":"Call","dueAt":"2030-09-08T10:30:00Z"}]'
    await extractReminders(opts)
    const [original] = await listUserReminders(scope)
    await cancelUserReminder(scope, original!.id)

    extractionText = '[{"title":"Make the phone call","dueAt":"2030-09-08T10:40:00Z"},{"title":"Extra invented call","dueAt":"2030-09-08T11:00:00Z"}]'
    await extractReminders(opts)
    const rows = await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: original!.id, status: 'cancelled', title: 'Call' })
    expect(rows[0]!.dueAt.toISOString()).toBe('2030-09-08T10:30:00.000Z')
  })

  it('resolves relative dates from the persisted user turn for delayed legacy learning jobs', async () => {
    const a = await makeOrgAgent('extraction-source-time')
    const createdAt = new Date(Date.now() - 5 * 60_000)
    const dueAt = new Date(createdAt.getTime() + 30 * 60_000)
    const message = await extractionTurn(a.agentId, 'alice', 'Remind me to call in 30 minutes', createdAt)
    const payload = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice', userMessageId: message.id,
      userMessage: message.content, assistantMessage: 'I will remember that.', questionEmbedding: [1, 0, 0, 0, 0, 0, 0, 0],
      topSimilarity: 0, provider: null, model: null, timezone: 'UTC', skipMemoryExtraction: true }
    const previous = env.REMINDER_AUTO_EXTRACT
    const callStart = vi.mocked(complete).mock.calls.length
    env.REMINDER_AUTO_EXTRACT = true
    extractionText = JSON.stringify([{ title: 'Call', dueAt: dueAt.toISOString() }])
    try {
      await processLearn(payload)
      await processLearn(payload)
    } finally { env.REMINDER_AUTO_EXTRACT = previous }
    const extractionCalls = vi.mocked(complete).mock.calls.slice(callStart).filter(([input]) => input.system.startsWith('Extract concrete future commitments'))
    expect(extractionCalls).toHaveLength(1)
    expect(extractionCalls[0]![0].messages[0]!.content).toContain(`Current instant: ${message.createdAt.toISOString()}`)
    const rows = await listUserReminders({ orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.dueAt.toISOString()).toBe(dueAt.toISOString())
  })

  it('replays a capped partial plan without charging capacity for a cancelled slot', async () => {
    const a = await makeOrgAgent('extraction-partial-replay')
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const turn = await extractionTurn(a.agentId, scope.endUserId, 'Call today and tomorrow at 5pm', new Date('2030-09-08T10:00:00Z'))
    const items = [
      { title: 'Call', dueAt: '2030-09-08T17:00:00.000Z', timezone: 'UTC', recurrence: null },
      { title: 'Call', dueAt: '2030-09-09T17:00:00.000Z', timezone: 'UTC', recurrence: null },
    ]
    await db.update(schema.messages).set({ reminderExtractionPlan: { version: 1, items } }).where(eq(schema.messages.id, turn.id))
    const first = await createReminder({ ...scope, ...items[0]!, dueAt: new Date(items[0]!.dueAt), source: 'auto', sourceTurnId: turn.id, idempotencyKey: `${turn.id}:slot:0` })
    await cancelUserReminder(scope, first.id)
    const unrelated = await createReminder({ ...scope, title: 'Unrelated appointment', dueAt: new Date('2030-09-11T17:00:00Z') })
    const callStart = vi.mocked(complete).mock.calls.length
    extractionText = '[{"title":"Changed date","dueAt":"2030-09-10T17:00:00Z"}]'
    const previousCap = env.REMINDER_MAX_PER_USER
    env.REMINDER_MAX_PER_USER = 2
    try {
      await extractReminders({ ...scope, userMessage: turn.content, sourceTurnId: turn.id, llm: { provider: 'anthropic', apiKey: 'test-key', model: 'test' } })
    } finally { env.REMINDER_MAX_PER_USER = previousCap }
    expect(vi.mocked(complete).mock.calls.length).toBe(callStart)
    const rows = await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))
    expect(rows).toHaveLength(3)
    expect(rows.find(row => row.id === first.id)!.status).toBe('cancelled')
    expect(rows.find(row => row.id !== first.id && row.id !== unrelated.id)!.dueAt.toISOString()).toBe(items[1]!.dueAt)
    expect(rows.filter(row => row.status === 'scheduled')).toHaveLength(2)
  })

  it('adopts legacy fingerprint-keyed schedules without reviving cancelled or completed reminders', async () => {
    const a = await makeOrgAgent('extraction-legacy-adoption')
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const turn = await extractionTurn(a.agentId, scope.endUserId, 'Call in 30 minutes', new Date('2030-09-08T10:00:00Z'))
    const legacy = []
    for (const date of ['2030-09-08T10:30:00.000Z', '2030-09-09T10:30:00.000Z']) {
      const fingerprint = JSON.stringify(['call', date, null])
      legacy.push(await createReminder({ ...scope, title: 'Call', dueAt: new Date(date), source: 'auto', sourceTurnId: turn.id, idempotencyKey: `${turn.id}:${fingerprint}` }))
    }
    await cancelUserReminder(scope, legacy[0]!.id)
    await db.update(reminders).set({ status: 'completed' }).where(eq(reminders.id, legacy[1]!.id))
    extractionText = '[{"title":"Changed model date","dueAt":"2030-09-10T17:00:00Z"}]'
    const callStart = vi.mocked(complete).mock.calls.length
    const opts = { ...scope, userMessage: turn.content, sourceTurnId: turn.id, llm: { provider: 'anthropic' as const, apiKey: 'test-key', model: 'test' } }
    await extractReminders(opts)
    await extractReminders(opts)
    expect(vi.mocked(complete).mock.calls.length).toBe(callStart)
    const rows = await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.id).sort()).toEqual(legacy.map(row => row.id).sort())
    expect(rows.map(row => row.status).sort()).toEqual(['cancelled', 'completed'])
    const [saved] = await db.select({ plan: schema.messages.reminderExtractionPlan }).from(schema.messages).where(eq(schema.messages.id, turn.id))
    expect(saved!.plan).toMatchObject({ version: 1, items: expect.arrayContaining(legacy.map(row => expect.objectContaining({ adoptedReminderId: row.id }))) })
  })

  it('leaves malformed and truncated extractions retryable, meters every attempt, and saves only a complete plan', async () => {
    const a = await makeOrgAgent('extraction-retry')
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const turn = await extractionTurn(a.agentId, scope.endUserId, 'Call in one hour', new Date())
    const valid = { title: 'Call', dueAt: future() }
    const payload = { ...scope, userMessageId: turn.id, userMessage: turn.content, assistantMessage: 'OK',
      topSimilarity: 0, provider: null, model: null, timezone: 'UTC', skipMemoryExtraction: true, skipTopicClassification: true }
    const previous = env.REMINDER_AUTO_EXTRACT
    env.REMINDER_AUTO_EXTRACT = true
    try {
      const invalid = [
        { text: '[]', finishReason: 'length' as const },
        { text: '[{"title":"Call"', finishReason: 'stop' as const },
        { text: '{"items":[]}', finishReason: 'stop' as const },
        { text: JSON.stringify([valid, { title: 'Empty date' }]), finishReason: 'stop' as const },
        { text: JSON.stringify([valid, { ...valid, dueAt: '2030-02-30T12:00:00Z' }]), finishReason: 'stop' as const },
      ]
      for (const result of invalid) {
        vi.mocked(complete).mockResolvedValueOnce({ ...result, inputTokens: 20, outputTokens: 10 })
        await expect(processLearn(payload)).rejects.toThrow('learning job failed')
        const [row] = await db.select().from(schema.messages).where(eq(schema.messages.id, turn.id))
        expect(row!.reminderExtractionPlan).toBeNull()
        expect(await listUserReminders(scope)).toHaveLength(0)
      }
      extractionText = JSON.stringify([valid])
      await processLearn(payload)
      await processLearn(payload)
      expect(await listUserReminders(scope)).toMatchObject([{ title: 'Call', source: 'auto' }])
      const [usage] = await db.select().from(schema.organizationUsage).where(eq(schema.organizationUsage.orgId, a.orgId))
      expect(usage).toMatchObject({ inputTokens: 20 * (invalid.length + 1), outputTokens: 10 * (invalid.length + 1) })
    } finally { env.REMINDER_AUTO_EXTRACT = previous }
  })

  it('persists empty extractions and rejects oversized saved plans instead of generating replacements', async () => {
    const a = await makeOrgAgent('extraction-plan-validation')
    const scope = { orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }
    const turn = await extractionTurn(a.agentId, scope.endUserId, 'No concrete time to remind me', new Date('2030-09-08T10:00:00Z'))
    const opts = { ...scope, userMessage: turn.content, sourceTurnId: turn.id, llm: { provider: 'anthropic' as const, apiKey: 'test-key', model: 'test' } }
    extractionText = '[]'
    await extractReminders(opts)
    const callStart = vi.mocked(complete).mock.calls.length
    extractionText = '[{"title":"Invented","dueAt":"2030-09-10T17:00:00Z"}]'
    expect(await extractReminders(opts)).toEqual({ inputTokens: 0, outputTokens: 0 })
    expect(vi.mocked(complete).mock.calls.length).toBe(callStart)
    const item = { title: 'Call', dueAt: '2030-09-10T17:00:00.000Z', timezone: 'UTC', recurrence: null }
    await db.update(schema.messages).set({ reminderExtractionPlan: { version: 1, items: Array(101).fill(item) } }).where(eq(schema.messages.id, turn.id))
    await expect(extractReminders(opts)).rejects.toThrow()
    await expect(extractReminders({ ...opts, endUserId: 'bob' })).rejects.toThrow('Reminder source turn not found')
    expect(await listUserReminders(scope)).toEqual([])
    expect(vi.mocked(complete).mock.calls.length).toBe(callStart)
  })
})
