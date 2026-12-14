import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppEnv } from '../src/types'

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), fetch: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup }))
const { db, sql } = await import('../src/db/client')
const { migrate } = await import('../src/db/migrate')
const { agents, organizations, endUsers, conversations } = await import('../src/db/schema')
const { apiTools, apiToolRuns, integrationSecrets } = await import('../src/db/api-tools-schema')
const { createApiTool, deleteApiTool, listApiTools, apiToolDefinitions, executeApiTool, listPendingApiActions, listApiToolRuns, resolveApiToolRun, upsertIntegrationSecret, listIntegrationSecrets, setApiToolEnabled, closeApiToolDispatcher } = await import('../src/services/api-tools')
const { apiToolsRoute } = await import('../src/routes/api-tools')
const { hashApiKey } = await import('../src/lib/api-key')
const { decryptSecret } = await import('../src/lib/crypto')
const { signEndUserToken } = await import('../src/lib/end-user-token')
const { env } = await import('../src/env')
const app = new Hono<AppEnv>().route('/', apiToolsRoute)
const orgIds: string[] = []
const initialEnv = { hosts: env.API_TOOL_ALLOWED_HOSTS, timeout: env.API_TOOL_TIMEOUT_MS, max: env.API_TOOL_MAX_RESPONSE_BYTES }

async function fixture(name: string) {
  const key = `api-tool-fixture-${randomUUID()}`
  const [org] = await db.insert(organizations).values({ name, apiKeyHash: hashApiKey(key) }).returning()
  orgIds.push(org!.id)
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name }).returning()
  await db.insert(endUsers).values({ orgId: org!.id, id: 'alice' })
  const [conversation] = await db.insert(conversations).values({ agentId: agent!.id, endUserId: 'alice', visibility: 'private' }).returning()
  return { orgId: org!.id, agentId: agent!.id, key, conversationId: conversation!.id }
}
const params = { type: 'object', properties: { order: { type: 'string', maxLength: 50 } }, required: ['order'], additionalProperties: false }
const toolInput = (overrides: Record<string, unknown> = {}) => ({ name: 'orders', description: 'Fetch the current customer order', method: 'GET' as const,
  url: 'https://api.example.com/customers/{customerId}/orders?org={organizationId}&agent={agentId}', parameters: params, ...overrides })
const context = (a: { orgId: string; agentId: string; conversationId?: string }, overrides: Record<string, unknown> = {}) => ({ ...a, endUserId: 'alice', timezone: 'UTC', sourceTurnId: randomUUID(), requestKey: randomUUID(), userMessage: 'Show my order', visibility: 'private' as const, execution: 'interactive' as const, ...overrides })
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const content = (result: { content: string }) => JSON.parse(result.content)
async function request(method: string, path: string, key: string, body?: unknown, token?: string) {
  return app.request(path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(token ? { 'x-end-user-token': token } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
}

beforeAll(() => migrate())
beforeEach(() => {
  vi.clearAllMocks()
  env.API_TOOL_ALLOWED_HOSTS = ['api.example.com']
  env.API_TOOL_TIMEOUT_MS = 100
  env.API_TOOL_MAX_RESPONSE_BYTES = 1024
  mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  mocks.fetch.mockImplementation(async () => json({ status: 'shipped' }))
  vi.stubGlobal('fetch', mocks.fetch)
})
afterEach(() => { vi.unstubAllGlobals() })
afterAll(async () => {
  env.API_TOOL_ALLOWED_HOSTS = initialEnv.hosts; env.API_TOOL_TIMEOUT_MS = initialEnv.timeout; env.API_TOOL_MAX_RESPONSE_BYTES = initialEnv.max
  await closeApiToolDispatcher()
  if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds))
  await sql.end({ timeout: 5 })
})

