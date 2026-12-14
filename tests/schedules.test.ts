import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppEnv } from '../src/types'
import { nextCronOccurrence, parseCronExpression, validateCronExpression } from '../src/lib/cron'

const mocks = vi.hoisted(() => ({ prepare: vi.fn(), run: vi.fn(), rate: vi.fn(async () => ({ allowed: true, remaining: 100, retryAfter: 0 })) }))
vi.mock('../src/services/chat', () => ({ prepareChatTurn: mocks.prepare, runPrepared: mocks.run }))
vi.mock('../src/lib/rate-limit', () => ({ checkRateLimit: mocks.rate }))

const { migrate } = await import('../src/db/migrate')
const { db, sql } = await import('../src/db/client')
const { agents, organizations, endUsers, messages, reminders } = await import('../src/db/schema')
const { scheduledWorkflows, scheduledRuns } = await import('../src/db/schedules-schema')
const { createSchedule, listSchedules, getSchedule, cancelSchedule, retrySchedule, runScheduleTick } = await import('../src/services/schedules')
const { schedulesRoute } = await import('../src/routes/schedules')
const { hashApiKey } = await import('../src/lib/api-key')
const { signEndUserToken } = await import('../src/lib/end-user-token')
const { env } = await import('../src/env')
const app = new Hono<AppEnv>().route('/', schedulesRoute)
const orgIds: string[] = []

async function fixture(name: string) {
  const key = `schedule-fixture-${randomUUID()}`
  const [org] = await db.insert(organizations).values({ name, apiKeyHash: hashApiKey(key), webhookUrl: 'https://example.com/reminders', webhookSecret: 'fixture' }).returning()
  orgIds.push(org!.id)
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name }).returning()
  return { orgId: org!.id, agentId: agent!.id, key }
}
const input = (scope: { orgId: string; agentId: string }, overrides: Record<string, unknown> = {}) => ({ ...scope, endUserId: 'alice', title: 'Morning summary', prompt: 'Summarize my open orders', timezone: 'UTC', runAt: new Date(Date.now() + 3600_000), ...overrides })
async function makeDue(id: string) {
  const due = new Date(Date.now() - 60_000)
  await db.update(scheduledWorkflows).set({ nextRunAt: due, nextAttemptAt: due }).where(eq(scheduledWorkflows.id, id))
  return due
}
async function request(method: string, path: string, key: string, body?: unknown, token?: string) {
  return app.request(path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(token ? { 'x-end-user-token': token } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
}

beforeAll(() => migrate())
beforeEach(() => {
  vi.clearAllMocks()
  mocks.rate.mockResolvedValue({ allowed: true, remaining: 100, retryAfter: 0 })
  mocks.prepare.mockImplementation(async (input: any) => {
    const [message] = await db.insert(messages).values({ conversationId: input.conversationId, role: 'assistant', content: 'Your open orders report' }).returning()
    return { messageId: message!.id, input }
  })
  mocks.run.mockImplementation(async (prepared: any) => ({ messageId: prepared.messageId, answer: 'Your open orders report', finishReason: 'stop', actions: [] }))
})
afterAll(async () => {
  if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds))
  await sql.end({ timeout: 5 })
})

describe('cron calendar semantics', () => {
  it('supports numeric lists, ranges, steps, weekday Sunday aliases and restricted day OR matching', () => {
    expect(parseCronExpression('*/15 9-17 * * 1-5').minute.values).toEqual([0, 15, 30, 45])
    expect(parseCronExpression('0 9 * * 7').weekday.values).toEqual([0])
    // 1 January 2030 is Tuesday. Restricted Monday OR day 2 selects Wednesday 2.
    expect(nextCronOccurrence('0 9 2 * 1', 'UTC', new Date('2030-01-01T10:00:00Z')).toISOString()).toBe('2030-01-02T09:00:00.000Z')
    expect(nextCronOccurrence('0 9 */2 * *', 'UTC', new Date('2030-01-01T10:00:00Z')).toISOString()).toBe('2030-01-03T09:00:00.000Z')
  })
  it('preserves local time, skips spring gaps, and runs folded hours only once', () => {
    expect(nextCronOccurrence('0 9 * * *', 'Asia/Dubai', new Date('2030-01-01T04:00:00Z')).toISOString()).toBe('2030-01-01T05:00:00.000Z')
    expect(nextCronOccurrence('30 2 * * *', 'America/New_York', new Date('2030-03-09T08:00:00Z')).toISOString()).toBe('2030-03-11T06:30:00.000Z')
    const first = nextCronOccurrence('30 1 * * *', 'America/New_York', new Date('2030-11-03T04:00:00Z'))
    expect(first.toISOString()).toBe('2030-11-03T05:30:00.000Z')
    expect(nextCronOccurrence('30 1 * * *', 'America/New_York', first).toISOString()).toBe('2030-11-04T06:30:00.000Z')
  })
  it('rejects malformed, impossible, timezone-invalid and too-frequent schedules', () => {
    for (const cron of ['* * * * * *', '60 * * * *', '*/0 * * * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * 8', '@daily']) expect(() => parseCronExpression(cron)).toThrow()
    expect(() => validateCronExpression('* * * * *', 'UTC')).toThrow('at least 5 minutes')
    expect(() => validateCronExpression('59,1 * * * *', 'UTC')).toThrow('at least 5 minutes')
    expect(() => nextCronOccurrence('0 0 31 2 *', 'UTC', new Date())).toThrow('eight years')
    expect(() => nextCronOccurrence('0 0 * * *', 'Not/A_Timezone', new Date())).toThrow('IANA')
    expect(validateCronExpression('*/5 * * * *', 'UTC').expression).toBe('*/5 * * * *')
  })
})

