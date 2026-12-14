import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import type { ToolContext } from '../src/services/tools'
import { createIsolatedTestDatabase } from './helpers/isolated-db'
import { createScenarioDatabase } from './helpers/scenario-db'

const dns = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: dns.lookup }))

const scenarioDatabase = await createScenarioDatabase()
const { app } = await import('../src/index')
const { db, sql } = await import('../src/db/client')
const { agentChannels, agents, documents, knowledgeBases, organizations } = await import('../src/db/schema')
const { integrationSecrets } = await import('../src/db/api-tools-schema')
const { ingestionJobs } = await import('../src/db/ingestion-schema')
const { decryptSecret, encryptSecret } = await import('../src/lib/crypto')
const { signEndUserToken } = await import('../src/lib/end-user-token')
const { env } = await import('../src/env')
const { closeApiToolDispatcher, executeApiTool } = await import('../src/services/api-tools')
const { rotateStoredSecrets } = await import('../src/services/secret-rotation')

const nativeFetch = globalThis.fetch
const original = { hosts: env.API_TOOL_ALLOWED_HOSTS, timeout: env.API_TOOL_TIMEOUT_MS, masterKey: env.SECRET_ENCRYPTION_KEY }
const oldKey = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='
const newKey = Buffer.from('abcdef0123456789abcdef0123456789').toString('base64')
const orgIds: string[] = [], maintenanceOrgIds: string[] = []
const calls: Array<{ path: string; authorization: string | undefined }> = []
let server: Server, fixtureOrigin = ''
let maintenance: Awaited<ReturnType<typeof createIsolatedTestDatabase>>

async function request(method: string, path: string, credential: string, body?: unknown) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: response.status, data: await response.json() as any }
}
async function organization(name: string) {
  const created = await request('POST', '/organizations', 'test-admin-token', { name })
  expect(created.status).toBe(201)
  orgIds.push(created.data.id)
  const agent = await request('POST', '/agents', created.data.apiKey, { name: `${name} assistant` })
  expect(agent.status).toBe(201)
  expect((await request('POST', '/users/connect', created.data.apiKey, { userId: 'alice' })).status).toBe(200)
  return { orgId: created.data.id as string, key: created.data.apiKey as string, agentId: agent.data.agent.id as string }
}
type Owner = Awaited<ReturnType<typeof organization>>
const customerToken = (owner: Owner) => signEndUserToken({ orgId: owner.orgId, sub: 'alice', exp: Math.floor(Date.now() / 1000) + 600 })
const context = (owner: Owner, customer = 'alice'): ToolContext => ({ orgId: owner.orgId, agentId: owner.agentId, endUserId: customer,
  timezone: 'UTC', sourceTurnId: randomUUID(), requestKey: randomUUID(), visibility: 'private', execution: 'interactive', userMessage: 'Show my current order' })
const configuration = (secretId: string) => ({ name: 'current_order', description: 'Read the authenticated customer current order', method: 'GET',
  url: 'https://api.example.com/customers/{customerId}/order', secretId,
  parameters: { type: 'object', properties: { reference: { type: 'string', maxLength: 30 } }, required: ['reference'], additionalProperties: false } })
const result = (value: { content: string }) => JSON.parse(value.content)

const plaintext = { llm: 'fixture provider credential', webhook: 'fixture webhook credential', channel: 'fixture Telegram credential',
  integration: 'fixture CRM credential', source: JSON.stringify('A private receipt accepted before maintenance.') }