describe('integration secrets and operator configuration', () => {
  it('encrypts and rotates named secrets without exposing plaintext or ciphertext through management APIs', async () => {
    const a = await fixture('api-tool-secrets')
    const secret = await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'private-store-token' })
    expect(secret).not.toHaveProperty('value')
    const [stored] = await db.select().from(integrationSecrets).where(eq(integrationSecrets.id, secret.id))
    expect(stored!.value).toMatch(/^enc:v1:/)
    expect(decryptSecret(stored!.value, true)).toBe('private-store-token')
    expect((await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'rotated-store-token' })).id).toBe(secret.id)
    expect(JSON.stringify(await listIntegrationSecrets(a.orgId))).not.toMatch(/store-token|enc:v1/)
    const response = await request('GET', '/integration-secrets', a.key)
    expect(response.status).toBe(200)
    expect(JSON.stringify(await response.json())).not.toMatch(/store-token|enc:v1/)
  })
  it('rejects unapproved destinations, unsupported schemas, identity arguments and other organizations secrets', async () => {
    const a = await fixture('api-tool-config'), b = await fixture('api-tool-config-other')
    const secret = await upsertIntegrationSecret(b.orgId, { name: 'other_key', value: 'other-private-token' })
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ secretId: secret.id }))).rejects.toThrow('organization')
    for (const url of ['http://api.example.com/orders', 'https://127.0.0.1/orders', 'https://evil.example/orders', 'https://{customerId}.api.example.com/orders', 'https://api.example.com/orders?api_key=unsafe', 'https://api.example.com:8443/orders']) {
      await expect(createApiTool(a.orgId, a.agentId, toolInput({ url }))).rejects.toThrow()
    }
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ parameters: { type: 'object', properties: { customerId: { type: 'string' } } } }))).rejects.toThrow('server')
    for (const identity of ['customer_id', 'end_user_id', 'org_id', 'agent_id', 'USER_ID', 'customer', 'user', 'tenant_id']) {
      await expect(createApiTool(a.orgId, a.agentId, toolInput({ parameters: { type: 'object', properties: { [identity]: { type: 'string' } } } }))).rejects.toThrow('server')
    }
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ parameters: { type: 'object', properties: {}, $ref: 'https://evil.example/schema' } }))).rejects.toThrow('schema')
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ authHeader: 'Host' }))).rejects.toThrow('header')
    env.API_TOOL_ALLOWED_HOSTS = []
    await expect(createApiTool(a.orgId, a.agentId, toolInput())).rejects.toThrow('API_TOOL_ALLOWED_HOSTS')
  })
  it('allows only organization operators to configure, enable and delete agent tools', async () => {
    const a = await fixture('api-tool-operator'), b = await fixture('api-tool-operator-other')
    const token = signEndUserToken({ orgId: a.orgId, sub: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 })
    expect((await request('POST', '/integration-secrets', a.key, { name: 'key', value: 'fixture' }, token)).status).toBe(403)
    expect((await request('POST', `/agents/${a.agentId}/api-tools`, b.key, toolInput())).status).toBe(404)
    const created = await request('POST', `/agents/${a.agentId}/api-tools`, a.key, toolInput())
    expect(created.status).toBe(201)
    const tool = await created.json() as any
    expect((await request('PATCH', `/agents/${a.agentId}/api-tools/${tool.id}`, a.key, { enabled: false })).status).toBe(200)
    expect(await apiToolDefinitions(context(a))).toEqual([])
    expect((await request('PATCH', `/agents/${a.agentId}/api-tools/${tool.id}`, a.key, { url: 'https://evil.example' })).status).toBe(400)
    expect((await request('DELETE', `/agents/${a.agentId}/api-tools/${tool.id}`, b.key)).status).toBe(404)
    expect((await request('DELETE', `/agents/${a.agentId}/api-tools/${tool.id}`, a.key)).status).toBe(200)
    expect(await listApiTools(a.orgId, a.agentId)).toEqual([])
  })
  it('requires positive customer URL binding unless an operator explicitly configures public data', async () => {
    const a = await fixture('api-tool-positive-scope')
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ url: 'https://api.example.com/orders' }))).rejects.toThrow('customerId')
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ url: 'https://api.example.com/orders?{customerId}=unsafe' }))).rejects.toThrow('query values')
    const tool = await createApiTool(a.orgId, a.agentId, toolInput({ dataScope: 'public', url: 'https://api.example.com/catalog' }))
    expect(tool.dataScope).toBe('public')
    expect(content(await executeApiTool(context(a), 'api_orders', { order: 'a' })).ok).toBe(true)
    expect(await apiToolDefinitions(context(a, { visibility: 'group' }))).toEqual([])
  })
  it('retires tools without erasing completed effects, reopening old approvals, or reusing their names', async () => {
    const a = await fixture('api-tool-retirement')
    const first = await createApiTool(a.orgId, a.agentId, toolInput({ name: 'first_action', method: 'POST' }))
    const second = await createApiTool(a.orgId, a.agentId, toolInput({ name: 'second_action', method: 'POST' }))
    await executeApiTool(context(a), 'api_first_action', { order: 'older' })
    await executeApiTool(context(a), 'api_second_action', { order: 'newer' })
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_second_action', { order: 'newer' })).ok).toBe(true)
    expect(await deleteApiTool(a.orgId, a.agentId, second.id)).toBe(true)
    const retired = (await db.select().from(apiTools).where(eq(apiTools.id, second.id)))[0]!
    expect(retired).toMatchObject({ enabled: false, deletedAt: expect.any(Date) })
    expect(await db.select().from(apiToolRuns).where(eq(apiToolRuns.toolId, second.id))).toHaveLength(1)
    expect(await setApiToolEnabled(a.orgId, a.agentId, second.id, true)).toBeNull()
    await expect(createApiTool(a.orgId, a.agentId, toolInput({ name: 'second_action', method: 'POST' }))).rejects.toThrow('already exists')
    expect(content(await executeApiTool(context(a, { userMessage: 'Approve' }), 'api_first_action', { order: 'older' })).ok).toBe(false)
    expect(await listPendingApiActions(context(a))).toEqual([])
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect((await listApiTools(a.orgId, a.agentId)).map(tool => tool.id)).toEqual([first.id])
  })
})