describe('durable scheduled workflows', () => {
  it('runs a customer-scoped task once under concurrent ticks and atomically hands its answer to private delivery', async () => {
    const a = await fixture('schedule-concurrent')
    const schedule = await createSchedule(input(a))
    await makeDue(schedule.id)
    await Promise.all([runScheduleTick(), runScheduleTick()])
    expect(mocks.run).toHaveBeenCalledOnce()
    const actual = mocks.prepare.mock.calls[0]![0]
    expect(actual).toMatchObject({ agent: expect.objectContaining({ id: a.agentId, orgId: a.orgId }), endUserId: 'alice', visibility: 'private', execution: 'scheduled' })
    expect(actual.requestKey).toMatch(/^schedule:/)
    const [run] = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule.id))
    expect(run).toMatchObject({ status: 'completed', responseText: 'Your open orders report', attempts: 1 })
    const [delivery] = await db.select().from(reminders).where(eq(reminders.id, run!.deliveryReminderId!))
    expect(delivery).toMatchObject({ orgId: a.orgId, agentId: a.agentId, endUserId: 'alice', message: 'Your open orders report', status: 'scheduled' })
    expect((await getSchedule(a, schedule.id))!.status).toBe('completed')
  })
  it('recovers a saved generated answer after an expired lease without another model call or duplicate handoff', async () => {
    const a = await fixture('schedule-recovery')
    const schedule = await createSchedule(input(a))
    const scheduledFor = await makeDue(schedule.id)
    await db.update(scheduledWorkflows).set({ attemptCount: 1, leaseToken: randomUUID(), leasedUntil: new Date(Date.now() - 1000) }).where(eq(scheduledWorkflows.id, schedule.id))
    await db.insert(scheduledRuns).values({ scheduleId: schedule.id, scheduledFor, attempts: 1, status: 'generated', responseText: 'Frozen first report' })
    await runScheduleTick()
    await runScheduleTick()
    expect(mocks.run).not.toHaveBeenCalled()
    const runs = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule.id))
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'completed', attempts: 2, responseText: 'Frozen first report' })
    const deliveries = await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.message).toBe('Frozen first report')
  })
  it('backs off failed runs, preserves occurrence identity, and permits explicit retry after exhaustion', async () => {
    const a = await fixture('schedule-failed')
    const schedule = await createSchedule(input(a))
    await makeDue(schedule.id)
    mocks.run.mockRejectedValueOnce(new Error('provider unavailable'))
    await runScheduleTick()
    const failed = (await getSchedule(a, schedule.id))!
    expect(failed).toMatchObject({ status: 'active', attemptCount: 1, leaseToken: null })
    expect(failed.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())
    const [firstRun] = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule.id))
    await db.update(scheduledWorkflows).set({ status: 'error', attemptCount: env.SCHEDULE_MAX_ATTEMPTS }).where(eq(scheduledWorkflows.id, schedule.id))
    expect(await retrySchedule({ ...a, endUserId: 'bob' }, schedule.id)).toBe(false)
    expect(await retrySchedule({ ...a, endUserId: 'alice' }, schedule.id)).toBe(true)
    await runScheduleTick()
    const runs = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule.id))
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ id: firstRun!.id, attempts: 2, status: 'completed' })
    expect(mocks.prepare.mock.calls[0]![0].requestKey).toBe(mocks.prepare.mock.calls[1]![0].requestKey)
  })
  it('skips missed cron occurrences instead of replaying an unbounded backlog', async () => {
    const a = await fixture('schedule-catchup')
    const schedule = await createSchedule(input(a, { runAt: undefined, cronExpression: '*/5 * * * *' }))
    const old = new Date(Date.now() - 30 * 86_400_000)
    await db.update(scheduledWorkflows).set({ nextRunAt: old, nextAttemptAt: old }).where(eq(scheduledWorkflows.id, schedule.id))
    await runScheduleTick()
    const current = (await getSchedule(a, schedule.id))!
    expect(current.status).toBe('active')
    expect(current.nextRunAt.getTime()).toBeGreaterThan(Date.now())
    expect(mocks.run).toHaveBeenCalledOnce()
    await cancelSchedule(a, schedule.id)
  })
  it('respects cancellation during generation and never creates delivery after cancellation', async () => {
    const a = await fixture('schedule-cancel-running')
    const schedule = await createSchedule(input(a))
    await makeDue(schedule.id)
    let entered!: () => void, release!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const paused = new Promise<void>(resolve => { release = resolve })
    mocks.run.mockImplementationOnce(async (prepared: any) => { entered(); await paused; return { messageId: prepared.messageId, answer: 'Too late', finishReason: 'stop', actions: [] } })
    const tick = runScheduleTick()
    await inside
    expect(await cancelSchedule({ ...a, endUserId: 'alice' }, schedule.id)).toBe(true)
    release()
    await tick
    expect((await getSchedule(a, schedule.id))!.status).toBe('cancelled')
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(0)
  })
  it('rejects invalid scope, missing delivery and excess schedules; creation is idempotent', async () => {
    const a = await fixture('schedule-creation')
    const b = await fixture('schedule-other-org')
    const schedule = await createSchedule(input(a, { idempotencyKey: 'same-operation' }))
    expect((await createSchedule(input(a, { idempotencyKey: 'same-operation' }))).id).toBe(schedule.id)
    await expect(createSchedule(input({ ...a, orgId: b.orgId }))).rejects.toThrow('Agent not found')
    await expect(createSchedule(input(a, { cronExpression: '* * * * *', runAt: undefined }))).rejects.toThrow('at least')
    await expect(createSchedule(input(a, { runAt: new Date(Date.now() - 1000) }))).rejects.toThrow('future')
    const cap = env.SCHEDULE_MAX_PER_USER
    env.SCHEDULE_MAX_PER_USER = 1
    try { await expect(createSchedule(input(a))).rejects.toThrow('limit') }
    finally { env.SCHEDULE_MAX_PER_USER = cap }
    await db.update(organizations).set({ webhookUrl: null, webhookSecret: null }).where(eq(organizations.id, a.orgId))
    await expect(createSchedule(input(a, { endUserId: 'new-customer', requireDelivery: true }))).rejects.toThrow('delivery')
    expect(await getSchedule(b, schedule.id)).toBeNull()
    expect(await cancelSchedule({ ...a, endUserId: 'bob' }, schedule.id)).toBe(false)
  })
})

