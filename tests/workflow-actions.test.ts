import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'

const mocks = vi.hoisted(() => ({ complete: vi.fn(), fetch: vi.fn(), lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup }))
vi.mock('../src/lib/embeddings', () => ({ EMBEDDING_DIM: 8, embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]), embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0] }))
vi.mock('../src/lib/llm', async original => ({ ...await original<typeof import('../src/lib/llm')>(), complete: mocks.complete }))
const { db, sql } = await import('../src/db/client')
const { migrate } = await import('../src/db/migrate')
const { agents, organizations, reminders } = await import('../src/db/schema')
const { scheduledWorkflows, scheduledRuns } = await import('../src/db/schedules-schema')
const { apiToolRuns } = await import('../src/db/api-tools-schema')
const { createApiTool, resolveApiToolRun, closeApiToolDispatcher } = await import('../src/services/api-tools')
const { createSchedule, runScheduleTick, retrySchedule } = await import('../src/services/schedules')
const { prepareChatTurn, runPrepared } = await import('../src/services/chat')
const { hashApiKey } = await import('../src/lib/api-key')
const { env } = await import('../src/env')
const original = { hosts: env.API_TOOL_ALLOWED_HOSTS, timeout: env.API_TOOL_TIMEOUT_MS, routing: env.AGENT_ROUTING_ENABLED, attempts: env.SCHEDULE_MAX_ATTEMPTS }
const orgIds: string[] = []
const answer = (text: string) => ({ text, finishReason: 'stop' as const, inputTokens: 20, outputTokens: 5 })
const args = { order: 'order-123' }

async function fixture(name: string) {
  const [org] = await db.insert(organizations).values({ name, apiKeyHash: hashApiKey(`workflow-${randomUUID()}`), webhookUrl: 'https://example.com/reminders', webhookSecret: 'fixture' }).returning()
  orgIds.push(org!.id)
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name }).returning()
  await createApiTool(org!.id, agent!.id, { name: 'update_order', description: 'Update this customer order', method: 'POST', allowScheduled: true,
    url: 'https://api.example.com/customers/{customerId}/orders', parameters: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] } })
  return { orgId: org!.id, agentId: agent!.id, agent: agent! }
}
async function dueSchedule(a: { orgId: string; agentId: string }, prompt = 'Update order-123 and report the result') {
  const schedule = await createSchedule({ ...a, endUserId: 'alice', title: 'Order report', prompt, timezone: 'UTC', runAt: new Date(Date.now() + 3600_000) })
  const past = new Date(Date.now() - 1000)
  await db.update(scheduledWorkflows).set({ nextRunAt: past, nextAttemptAt: past }).where(eq(scheduledWorkflows.id, schedule.id))
  return schedule
}
async function retryDue(id: string) { await db.update(scheduledWorkflows).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(scheduledWorkflows.id, id)) }
async function state(id: string) {
  const [schedule] = await db.select().from(scheduledWorkflows).where(eq(scheduledWorkflows.id, id))
  const runs = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, id))
  return { schedule: schedule!, runs }
}

beforeAll(() => migrate())
beforeEach(() => {
  vi.clearAllMocks()
  env.API_TOOL_ALLOWED_HOSTS = ['api.example.com']; env.API_TOOL_TIMEOUT_MS = 100; env.AGENT_ROUTING_ENABLED = false; env.SCHEDULE_MAX_ATTEMPTS = 5
  mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  mocks.fetch.mockImplementation(async () => new Response('{"updated":true}', { headers: { 'content-type': 'application/json' } }))
  mocks.complete.mockImplementation(async (input: any) => {
    if (input.messages.at(-1)?.role === 'tool') return answer('The scheduled update completed successfully.')
    return { ...answer(''), finishReason: 'tool_use', toolCalls: [{ id: 'business-write', name: 'api_update_order', arguments: JSON.stringify(args) }] }
  })
  vi.stubGlobal('fetch', mocks.fetch)
})
afterEach(() => { vi.unstubAllGlobals() })
afterAll(async () => {
  env.API_TOOL_ALLOWED_HOSTS = original.hosts; env.API_TOOL_TIMEOUT_MS = original.timeout; env.AGENT_ROUTING_ENABLED = original.routing; env.SCHEDULE_MAX_ATTEMPTS = original.attempts
  await closeApiToolDispatcher()
  if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds))
  await sql.end({ timeout: 5 })
})