async function maintenanceFixture() {
  const [org] = await maintenance.db.insert(organizations).values({ name: 'isolated maintenance lifecycle', apiKeyHash: randomUUID(),
    llmApiKey: encryptSecret(plaintext.llm), llmApiKeyEncrypted: true,
    webhookSecret: encryptSecret(plaintext.webhook), webhookSecretEncrypted: true }).returning()
  maintenanceOrgIds.push(org!.id)
  const [agent] = await maintenance.db.insert(agents).values({ orgId: org!.id, name: 'maintenance fixture' }).returning()
  const [channel] = await maintenance.db.insert(agentChannels).values({ orgId: org!.id, agentId: agent!.id, provider: 'telegram',
    externalId: randomUUID(), displayName: 'Customer support', credential: encryptSecret(plaintext.channel), credentialEncrypted: true }).returning()
  const [secret] = await maintenance.db.insert(integrationSecrets).values({ orgId: org!.id, name: 'crm', value: encryptSecret(plaintext.integration) }).returning()
  const [kb] = await maintenance.db.insert(knowledgeBases).values({ orgId: org!.id, agentId: agent!.id, name: 'accepted documents', isDefault: true }).returning()
  const [document] = await maintenance.db.insert(documents).values({ knowledgeBaseId: kb!.id, name: 'receipt', source: 'text', storageChars: 60 }).returning()
  await maintenance.db.insert(ingestionJobs).values({ documentId: document!.id, knowledgeBaseId: kb!.id, sourceText: encryptSecret(plaintext.source), sourceEncrypted: true })
  return { orgId: org!.id, channelId: channel!.id, secretId: secret!.id, documentId: document!.id }
}
async function encryptedValues(fixture: Awaited<ReturnType<typeof maintenanceFixture>>) {
  const [org] = await maintenance.db.select().from(organizations).where(eq(organizations.id, fixture.orgId))
  const [channel] = await maintenance.db.select().from(agentChannels).where(eq(agentChannels.id, fixture.channelId))
  const [secret] = await maintenance.db.select().from(integrationSecrets).where(eq(integrationSecrets.id, fixture.secretId))
  const [job] = await maintenance.db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, fixture.documentId))
  return { llm: org!.llmApiKey!, webhook: org!.webhookSecret!, channel: channel!.credential, integration: secret!.value, source: job!.sourceText! }
}
function readAsRestartedApplication(values: Awaited<ReturnType<typeof encryptedValues>>, key: string) {
  const prior = env.SECRET_ENCRYPTION_KEY
  try {
    env.SECRET_ENCRYPTION_KEY = key
    return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, decryptSecret(value, true)]))
  } finally { env.SECRET_ENCRYPTION_KEY = prior }
}

