import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

const mock = vi.hoisted(() => ({
  getJob: vi.fn(), add: vi.fn(), processEvent: vi.fn(),
  results: [] as any[][], where: [] as any[], order: [] as any[], limits: [] as number[],
  workers: [] as Array<{ name: string; run: (job: any) => Promise<void>; createJob: (data: any, id: string) => any }>,
}))
vi.mock('bullmq', () => ({
  Queue: class {
    getJob(id: string) { return mock.getJob(id) }
    add(...args: unknown[]) { return mock.add(...args) }
    close() { return Promise.resolve() }
  },
  Worker: class {
    constructor(name: string, run: (job: any) => Promise<void>) { mock.workers.push({ name, run, createJob: (data, id) => this.createJob(data, id) }) }
    createJob(data: any, id: string) { return { id, data: JSON.parse(data.data), opts: JSON.parse(data.opts) } }
    on() {}
    close() { return Promise.resolve() }
  },
}))
vi.mock('../src/env', () => ({ env: { REDIS_URL: 'redis://localhost:6379', DATABASE_URL: 'postgres://unused/db', TELEGRAM_POLLING_ENABLED: true } }))
vi.mock('../src/lib/redis', () => ({ redisEnabled: true }))
vi.mock('../src/services/ingest', () => ({ performIngest: vi.fn(), markIngestFailed: vi.fn(), ingestText: vi.fn() }))
vi.mock('../src/services/learn', () => ({ processLearn: vi.fn() }))
vi.mock('../src/services/channels', () => ({
  processChannelEvent: mock.processEvent, recordTelegramUpdate: vi.fn(),
  listChannels: vi.fn(), connectTelegramChannel: vi.fn(), disconnectChannel: vi.fn(),
  ChannelError: class extends Error {},
}))
vi.mock('../src/lib/crypto', () => ({ decryptSecret: vi.fn() }))
vi.mock('../src/lib/telegram', () => ({ deleteTelegramWebhook: vi.fn(), getTelegramUpdates: vi.fn(), TelegramApiError: class extends Error {} }))
vi.mock('postgres', () => ({ default: vi.fn() }))
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }), or: (...args: unknown[]) => ({ or: args }),
  eq: (...args: unknown[]) => ({ eq: args }), ne: (...args: unknown[]) => ({ ne: args }),
  gt: (...args: unknown[]) => ({ gt: args }), asc: (value: unknown) => ({ asc: value }), desc: (value: unknown) => ({ desc: value }),
}))
vi.mock('../src/db/schema', () => ({
  agentChannels: { id: 'channel.id', orgId: 'channel.org', agentId: 'channel.agent', provider: 'channel.provider', status: 'channel.status' },
  channelEvents: { id: 'event.id', channelId: 'event.channel', status: 'event.status', createdAt: 'event.created', lastError: 'event.error', processedAt: 'event.processed' },
}))
vi.mock('../src/db/client', () => ({
  sql: {}, db: { select: () => {
    const query: any = {
      from: () => query, innerJoin: () => query,
      where: (value: unknown) => { mock.where.push(value); return query },
      orderBy: (...value: unknown[]) => { mock.order.push(value); return query },
      limit: (value: number) => { mock.limits.push(value); return query }, offset: () => query,
      then: (resolve: (value: any[]) => unknown) => Promise.resolve(mock.results.shift() ?? []).then(resolve),
    }
    return query
  } },
}))
vi.mock('../src/db/guards', () => ({ getAgentInOrg: async (id: string, orgId: string) => id === 'agent' && orgId === 'owner' ? { id, orgId } : null }))
vi.mock('../src/middleware/auth', () => ({ orgAuth: async (c: any, next: () => Promise<void>) => { c.set('orgId', c.req.header('x-test-org') ?? 'owner'); await next() } }))

const { enqueueChannelEvent, retryChannelEvent, channelEventQueueState, startWorkers } = await import('../src/lib/queue')
const { recoverUnfinishedEvents, startTelegramPolling, stopTelegramPolling } = await import('../src/services/telegram-polling')
const { channelsRoute } = await import('../src/routes/channels')
const app = new Hono().route('/', channelsRoute)
const eventId = '00000000-0000-4000-8000-000000000001'
const failedJob = (attempts = 3) => ({ attemptsMade: attempts, attemptsStarted: attempts, finishedOn: Date.now() - 600_000,
  getState: vi.fn().mockResolvedValue('failed'), retry: vi.fn().mockResolvedValue(undefined) })

beforeEach(() => {
  vi.clearAllMocks()
  mock.results = []; mock.where = []; mock.order = []; mock.limits = []; mock.workers = []
  mock.getJob.mockResolvedValue(undefined); mock.add.mockResolvedValue({}); mock.processEvent.mockResolvedValue(undefined)
})
afterEach(async () => { await stopTelegramPolling(); vi.useRealTimers() })