describe('schedule API customer isolation', () => {
  it('pins signed customers for creation, listing, cancellation and run history', async () => {
    const a = await fixture('schedule-api')
    const token = (sub: string) => signEndUserToken({ sub, orgId: a.orgId, exp: Math.floor(Date.now() / 1000) + 3600 })
    const body = { title: 'Report', prompt: 'Summarize orders', timezone: 'UTC', runAt: new Date(Date.now() + 3600_000).toISOString() }
    const created = await request('POST', `/agents/${a.agentId}/schedules`, a.key, body, token('alice'))
    expect(created.status).toBe(201)
    const schedule = await created.json() as any
    expect(schedule.endUserId).toBe('alice')
    expect((await request('POST', `/agents/${a.agentId}/schedules`, a.key, { ...body, endUserId: 'bob' }, token('alice'))).status).toBe(403)
    const bobList = await request('GET', `/agents/${a.agentId}/schedules`, a.key, undefined, token('bob'))
    expect(await bobList.json()).toEqual([])
    expect((await request('GET', `/agents/${a.agentId}/schedules/${schedule.id}`, a.key, undefined, token('bob'))).status).toBe(404)
    expect((await request('GET', `/agents/${a.agentId}/schedules/${schedule.id}/runs`, a.key, undefined, token('bob'))).status).toBe(404)
    expect((await request('DELETE', `/agents/${a.agentId}/schedules/${schedule.id}`, a.key, undefined, token('bob'))).status).toBe(404)
    expect((await request('GET', `/agents/${a.agentId}/schedules?endUserId=bob`, a.key, undefined, token('alice'))).status).toBe(403)
    expect((await request('GET', `/agents/${a.agentId}/schedules`, a.key, undefined, 'invalid-token')).status).toBe(401)
    expect((await request('DELETE', `/agents/${a.agentId}/schedules/${schedule.id}`, a.key, undefined, token('alice'))).status).toBe(200)
  })
  it('enforces organization/agent/customer relationships in the database', async () => {
    const a = await fixture('schedule-db-scope')
    const b = await fixture('schedule-db-other')
    await db.insert(endUsers).values({ orgId: a.orgId, id: 'alice' })
    await expect(db.insert(scheduledWorkflows).values({ orgId: b.orgId, agentId: a.agentId, endUserId: 'alice', title: 'Wrong', prompt: 'Wrong', timezone: 'UTC', runAt: new Date(), nextRunAt: new Date(), nextAttemptAt: new Date() })).rejects.toThrow()
    expect(await listSchedules(a)).toEqual([])
  })
})