beforeAll(async () => {
  // Master-key maintenance touches whole tables, so it gets its own empty DB.
  maintenance = await createIsolatedTestDatabase('riwaq_secret_scenario_test')
  server = createServer((req, res) => {
    calls.push({ path: req.url!, authorization: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'shipped', accountPath: req.url,
      authorization: req.headers.authorization, providerEcho: req.headers.authorization?.replace(/^Bearer /, '') }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Business API fixture did not bind')
  fixtureOrigin = `http://127.0.0.1:${address.port}`
})
beforeEach(() => {
  env.API_TOOL_ALLOWED_HOSTS = ['api.example.com']; env.API_TOOL_TIMEOUT_MS = 2000
  calls.length = 0
  dns.lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  // The real tool validates the approved HTTPS destination, scopes arguments,
  // decrypts credentials and records its result. Only socket transport is
  // redirected to an isolated HTTP fixture; no business-action service is mocked.
  vi.stubGlobal('fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const destination = new URL(input instanceof Request ? input.url : input.toString())
    if (destination.origin !== 'https://api.example.com') throw new Error('Unexpected fixture destination')
    return nativeFetch(new URL(destination.pathname + destination.search, fixtureOrigin), {
      method: options?.method, headers: options?.headers, body: options?.body, signal: options?.signal, redirect: options?.redirect,
    })
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  env.API_TOOL_ALLOWED_HOSTS = original.hosts; env.API_TOOL_TIMEOUT_MS = original.timeout; env.SECRET_ENCRYPTION_KEY = original.masterKey
  if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds.splice(0)))
  if (maintenanceOrgIds.length) await maintenance.db.delete(organizations).where(inArray(organizations.id, maintenanceOrgIds.splice(0)))
})
afterAll(async () => {
  try {
    try { await closeApiToolDispatcher() }
    finally {
      if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  } finally {
    try { await maintenance?.dispose() }
    finally {
      try { await sql.end({ timeout: 5 }) }
      finally { await scenarioDatabase.dispose() }
    }
  }
})

describe('secret integration real-world journeys', () => {
  it('rotates a named CRM credential while an existing tool keeps working and every management and tool response stays secret-free', async () => {
    const owner = await organization('scenario-live-secret-rotation')
    const initial = await request('POST', '/integration-secrets', owner.key, { name: 'crm', value: 'initial-fixture-crm-token' })
    expect(initial.status).toBe(201)
    expect(initial.data).not.toHaveProperty('value')
    const configured = await request('POST', `/agents/${owner.agentId}/api-tools`, owner.key, configuration(initial.data.id))
    expect(configured.status).toBe(201)
    const first = result(await executeApiTool(context(owner), 'api_current_order', { reference: 'ORDER-1' }))
    expect(first).toMatchObject({ ok: true, data: { status: 'shipped', authorization: '[redacted]', providerEcho: '[redacted]' } })
    expect(calls[0]).toEqual({ path: '/customers/alice/order?reference=ORDER-1', authorization: 'Bearer initial-fixture-crm-token' })
    const rotated = await request('POST', '/integration-secrets', owner.key, { name: 'crm', value: 'replacement-fixture-crm-token' })
    expect(rotated.status).toBe(201)
    expect(rotated.data.id).toBe(initial.data.id)
    const second = result(await executeApiTool(context(owner), 'api_current_order', { reference: 'ORDER-2' }))
    expect(second.ok).toBe(true)
    expect(calls[1]).toEqual({ path: '/customers/alice/order?reference=ORDER-2', authorization: 'Bearer replacement-fixture-crm-token' })
    const [stored] = await db.select().from(integrationSecrets).where(eq(integrationSecrets.id, initial.data.id))
    expect(stored!.value).toMatch(/^enc:v1:/)
    expect(decryptSecret(stored!.value, true)).toBe('replacement-fixture-crm-token')
    const visible = [initial.data, rotated.data, configured.data, first, second]
    for (const path of ['/integration-secrets', `/agents/${owner.agentId}/api-tools`, `/agents/${owner.agentId}/api-tool-runs`]) {
      const response = await request('GET', path, owner.key)
      expect(response.status).toBe(200); visible.push(response.data)
    }
    expect(JSON.stringify(visible)).not.toMatch(/initial-fixture-crm-token|replacement-fixture-crm-token|enc:v1:/)
  })

  it('keeps tenant credentials and operator configuration away from customer tokens and other tenants while binding valid calls to their customer', async () => {
    const owner = await organization('scenario-secret-tenant-owner'), stranger = await organization('scenario-secret-tenant-stranger')
    const secret = await request('POST', '/integration-secrets', owner.key, { name: 'crm', value: 'tenant-private-fixture-token' })
    expect(secret.status).toBe(201)
    const configured = await request('POST', `/agents/${owner.agentId}/api-tools`, owner.key, configuration(secret.data.id))
    expect(configured.status).toBe(201)
    const customer = customerToken(owner)
    expect((await request('GET', '/integration-secrets', customer)).status).toBe(403)
    expect((await request('POST', '/integration-secrets', customer, { name: 'crm', value: 'customer-forged-token' })).status).toBe(403)
    expect((await request('GET', `/agents/${owner.agentId}/api-tools`, customer)).status).toBe(403)
    expect((await request('PATCH', `/agents/${owner.agentId}/api-tools/${configured.data.id}`, customer, { enabled: false })).status).toBe(403)
    expect((await request('DELETE', `/agents/${owner.agentId}/api-tools/${configured.data.id}`, stranger.key)).status).toBe(404)
    expect((await request('POST', `/agents/${stranger.agentId}/api-tools`, stranger.key, configuration(secret.data.id))).status).toBe(400)
    expect((await request('GET', '/integration-secrets', stranger.key)).data).toEqual([])
    const rejected = result(await executeApiTool(context(owner), 'api_current_order', { reference: 'ORDER-3', customerId: 'bob' }))
    expect(rejected.ok).toBe(false)
    expect(calls).toHaveLength(0)
    expect(result(await executeApiTool(context(owner), 'api_current_order', { reference: 'ORDER-3' })).ok).toBe(true)
    expect(calls).toEqual([{ path: '/customers/alice/order?reference=ORDER-3', authorization: 'Bearer tenant-private-fixture-token' }])
    expect(result(await executeApiTool({ ...context(owner), visibility: 'group' }, 'api_current_order', { reference: 'ORDER-3' })).ok).toBe(false)
    expect(calls).toHaveLength(1)
    const [stored] = await db.select().from(integrationSecrets).where(eq(integrationSecrets.id, secret.data.id))
    expect(decryptSecret(stored!.value, true)).toBe('tenant-private-fixture-token')
  })

  it('dry-runs and applies a master-key change across all five stores, restarts decryption under the new key and recovers to the prior key', async () => {
    const fixture = await maintenanceFixture(), before = await encryptedValues(fixture)
    const counts = await rotateStoredSecrets(maintenance.sql, { oldKey, newKey, dryRun: true })
    expect(counts).toEqual({ systemProviderKeys: 0, organizationLlm: 1, organizationWebhooks: 1, channelCredentials: 1, integrationSecrets: 1, ingestionSources: 1, legacyPlaintext: 0 })
    expect(await encryptedValues(fixture)).toEqual(before)
    expect(JSON.stringify(counts)).not.toMatch(/credential|private receipt/)
    expect(await rotateStoredSecrets(maintenance.sql, { oldKey, newKey, dryRun: false })).toEqual(counts)
    const rotated = await encryptedValues(fixture)
    for (const name of Object.keys(rotated) as Array<keyof typeof rotated>) expect(rotated[name]).not.toBe(before[name])
    expect(() => readAsRestartedApplication(rotated, oldKey)).toThrow()
    expect(readAsRestartedApplication(rotated, newKey)).toEqual(plaintext)
    expect(JSON.parse(readAsRestartedApplication(rotated, newKey).source)).toBe('A private receipt accepted before maintenance.')
    expect(await rotateStoredSecrets(maintenance.sql, { oldKey: newKey, newKey: oldKey, dryRun: false })).toEqual(counts)
    const recovered = await encryptedValues(fixture)
    expect(readAsRestartedApplication(recovered, oldKey)).toEqual(plaintext)
    expect(() => readAsRestartedApplication(recovered, newKey)).toThrow()
  })

  it('rejects invalid rotation, rolls back an incomplete maintenance attempt and succeeds after repairing the corrupt record', async () => {
    const fixture = await maintenanceFixture()
    await maintenance.db.update(integrationSecrets).set({ value: 'enc:v1:broken-fixture-envelope' }).where(eq(integrationSecrets.id, fixture.secretId))
    const before = await encryptedValues(fixture)
    await expect(rotateStoredSecrets(maintenance.sql, { oldKey, newKey: oldKey, dryRun: false })).rejects.toThrow('must differ')
    await expect(rotateStoredSecrets(maintenance.sql, { oldKey: 'invalid-key', newKey, dryRun: false })).rejects.toThrow('32-byte')
    const failure = await rotateStoredSecrets(maintenance.sql, { oldKey, newKey, dryRun: false }).catch(error => error as Error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('no changes were committed')
    expect((failure as Error).message).not.toMatch(/fixture-envelope|credential|private receipt/)
    expect(await encryptedValues(fixture)).toEqual(before)
    expect(decryptSecret(before.llm, true)).toBe(plaintext.llm)
    expect(decryptSecret(before.channel, true)).toBe(plaintext.channel)
    await maintenance.db.update(integrationSecrets).set({ value: encryptSecret(plaintext.integration) }).where(eq(integrationSecrets.id, fixture.secretId))
    const repaired = await encryptedValues(fixture)
    const checked = await rotateStoredSecrets(maintenance.sql, { oldKey, newKey, dryRun: true })
    expect(checked.integrationSecrets).toBe(1)
    expect(await encryptedValues(fixture)).toEqual(repaired)
    await rotateStoredSecrets(maintenance.sql, { oldKey, newKey, dryRun: false })
    expect(readAsRestartedApplication(await encryptedValues(fixture), newKey)).toEqual(plaintext)
  })
})