describe('bounded channel queue recovery', () => {
  it('retries retained failed jobs without resetting their automatic attempt budget', async () => {
    const job = failedJob()
    mock.getJob.mockResolvedValue(job)
    await enqueueChannelEvent({ eventId })
    expect(job.retry).toHaveBeenCalledWith('failed', { resetAttemptsMade: false, resetAttemptsStarted: false })
    expect(mock.add).not.toHaveBeenCalled()
  })
  it('respects retry backoff and the six-attempt ceiling', async () => {
    const recent = failedJob(); recent.finishedOn = Date.now()
    mock.getJob.mockResolvedValue(recent)
    await enqueueChannelEvent({ eventId })
    expect(recent.retry).not.toHaveBeenCalled()
    const exhausted = failedJob(6)
    mock.getJob.mockResolvedValue(exhausted)
    await enqueueChannelEvent({ eventId })
    expect(exhausted.retry).not.toHaveBeenCalled()
    expect(await channelEventQueueState(eventId)).toMatchObject({ attempts: 6, automaticRetryExhausted: true })
  })
  it('leaves active/delayed jobs alone and tolerates another replica winning retry', async () => {
    const active = failedJob(); active.getState.mockResolvedValue('active')
    mock.getJob.mockResolvedValue(active)
    await enqueueChannelEvent({ eventId })
    expect(active.retry).not.toHaveBeenCalled()
    const raced = failedJob(); raced.getState.mockResolvedValueOnce('failed').mockResolvedValueOnce('waiting')
    raced.retry.mockRejectedValueOnce(new Error('already moved'))
    mock.getJob.mockResolvedValue(raced)
    await expect(enqueueChannelEvent({ eventId })).resolves.toBeUndefined()
  })
  it('retains new and legacy failed jobs so count eviction cannot restart their budgets', async () => {
    await enqueueChannelEvent({ eventId })
    expect(mock.add).toHaveBeenCalledWith('channel', { eventId }, expect.objectContaining({ jobId: `channel-${eventId}`, removeOnFail: false }))
    startWorkers()
    const worker = mock.workers.find(worker => worker.name === 'channel')!
    const job = worker.createJob({ data: JSON.stringify({ eventId }), opts: JSON.stringify({ removeOnFail: 500 }) }, 'legacy-job')
    // Retention must be fixed before processor entry: BullMQ may reject a
    // repeatedly stalled job without ever invoking this function.
    expect(job.opts.removeOnFail).toBe(false)
    expect(mock.processEvent).not.toHaveBeenCalled()
    await worker.run(job)
    expect(mock.processEvent).toHaveBeenCalledWith(eventId)
  })
  it('pages through more than 1000 unfinished events in deterministic chronological order', async () => {
    const started = new Date('2026-01-01T00:00:00Z')
    for (let page = 0; page < 11; page++) {
      mock.results.push(Array.from({ length: 100 }, (_, index) => ({ id: `event-${page * 100 + index}`, createdAt: started })))
      expect(await recoverUnfinishedEvents()).toBe(100)
    }
    mock.results.push([])
    expect(await recoverUnfinishedEvents()).toBe(0)
    expect(mock.add).toHaveBeenCalledTimes(1100)
    expect(mock.add.mock.calls.at(-1)![1]).toEqual({ eventId: 'event-1099' })
    expect(mock.limits.every(limit => limit === 100)).toBe(true)
    expect(JSON.stringify(mock.where[1])).toContain('event-99')
    expect(mock.order[0]).toEqual([{ asc: 'event.created' }, { asc: 'event.id' }])
  })
  it('runs recovery again during periodic reconciliation', async () => {
    vi.useFakeTimers()
    await startTelegramPolling()
    mock.results.push([{ id: 'after-startup', createdAt: new Date() }], [])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mock.add).toHaveBeenCalledWith('channel', { eventId: 'after-startup' }, expect.any(Object))
  })
})

describe('operator channel event recovery', () => {
  it('rejects end-user and cross-organization requests before queue access', async () => {
    const cases: Record<string, string>[] = [{ 'x-end-user-token': 'signed-user' }, { 'x-test-org': 'other' }]
    for (const headers of cases) {
      const response = await app.request(`/agents/agent/channel-events/${eventId}/retry`, { method: 'POST', headers })
      expect([403, 404]).toContain(response.status)
    }
    expect(mock.getJob).not.toHaveBeenCalled()
  })
  it('retries only the event belonging to the authenticated organization and agent', async () => {
    mock.results.push([{ status: 'error', channelStatus: 'active' }])
    const job = failedJob(6); mock.getJob.mockResolvedValue(job)
    const response = await app.request(`/agents/agent/channel-events/${eventId}/retry`, { method: 'POST' })
    expect(response.status).toBe(202)
    expect(job.retry).toHaveBeenCalledWith('failed', { resetAttemptsMade: true, resetAttemptsStarted: true })
    expect(JSON.stringify(mock.where[0])).toContain('channel.org')
    expect(JSON.stringify(mock.where[0])).toContain('owner')
    expect(JSON.stringify(mock.where[0])).toContain('channel.agent')
  })
  it('does not retry missing, completed, inactive, or already active events', async () => {
    mock.results.push([])
    expect((await app.request(`/agents/agent/channel-events/${eventId}/retry`, { method: 'POST' })).status).toBe(404)
    for (const row of [{ status: 'processed', channelStatus: 'active' }, { status: 'error', channelStatus: 'error' }]) {
      mock.results.push([row])
      expect((await app.request(`/agents/agent/channel-events/${eventId}/retry`, { method: 'POST' })).status).toBe(409)
    }
    const job = failedJob(); job.getState.mockResolvedValue('active'); mock.getJob.mockResolvedValue(job)
    mock.results.push([{ status: 'processing', channelStatus: 'active' }])
    expect((await app.request(`/agents/agent/channel-events/${eventId}/retry`, { method: 'POST' })).status).toBe(409)
    expect(job.retry).not.toHaveBeenCalled()
  })
  it('lists operator metadata including exhaustion without event payloads or answers', async () => {
    mock.results.push([{ id: eventId, channelId: 'connection', status: 'error', lastError: 'Delivery failed' }])
    mock.getJob.mockResolvedValue(failedJob(6))
    const response = await app.request('/agents/agent/channel-events')
    expect(response.status).toBe(200)
    const body = await response.json() as any[]
    expect(body[0]).toMatchObject({ id: eventId, attempts: 6, automaticRetryExhausted: true })
    expect(body[0]).not.toHaveProperty('payload')
    expect(body[0]).not.toHaveProperty('responseText')
  })
})