describe('scoped business API calls', () => {
  it('injects canonical customer identity and credentials, pins DNS, rejects redirects and replays a saved read', async () => {
    const a = await fixture('api-tool-read')
    const secret = await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'business-secret' })
    await createApiTool(a.orgId, a.agentId, toolInput({ secretId: secret.id }))
    const ctx = context(a, { endUserId: 'alice/../../bob?admin=1' })
    mocks.fetch.mockResolvedValueOnce(json({ status: 'shipped', token: 'hidden', echo: 'business-secret', nested: { password: 'sensitive' } }))
    const result = await executeApiTool(ctx, 'api_orders', { order: 'order-123' })
    expect(content(result)).toMatchObject({ ok: true, data: { status: 'shipped', token: '[redacted]', echo: '[redacted]', nested: { password: '[redacted]' } } })
    const [url, options] = mocks.fetch.mock.calls[0]!
    expect(String(url)).toContain('/customers/alice%2F..%2F..%2Fbob%3Fadmin%3D1/orders')
    expect((url as URL).searchParams.get('order')).toBe('order-123')
    expect(options).toMatchObject({ method: 'GET', redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer business-secret' }) })
    expect(options.dispatcher).toBeDefined()
    expect(await executeApiTool(ctx, 'api_orders', { order: 'order-123' })).toEqual(result)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    const [stored] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(JSON.stringify(stored!.result)).not.toContain('business-secret')
    expect(await executeApiTool(ctx, 'api_orders', { order: 'changed-arguments' })).toMatchObject({ action: { status: 'error' } })
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
  it('enforces argument schema and current agent/org/group authority before any request', async () => {
    const a = await fixture('api-tool-scope'), b = await fixture('api-tool-scope-other')
    await createApiTool(a.orgId, a.agentId, toolInput())
    for (const args of [{}, { order: 42 }, { order: 'a', customerId: 'bob' }, { order: 'a'.repeat(51) }]) expect(content(await executeApiTool(context(a), 'api_orders', args)).ok).toBe(false)
    expect(content(await executeApiTool(context(b), 'api_orders', { order: 'a' })).ok).toBe(false)
    expect(await apiToolDefinitions(context(a, { visibility: 'group' }))).toEqual([])
    expect(content(await executeApiTool(context(a, { visibility: 'group' }), 'api_orders', { order: 'a' })).ok).toBe(false)
    expect(content(await executeApiTool(context(a, { endUserId: '..' }), 'api_orders', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
  it('requires explicit operator opt-in for scheduled API execution', async () => {
    const a = await fixture('api-tool-scheduled')
    await createApiTool(a.orgId, a.agentId, toolInput())
    expect(await apiToolDefinitions(context(a, { execution: 'scheduled' }))).toEqual([])
    expect(content(await executeApiTool(context(a, { execution: 'scheduled' }), 'api_orders', { order: 'a' })).ok).toBe(false)
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'daily_sync', method: 'POST', allowScheduled: true }))
    const ctx = context(a, { execution: 'scheduled', userMessage: 'Run the saved sync task' })
    expect((await apiToolDefinitions(ctx)).map(tool => tool.name)).toEqual(['api_daily_sync'])
    expect(content(await executeApiTool(ctx, 'api_daily_sync', { order: 'a' })).ok).toBe(true)
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
  it('rechecks DNS/private addresses and does not let query arguments replace configured scope', async () => {
    const a = await fixture('api-tool-url-policy')
    await createApiTool(a.orgId, a.agentId, toolInput())
    mocks.lookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }])
    expect(content(await executeApiTool(context(a), 'api_orders', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch).not.toHaveBeenCalled()
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'fixed_scope', url: 'https://api.example.com/customers/{customerId}/orders?region=fixed', parameters: { type: 'object', properties: { region: { type: 'string' }, REGION: { type: 'string' } } } }))
    expect(content(await executeApiTool(context(a), 'api_fixed_scope', { region: 'forged-other-region' })).ok).toBe(false)
    expect(content(await executeApiTool(context(a), 'api_fixed_scope', { REGION: 'forged-other-region' })).ok).toBe(false)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})

describe('write confirmation and effect replay', () => {
  it('binds approval and pending-action visibility to the original private conversation', async () => {
    const a = await fixture('api-tool-conversation')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST' }))
    const [other] = await db.insert(conversations).values({ agentId: a.agentId, endUserId: 'alice', visibility: 'private' }).returning()
    expect(content(await executeApiTool(context(a, { conversationId: undefined }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    expect(await listPendingApiActions(context(a, { conversationId: other!.id }))).toEqual([])
    expect(content(await executeApiTool(context(a, { conversationId: other!.id, userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(true)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    // A newer intent in another conversation must not authorize fallback to an
    // older intent here when the user sends an ambiguous confirmation.
    await executeApiTool(context(a), 'api_write_order', { order: 'older' })
    await executeApiTool(context(a, { conversationId: other!.id }), 'api_write_order', { order: 'newer' })
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'older' })).ok).toBe(false)
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
  it('allows only one replica to execute a confirmed write while the external call is active', async () => {
    const a = await fixture('api-tool-concurrent-confirm')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST' }))
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    let entered!: () => void, release!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const paused = new Promise<void>(resolve => { release = resolve })
    mocks.fetch.mockImplementationOnce(async () => { entered(); await paused; return json({ saved: true }) })
    const first = executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })
    await inside
    expect(content(await executeApiTool(context(a, { userMessage: 'Approve' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    release()
    expect(content(await first).ok).toBe(true)
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
  it('lists only this customer’s current action without secrets and hides invalidated or completed approvals', async () => {
    const a = await fixture('api-tool-pending')
    const secret = await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'private-pending-secret' })
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'PUT', secretId: secret.id }))
    const ctx = context(a)
    await executeApiTool(ctx, 'api_write_order', { order: 'alice-order' })
    expect(await listPendingApiActions(context(a, { endUserId: 'bob' }))).toEqual([])
    expect(await listPendingApiActions(context(a, { visibility: 'group' }))).toEqual([])
    expect(await listPendingApiActions(context(a, { execution: 'scheduled' }))).toEqual([])
    const pending = await listPendingApiActions(ctx)
    expect(pending).toMatchObject([{ name: 'api_write_order', method: 'PUT', parameters: { order: 'alice-order' }, confirmationRequired: true, status: 'awaiting_confirmation' }])
    expect(JSON.stringify(pending)).not.toMatch(/private-pending-secret|enc:v1|Authorization/)
    await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'alice-order' })
    expect(await listPendingApiActions(ctx)).toEqual([])
    await executeApiTool(context(a), 'api_write_order', { order: 'another-order' })
    await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'rotated-pending-secret' })
    expect(await listPendingApiActions(ctx)).toEqual([])
  })
  it('requires a distinct exact user confirmation and never repeats a completed write on later approval', async () => {
    const a = await fixture('api-tool-confirm')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'cancel_order', method: 'POST' }))
    const initial = context(a, { userMessage: 'Cancel order-123' })
    const pending = content(await executeApiTool(initial, 'api_cancel_order', { order: 'order-123' }))
    expect(pending).toMatchObject({ ok: false, confirmationRequired: true, action: { method: 'POST', parameters: { order: 'order-123' } } })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(content(await executeApiTool({ ...initial, userMessage: 'Confirm' }, 'api_cancel_order', { order: 'order-123' })).ok).toBe(false)
    expect(content(await executeApiTool(context(a, { endUserId: 'bob', userMessage: 'Confirm' }), 'api_cancel_order', { order: 'order-123' })).ok).toBe(false)
    const approved = await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_cancel_order', { order: 'order-123' })
    expect(content(approved).ok).toBe(true)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(await executeApiTool(context(a, { userMessage: 'Approve' }), 'api_cancel_order', { order: 'order-123' })).toEqual(approved)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(content(await executeApiTool(context(a, { userMessage: 'Go ahead' }), 'api_cancel_order', { order: 'another-order' })).ok).toBe(false)
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
  it('binds approval to configuration and credential version and expires it after ten minutes', async () => {
    const a = await fixture('api-tool-confirm-version')
    const secret = await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'first-secret' })
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'PUT', secretId: secret.id }))
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'second-secret' })
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    await db.update(apiToolRuns).set({ createdAt: new Date(Date.now() - 11 * 60_000) }).where(eq(apiToolRuns.agentId, a.agentId))
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
  it('preserves the external idempotency key across timeout/reapproval and bounds retries', async () => {
    const a = await fixture('api-tool-timeout')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST' }))
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    mocks.fetch.mockImplementationOnce(() => new Promise(() => {}))
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(true)
    const keys = mocks.fetch.mock.calls.map(([, options]) => options.headers['Idempotency-Key'])
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    expect(keys[0]).toMatch(/^riwaq_[a-f0-9]{64}$/)
    const [run] = await db.select().from(apiToolRuns).where(and(eq(apiToolRuns.agentId, a.agentId), eq(apiToolRuns.status, 'completed')))
    expect(run!.attempts).toBe(2)
  })
  it('rejects redirect and oversized bodies without leaking credentials or provider errors', async () => {
    const a = await fixture('api-tool-bounds')
    await createApiTool(a.orgId, a.agentId, toolInput())
    mocks.fetch.mockResolvedValueOnce(new Response('', { status: 302, headers: { location: 'http://169.254.169.254/metadata' } }))
    expect(content(await executeApiTool(context(a), 'api_orders', { order: 'a' })).ok).toBe(false)
    mocks.fetch.mockResolvedValueOnce(new Response('x'.repeat(2048)))
    expect(content(await executeApiTool(context(a), 'api_orders', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch.mock.calls.every(([, options]) => options.redirect === 'error')).toBe(true)
    const secret = await upsertIntegrationSecret(a.orgId, { name: 'sensitive_key', value: 'never-echo-this' })
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'error_body', secretId: secret.id }))
    mocks.fetch.mockRejectedValueOnce(new Error('network failure contains never-echo-this'))
    const failed = await executeApiTool(context(a), 'api_error_body', { order: 'a' })
    expect(JSON.stringify(failed)).not.toContain('never-echo-this')
    const runs = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(JSON.stringify(runs.map(run => run.result))).not.toContain('never-echo-this')
  })
  it('allows only three uncertain attempts and preserves their external key', async () => {
    const a = await fixture('api-tool-retry-budget')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST' }))
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    mocks.fetch.mockRejectedValue(new Error('transport disconnected'))
    for (let i = 0; i < 4; i++) expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    const keys = mocks.fetch.mock.calls.map(([, options]) => options.headers['Idempotency-Key'])
    expect(new Set(keys).size).toBe(1)
    const [run] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    expect(run).toMatchObject({ status: 'processing', attempts: 3 })
    expect(await listPendingApiActions(context(a))).toMatchObject([{ status: 'needs_review', confirmationRequired: false }])
  })
  it('increments the current database attempt count after a competing claim changes the pre-read snapshot', async () => {
    const a = await fixture('api-tool-atomic-attempt')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST' }))
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    const [pending] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    const originalUpdate = db.update.bind(db)
    const originalTransaction = db.transaction.bind(db)
    let injected = false
    // Simulate two other failed attempts after this caller reads the pending
    // row but before its claim reaches PostgreSQL. The claim must use current
    // persisted accounting rather than overwrite it with the stale snapshot.
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((callback: any, options: any) => originalTransaction(async tx => {
      const transactionUpdate = tx.update.bind(tx)
      tx.update = ((table: any) => {
      const builder = transactionUpdate(table)
      const originalSet = builder.set.bind(builder)
      builder.set = ((values: any) => {
        const query = originalSet(values)
        if (table === apiToolRuns && values.status === 'processing' && values.leaseToken && !injected) {
          injected = true
          const originalWhere = query.where.bind(query)
          query.where = ((condition: any) => {
            const filtered = originalWhere(condition)
            const originalReturning = filtered.returning.bind(filtered)
            filtered.returning = ((...selection: any[]) => {
              const claim = originalReturning(...selection)
              return (async () => {
                await originalUpdate(apiToolRuns).set({ attempts: 2, leaseToken: null, leasedUntil: new Date(Date.now() - 1000) }).where(eq(apiToolRuns.id, pending!.id))
                return await claim
              })()
            }) as any
            return filtered
          }) as any
        }
        return query
      }) as any
      return builder
      }) as any
      return callback(tx)
    }, options)) as any)
    mocks.fetch.mockRejectedValue(new Error('transport disconnected'))
    try { expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false) }
    finally { spy.mockRestore() }
    expect(injected).toBe(true)
    const [run] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.id, pending!.id))
    expect(run!.attempts).toBe(3)
    expect(content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })).ok).toBe(false)
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
})