describe('scheduled business effects through the canonical agent and journals', () => {
  it('retries temporary GET responses through the schedule budget and preserves the recovered read across a journal interruption', async () => {
    const a = await fixture('workflow-read-recovery')
    await createApiTool(a.orgId, a.agentId, { name: 'lookup_order', description: 'Look up a customer order', method: 'GET', allowScheduled: true,
      url: 'https://api.example.com/customers/{customerId}/orders', parameters: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] } })
    const schedule = await dueSchedule(a, 'Check the status of order-123')
    for (const status of [503, 429, 408, 502, 500]) {
      mocks.fetch.mockResolvedValueOnce(Response.json({ busy: true }, { status }))
    }
    mocks.fetch.mockResolvedValueOnce(Response.json({ status: 'shipped' }))
    let interrupted = false
    mocks.complete.mockImplementation(async (input: any) => {
      const last = input.messages.at(-1)
      if (last.role !== 'tool') return { ...answer(''), finishReason: 'tool_use', toolCalls: [
        { id: 'business-read', name: 'api_lookup_order', arguments: JSON.stringify(args) },
      ] }
      if (!JSON.parse(last.content).ok) return answer('Lookup failed.')
      if (!interrupted) { interrupted = true; throw new Error('Model interrupted after the read') }
      return answer('Order shipped.')
    })
    for (let i = 0; i < env.SCHEDULE_MAX_ATTEMPTS; i++) {
      await retryDue(schedule.id)
      await runScheduleTick()
    }
    expect((await state(schedule.id)).schedule.status).toBe('error')
    expect(mocks.fetch).toHaveBeenCalledTimes(5)
    expect(await retrySchedule(a, schedule.id)).toBe(true)
    await runScheduleTick()
    expect(interrupted).toBe(true)
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(0)
    // Simulate a lost outer journal update. The saved inner success is final.
    await sql`UPDATE agent_tool_runs SET result = NULL WHERE agent_id = ${a.agentId}`
    await retryDue(schedule.id)
    await runScheduleTick()
    const current = await state(schedule.id)
    expect(current.schedule.status).toBe('completed')
    expect(current.runs).toMatchObject([{ attempts: 7, responseText: 'Order shipped.' }])
    expect(mocks.fetch).toHaveBeenCalledTimes(6)
    expect(new Set(mocks.fetch.mock.calls.map(([, options]) => options.headers['Idempotency-Key'])).size).toBe(1)
    expect(await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId)))
      .toMatchObject([{ status: 'completed', attempts: 6, scheduledRead: true }])
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(1)
  })

  it('never repeats a scheduled write on a returned HTTP 503', async () => {
    const a = await fixture('workflow-write-http-response')
    const schedule = await dueSchedule(a)
    mocks.fetch.mockResolvedValueOnce(Response.json({ busy: true }, { status: 503 }))
    await runScheduleTick()
    await retryDue(schedule.id)
    await runScheduleTick()
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect((await state(schedule.id)).runs).toMatchObject([{ attempts: 2, status: 'error', deliveryReminderId: null }])
    expect(await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId)))
      .toMatchObject([{ status: 'completed', attempts: 1, scheduledRead: false }])
    await db.update(scheduledWorkflows).set({ status: 'cancelled' }).where(eq(scheduledWorkflows.id, schedule.id))
  })

  it('keeps an uncertain API action retryable, refreshes its journal, and delivers only after recovery', async () => {
    const a = await fixture('workflow-api-recovery')
    const schedule = await dueSchedule(a)
    mocks.fetch.mockRejectedValueOnce(new Error('HTTP response was lost after possible acceptance'))
    await runScheduleTick()
    let current = await state(schedule.id)
    expect(current.schedule).toMatchObject({ status: 'active', attemptCount: 1 })
    expect(current.runs).toHaveLength(1)
    expect(current.runs[0]).toMatchObject({ status: 'error', responseText: null, deliveryReminderId: null })
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(0)
    const [failedJournal] = await sql`SELECT result FROM agent_tool_runs WHERE agent_id = ${a.agentId}`
    expect(failedJournal!.result.action.status).toBe('error')
    await retryDue(schedule.id)
    await runScheduleTick()
    current = await state(schedule.id)
    expect(current.schedule.status).toBe('completed')
    expect(current.runs).toHaveLength(1)
    expect(current.runs[0]).toMatchObject({ status: 'completed', attempts: 2, responseText: 'The scheduled update completed successfully.' })
    const effects = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(effects).toHaveLength(1)
    expect(effects[0]).toMatchObject({ status: 'completed', attempts: 2 })
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.fetch.mock.calls[0]![1].headers['Idempotency-Key']).toBe(mocks.fetch.mock.calls[1]![1].headers['Idempotency-Key'])
    const [journal] = await sql`SELECT result FROM agent_tool_runs WHERE agent_id = ${a.agentId}`
    expect(journal!.result.action.status).toBe('ok')
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(1)
  })
  it('reuses an operator-verified inner outcome after exhaustion without sending the request again', async () => {
    const a = await fixture('workflow-operator-recovery')
    env.SCHEDULE_MAX_ATTEMPTS = 3
    const schedule = await dueSchedule(a)
    mocks.fetch.mockRejectedValue(new Error('Transport outcome is uncertain'))
    for (let attempt = 0; attempt < 3; attempt++) { await retryDue(schedule.id); await runScheduleTick() }
    let current = await state(schedule.id)
    expect(current.schedule).toMatchObject({ status: 'error', attemptCount: 3 })
    expect(current.runs[0]).toMatchObject({ status: 'error', responseText: null })
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    const [effect] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(effect).toMatchObject({ status: 'processing', attempts: 3 })
    expect(await resolveApiToolRun({ orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }, effect!.id,
      { resolution: 'succeeded', summary: 'Verified the original idempotent update in the external system', confirmedExternalOutcome: true })).toMatchObject({ status: 'completed' })
    expect(await retrySchedule({ orgId: a.orgId, agentId: a.agentId, endUserId: 'alice' }, schedule.id)).toBe(true)
    await runScheduleTick()
    current = await state(schedule.id)
    expect(current.schedule.status).toBe('completed')
    expect(current.runs).toHaveLength(1)
    expect(current.runs[0]).toMatchObject({ status: 'completed', attempts: 4 })
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    const effects = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(effects).toHaveLength(1)
    expect(effects[0]).toMatchObject({ id: effect!.id, attempts: 3, resolvedBy: 'operator' })
    const [journal] = await sql`SELECT result FROM agent_tool_runs WHERE agent_id = ${a.agentId}`
    expect(journal!.result.action.status).toBe('ok')
    expect(JSON.parse(journal!.result.content)).toMatchObject({ operatorVerified: true, ok: true })
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(1)
  })
  it('preserves the original user turn and pending confirmation when a first chat request is retried', async () => {
    const a = await fixture('interactive-first-message-retry')
    const input = { agent: a.agent, endUserId: 'alice', message: 'Update order-123', timezone: 'Asia/Kolkata', requestKey: 'http:order-update' }
    const original = await runPrepared(await prepareChatTurn(input))
    const [pending] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(pending).toMatchObject({ status: 'confirmation', conversationId: original.conversationId })

    // The first response was lost. Another client changed the profile before
    // this one retried the original request without a conversation ID.
    await sql`UPDATE end_users SET timezone = 'Asia/Dubai' WHERE org_id = ${a.orgId} AND id = 'alice'`
    const retry = await runPrepared(await prepareChatTurn(input))
    expect(retry.conversationId).toBe(original.conversationId)
    expect(retry.actions).toEqual(original.actions)
    expect(mocks.fetch).not.toHaveBeenCalled()
    const sources = await sql`SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.agent_id = ${a.agentId} AND m.role = 'user'`
    expect(sources).toMatchObject([{ id: pending!.confirmationTurnId }])
    const [profile] = await sql`SELECT timezone FROM end_users WHERE org_id = ${a.orgId} AND id = 'alice'`
    expect(profile!.timezone).toBe('Asia/Dubai')

    const confirmed = await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice',
      message: 'Confirm', conversationId: retry.conversationId }))
    expect(confirmed.actions).toMatchObject([{ name: 'api_update_order', status: 'ok' }])
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
  it('does not create a fresh pending write or key when a customer repeats an uncertain action', async () => {
    const a = await fixture('workflow-no-new-uncertain-key')
    const first = await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Update order-123' }))
    expect(first.actions[0]!.status).toBe('error')
    expect(mocks.fetch).not.toHaveBeenCalled()
    mocks.fetch.mockRejectedValueOnce(new Error('Transport outcome is uncertain'))
    await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', conversationId: first.conversationId, message: 'Confirm' }))
    expect(mocks.fetch).toHaveBeenCalledOnce()
    const repeat = await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', conversationId: first.conversationId, message: 'Repeat the update' }))
    expect(repeat.actions[0]!.status).toBe('error')
    expect(await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))).toHaveLength(1)
    await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', conversationId: first.conversationId, message: 'Confirm' }))
    const effects = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(effects).toHaveLength(1)
    expect(effects[0]).toMatchObject({ status: 'completed', attempts: 2 })
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.fetch.mock.calls[0]![1].headers['Idempotency-Key']).toBe(mocks.fetch.mock.calls[1]![1].headers['Idempotency-Key'])
  })
  it('blocks another scheduled occurrence from creating an identical write while the first remains uncertain', async () => {
    const a = await fixture('workflow-block-uncertain-sibling')
    const first = await dueSchedule(a)
    mocks.fetch.mockRejectedValueOnce(new Error('Transport outcome is uncertain'))
    await runScheduleTick()
    expect((await state(first.id)).runs[0]!.status).toBe('error')
    const second = await dueSchedule(a)
    await runScheduleTick()
    expect((await state(second.id)).runs[0]).toMatchObject({ status: 'error', responseText: null })
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))).toHaveLength(1)
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(0)
  })
  it('shares one inner effect across repeated model tool positions in the same scheduled occurrence', async () => {
    const a = await fixture('workflow-repeated-tool-positions')
    const schedule = await dueSchedule(a)
    mocks.complete.mockImplementation(async (input: any) => {
      if (input.messages.at(-1)?.role === 'tool') return answer('The scheduled update completed successfully.')
      return { ...answer(''), finishReason: 'tool_use', toolCalls: [
        { id: 'first-write', name: 'api_update_order', arguments: JSON.stringify(args) },
        { id: 'repeated-write', name: 'api_update_order', arguments: JSON.stringify(args) },
      ] }
    })
    mocks.fetch.mockRejectedValueOnce(new Error('First response lost')).mockRejectedValueOnce(new Error('Second response lost'))
    await runScheduleTick()
    expect((await state(schedule.id)).runs[0]).toMatchObject({ status: 'error', responseText: null })
    await retryDue(schedule.id)
    await runScheduleTick()
    expect((await state(schedule.id)).schedule.status).toBe('completed')
    const effects = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(effects).toHaveLength(1)
    expect(effects[0]).toMatchObject({ status: 'completed', attempts: 3 })
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    expect(new Set(mocks.fetch.mock.calls.map(([, options]) => options.headers['Idempotency-Key'])).size).toBe(1)
    const journal = await sql`SELECT result FROM agent_tool_runs WHERE agent_id = ${a.agentId} ORDER BY position`
    expect(journal).toHaveLength(2)
    expect(journal.every(row => row.result.action.status === 'ok')).toBe(true)
    expect(await db.select().from(reminders).where(eq(reminders.agentId, a.agentId))).toHaveLength(1)
  })
})