describe('operator verification of uncertain effects', () => {
  it('exposes safe metadata and permits only the owning operator to record a verified external outcome', async () => {
    const a = await fixture('api-tool-resolution'), other = await fixture('api-tool-resolution-other')
    const secret = await upsertIntegrationSecret(a.orgId, { name: 'store_key', value: 'private-resolution-secret' })
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST', secretId: secret.id }))
    const initial = context(a)
    await executeApiTool(initial, 'api_write_order', { order: 'a' })
    mocks.fetch.mockRejectedValueOnce(new Error('transport disconnected'))
    await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' })
    const [run] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    const token = signEndUserToken({ orgId: a.orgId, sub: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 })
    const route = `/agents/${a.agentId}/api-tool-runs/${run!.id}/resolve`
    const resolution = { resolution: 'succeeded', summary: 'Operator verified private-resolution-secret was accepted externally', confirmedExternalOutcome: true }
    expect((await request('GET', `/agents/${a.agentId}/api-tool-runs`, a.key, undefined, token)).status).toBe(403)
    expect((await request('POST', route, a.key, resolution, token)).status).toBe(403)
    expect((await request('POST', route, other.key, resolution)).status).toBe(404)
    expect(await resolveApiToolRun({ ...a, endUserId: 'bob' }, run!.id, resolution as any)).toBeNull()
    expect((await request('POST', route, a.key, { ...resolution, confirmedExternalOutcome: false })).status).toBe(400)
    const metadata = await listApiToolRuns(a)
    expect(metadata).toMatchObject([{ id: run!.id, status: 'processing', externalIdempotencyKey: mocks.fetch.mock.calls[0]![1].headers['Idempotency-Key'] }])
    expect(metadata[0]).not.toHaveProperty('result')
    expect(metadata[0]).not.toHaveProperty('parameters')
    expect(JSON.stringify(metadata)).not.toMatch(/private-resolution-secret|enc:v1/)
    const response = await request('POST', route, a.key, resolution)
    expect(response.status).toBe(200)
    const resolved = await response.json() as any
    expect(resolved).toMatchObject({ status: 'completed', attempts: 1, resolvedBy: 'operator', operatorResolution: { resolution: 'succeeded', confirmedExternalOutcome: true } })
    expect(JSON.stringify(resolved)).not.toContain('private-resolution-secret')
    const replay = content(await executeApiTool(context(a, { userMessage: 'Confirm' }), 'api_write_order', { order: 'a' }))
    expect(replay).toMatchObject({ ok: true, operatorVerified: true, resolution: 'succeeded' })
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect((await request('POST', route, a.key, resolution)).status).toBe(409)
    // Once the uncertain effect is resolved, the existing canonical identity
    // merge can move its retained outcome without dropping/replaying the effect.
    const { connectEndUser } = await import('../src/services/users')
    await connectEndUser({ orgId: a.orgId, userId: 'alice', provider: 'telegram', externalUserId: 'resolution-platform-user' })
    const merged = await connectEndUser({ orgId: a.orgId, userId: 'canonical', provider: 'telegram', externalUserId: 'resolution-platform-user', mergeExisting: true })
    expect(merged.mergedFrom).toBe('alice')
    expect((await db.select().from(apiToolRuns).where(eq(apiToolRuns.id, run!.id)))[0]!.endUserId).toBe('canonical')
  })
  it('refuses resolution while an execution lease is active', async () => {
    const a = await fixture('api-tool-active-resolution')
    await createApiTool(a.orgId, a.agentId, toolInput({ name: 'write_order', method: 'POST' }))
    await executeApiTool(context(a), 'api_write_order', { order: 'a' })
    const [pending] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agentId))
    await db.update(apiToolRuns).set({ status: 'processing', attempts: 1, leaseToken: randomUUID(), leasedUntil: new Date(Date.now() + 60_000) }).where(eq(apiToolRuns.id, pending!.id))
    expect(await resolveApiToolRun(a, pending!.id, { resolution: 'failed', summary: 'Externally verified failure', confirmedExternalOutcome: true })).toBeNull()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})
