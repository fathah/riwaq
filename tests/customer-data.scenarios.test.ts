import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import type { ToolContext } from '../src/services/tools'
import { createScenarioDatabase } from './helpers/scenario-db'

// Redis is only a wakeup. Keep jobs pending until the scenario runs the real
// database worker, including its actual HTTP embedding client and chunk commit.
const transport = vi.hoisted(() => ({ enqueue: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../src/lib/queue', async original => ({
  ...await original<typeof import('../src/lib/queue')>(), enqueueIngest: transport.enqueue,
}))

const scenarioDatabase = await createScenarioDatabase()
const { app } = await import('../src/index')
const { db, sql } = await import('../src/db/client')
const { chunks, documents, knowledgeBases, organizations } = await import('../src/db/schema')
const { ingestionJobs } = await import('../src/db/ingestion-schema')
const { decryptSecret } = await import('../src/lib/crypto')
const { embedOne } = await import('../src/lib/embeddings')
const { signEndUserToken } = await import('../src/lib/end-user-token')
const { env } = await import('../src/env')
const { processPendingIngestionJob } = await import('../src/services/ingestion-jobs')
const { searchChunks } = await import('../src/services/retrieve')
const { executeTool } = await import('../src/services/tools')
const { createMemory, recallMemories } = await import('../src/services/memory')
const { resolvePlatformUser } = await import('../src/services/users')
const { getUsageSnapshot } = await import('../src/services/usage')

const original = { provider: env.EMBEDDINGS_PROVIDER, base: env.EMBEDDINGS_BASE_URL, key: env.EMBEDDINGS_API_KEY,
  documents: env.ORG_MAX_DOCUMENTS, chars: env.ORG_MAX_STORED_CHARS }
const orgIds: string[] = []
const embeddingRequests: Array<{ input: string[]; dimensions: number }> = []
let server: Server
let failNextEmbedding = false
let baseUrl = ''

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
  return { orgId: created.data.id as string, key: created.data.apiKey as string,
    agentId: agent.data.agent.id as string, privateKbId: agent.data.privateKbId as string }
}
type Owner = Awaited<ReturnType<typeof organization>>
const credential = (owner: Owner, customer: string) => signEndUserToken({ orgId: owner.orgId, sub: customer, exp: Math.floor(Date.now() / 1000) + 600 })
async function customerKb(owner: Owner, customer: string) {
  const result = await request('POST', `/agents/${owner.agentId}/customer-knowledge-bases`, credential(owner, customer), { name: `${customer} documents` })
  expect(result.status).toBe(201)
  expect(result.data).toMatchObject({ orgId: owner.orgId, agentId: owner.agentId, endUserId: customer })
  return result.data.id as string
}
async function upload(kbId: string, key: string, text: string) {
  const result = await request('POST', `/knowledge-bases/${kbId}/documents`, key, { name: 'customer statement.txt', text })
  expect(result.status).toBe(202)
  return result.data.documentId as string
}
async function ingest(kbId: string, key: string, text: string) {
  const id = await upload(kbId, key, text)
  expect(await processPendingIngestionJob(id)).toBe(true)
  const [document] = await db.select().from(documents).where(eq(documents.id, id))
  expect(document?.status).toBe('ready')
  return id
}
async function contents(owner: Owner, customer?: string, visibility: 'private' | 'group' = 'private') {
  return (await searchChunks(owner.agentId, await embedOne('customer account policies and statements'), 30,
    { endUserId: customer, visibility })).map(row => row.content).sort()
}
function toolContext(owner: Owner, customer: string, visibility: 'private' | 'group' = 'private'): ToolContext {
  return { orgId: owner.orgId, agentId: owner.agentId, endUserId: customer, timezone: 'UTC',
    sourceTurnId: randomUUID(), requestKey: randomUUID(), visibility, execution: 'interactive' }
}
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += String(chunk)
    const data = JSON.parse(body) as { input: string[]; dimensions: number }
    embeddingRequests.push(data)
    if (req.url !== '/v1/embeddings' || req.headers.authorization !== 'Bearer fixture-embedding-key') {
      res.writeHead(401).end('Fixture credential required'); return
    }
    if (failNextEmbedding) {
      failNextEmbedding = false
      res.writeHead(503).end(`Provider unavailable; private request was ${data.input.join(' ')}`); return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: data.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0, 0, 0, 0, 0] })) }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Embedding fixture did not bind')
  baseUrl = `http://127.0.0.1:${address.port}/v1`
})
beforeEach(() => {
  env.EMBEDDINGS_PROVIDER = 'openai'; env.EMBEDDINGS_BASE_URL = baseUrl; env.EMBEDDINGS_API_KEY = 'fixture-embedding-key'
  failNextEmbedding = false; embeddingRequests.length = 0; transport.enqueue.mockClear()
})
afterEach(async () => {
  env.EMBEDDINGS_PROVIDER = original.provider; env.EMBEDDINGS_BASE_URL = original.base; env.EMBEDDINGS_API_KEY = original.key
  env.ORG_MAX_DOCUMENTS = original.documents; env.ORG_MAX_STORED_CHARS = original.chars
  if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds.splice(0)))
})
afterAll(async () => {
  try {
    try {
      if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    } finally { await sql.end({ timeout: 5 }) }
  } finally { await scenarioDatabase.dispose() }
})

describe('customer data real-world journeys', () => {
  it('accepts token-only customer uploads, durably indexes them, and keeps private answers out of another account and a group', async () => {
    const owner = await organization('scenario-private-statements')
    const alice = credential(owner, 'alice'), bob = credential(owner, 'bob')
    const aliceKb = await customerKb(owner, 'alice'), bobKb = await customerKb(owner, 'bob')
    const aliceText = 'Alice private statement: account balance is 1200 dollars.'
    const bobText = 'Bob private statement: account balance is 8600 dollars.'
    const documentId = await upload(aliceKb, alice, aliceText)
    const [saved] = await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, documentId))
    expect(saved?.sourceEncrypted).toBe(true)
    expect(saved?.sourceText).not.toContain(aliceText)
    expect(JSON.parse(decryptSecret(saved!.sourceText!, true))).toBe(aliceText)
    expect(await contents(owner, 'alice')).toEqual([]) // Pending input is never served as an indexed answer.
    expect(await processPendingIngestionJob(documentId)).toBe(true)
    await ingest(bobKb, bob, bobText)
    expect(await contents(owner, 'alice')).toEqual([aliceText])
    expect(await contents(owner, 'bob')).toEqual([bobText])
    expect(await contents(owner, 'alice', 'group')).toEqual([])
    expect(await contents(owner)).toEqual([])
    expect((await request('GET', `/knowledge-bases/${aliceKb}/documents/${documentId}`, bob)).status).toBe(404)
    const own = await request('GET', `/knowledge-bases/${aliceKb}/documents/${documentId}`, alice)
    expect(own.data.chunks.map((chunk: any) => chunk.content)).toEqual([aliceText])
    const forged = await executeTool(toolContext(owner, 'alice'), { id: 'forged', name: 'search_knowledge', arguments: JSON.stringify({ query: 'balance', endUserId: 'bob' }) })
    expect(forged.action.status).toBe('error')
    const answer = await executeTool(toolContext(owner, 'alice'), { id: 'safe', name: 'search_knowledge', arguments: JSON.stringify({ query: 'balance' }) })
    expect(answer.content).toContain(aliceText)
    expect(answer.content).not.toContain(bobText)
    const group = await executeTool(toolContext(owner, 'alice', 'group'), { id: 'group', name: 'search_knowledge', arguments: JSON.stringify({ query: 'balance' }) })
    expect(group.content).not.toContain(aliceText)
    expect(embeddingRequests.some(call => call.input.includes(aliceText) && call.dimensions === 8)).toBe(true)
    expect((await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, documentId)))[0]).toMatchObject({ sourceText: null, completedAt: expect.any(Date) })
  })

  it('shares the same customer’s files across agents while keeping SOPs and organizations separate', async () => {
    const sales = await organization('scenario-company-scopes')
    const second = await request('POST', '/agents', sales.key, { name: 'Support assistant' })
    const support = { ...sales, agentId: second.data.agent.id, privateKbId: second.data.privateKbId }
    const other = await organization('scenario-other-company')
    const shared = await request('POST', '/knowledge-bases', sales.key, { name: 'Company policy' })
    expect(shared.status).toBe(201)
    const aliceSales = await customerKb(sales, 'alice'), aliceSupport = await customerKb(support, 'alice')
    const outsider = await customerKb(other, 'alice')
    const entries = [
      [shared.data.id, sales.key, 'Company policy: returns are accepted for thirty days.'],
      [sales.privateKbId, sales.key, 'Sales guidance: discount approvals require a manager.'],
      [support.privateKbId, support.key, 'Support guidance: hardware has a two year warranty.'],
      [aliceSales, credential(sales, 'alice'), 'Alice sales file: negotiated discount is ten percent.'],
      [aliceSupport, credential(support, 'alice'), 'Alice support file: replacement serial is SUPPORT-123.'],
      [outsider, credential(other, 'alice'), 'Other company Alice: unrelated credit record.'],
    ] as const
    for (const [kbId, key, text] of entries) await ingest(kbId, key, text)
    expect(await contents(sales, 'alice')).toEqual([entries[0][2], entries[1][2], entries[3][2], entries[4][2]].sort())
    expect(await contents(support, 'alice')).toEqual([entries[0][2], entries[2][2], entries[3][2], entries[4][2]].sort())
    expect(await contents(sales, 'bob')).toEqual([entries[0][2], entries[1][2]].sort())
    expect(await contents(support, 'alice', 'group')).toEqual([entries[0][2], entries[2][2]].sort())
    const collections = await request('GET', `/agents/${sales.agentId}/knowledge-bases`, credential(sales, 'alice'))
    expect(collections.data.map((kb: any) => kb.id).sort()).toEqual([shared.data.id, sales.privateKbId, aliceSales, aliceSupport].sort())
    const overview = await request('GET', `/agents/${sales.agentId}/knowledge-bases`, sales.key)
    expect(overview.data.map((kb: any) => kb.id)).toEqual([sales.privateKbId, shared.data.id])
    const path = `/agents/${support.agentId}/customer-knowledge-bases`
    for (const response of [
      await request('GET', path, credential(sales, 'alice')),
      await request('GET', path, sales.key),
      await request('GET', path + '?endUserId=alice', sales.key),
    ]) {
      expect(response.data.map((kb: any) => kb.id).sort()).toEqual([aliceSales, aliceSupport].sort())
    }
    expect((await request('GET', path, credential(sales, 'bob'))).data).toEqual([])
    const answer = await executeTool(toolContext(support, 'alice'), {
      id: 'receipt', name: 'search_knowledge', arguments: JSON.stringify({ query: 'my discount' }),
    })
    expect(answer.content).toContain(entries[3][2])
    expect(answer.content).not.toContain(entries[1][2])
    expect(answer.content).not.toContain(entries[5][2])
    expect((await request('GET', `/knowledge-bases/${aliceSales}/documents`, other.key)).status).toBe(404)
  })

  it('links a chat identity to a CRM customer without losing their receipts or memories or granting access to another customer', async () => {
    const owner = await organization('scenario-canonical-customer')
    expect((await request('POST', '/users/connect', owner.key, { userId: 'telegram:901', provider: 'telegram', externalUserId: '901' })).status).toBe(200)
    const kbId = await customerKb(owner, 'telegram:901')
    const docId = await ingest(kbId, credential(owner, 'telegram:901'), 'Customer receipt: paid invoice CRM-901 on Tuesday.')
    await createMemory({ agentId: owner.agentId, endUserId: 'telegram:901', fact: 'Customer prefers receipts by email.' })
    const bobKb = await customerKb(owner, 'bob')
    await ingest(bobKb, credential(owner, 'bob'), 'Bob receipt: paid a different invoice.')
    const merged = await request('POST', '/users/connect', owner.key, { userId: 'crm-901', provider: 'telegram', externalUserId: '901', mergeExisting: true })
    expect(merged.status).toBe(200)
    expect(merged.data).toMatchObject({ userId: 'crm-901', mergedFrom: 'telegram:901' })
    expect(await resolvePlatformUser({ orgId: owner.orgId, provider: 'telegram', externalUserId: '901', fallbackUserId: 'telegram:901' })).toBe('crm-901')
    expect((await db.select().from(knowledgeBases).where(eq(knowledgeBases.id, kbId)))[0]?.endUserId).toBe('crm-901')
    const memories = await recallMemories(owner.agentId, 'crm-901', await embedOne('receipt preferences'))
    expect(memories).toContain('Customer prefers receipts by email.')
    expect(await recallMemories(owner.agentId, 'bob', await embedOne('receipt preferences'))).not.toContain('Customer prefers receipts by email.')
    expect((await request('GET', `/knowledge-bases/${kbId}/documents/${docId}`, credential(owner, 'crm-901'))).status).toBe(200)
    expect((await request('GET', `/knowledge-bases/${kbId}/documents/${docId}`, credential(owner, 'telegram:901'))).status).toBe(404)
    expect((await request('GET', `/knowledge-bases/${kbId}/documents/${docId}`, credential(owner, 'bob'))).status).toBe(404)
    await ingest(kbId, credential(owner, 'crm-901'), 'Customer receipt: paid invoice CRM-902 after linking.')
    expect(await contents(owner, 'crm-901')).toHaveLength(2)
    expect(await contents(owner, 'telegram:901')).toEqual([])
    expect(await contents(owner, 'bob')).toEqual(['Bob receipt: paid a different invoice.'])
  })

  it('recovers a failed private upload through operator retry and releases its quota and recovery text on customer deletion', async () => {
    const owner = await organization('scenario-private-recovery'), other = await organization('scenario-retry-outsider')
    env.ORG_MAX_DOCUMENTS = 1
    const alice = credential(owner, 'alice'), bob = credential(owner, 'bob')
    const kbId = await customerKb(owner, 'alice')
    const privateText = 'Sensitive private bank reference RECOVER-101.'
    const documentId = await upload(kbId, alice, privateText)
    failNextEmbedding = true
    expect(await processPendingIngestionJob(documentId)).toBe(true)
    const failed = (await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, documentId)))[0]!
    expect(failed).toMatchObject({ attempts: 1, completedAt: null })
    expect(JSON.parse(decryptSecret(failed.sourceText!, true))).toBe(privateText)
    expect(await contents(owner, 'alice')).toEqual([])
    expect((await request('POST', `/knowledge-bases/${kbId}/documents`, alice, { text: 'A second pending document' })).status).toBe(429)
    const jobPath = `/knowledge-bases/${kbId}/ingestion-jobs`
    expect((await request('POST', `${jobPath}/${documentId}/retry`, bob)).status).toBe(403)
    expect((await request('POST', `${jobPath}/${documentId}/retry`, other.key)).status).toBe(404)
    const diagnostics = await request('GET', jobPath, owner.key)
    expect(diagnostics.status).toBe(200)
    expect(JSON.stringify(diagnostics.data)).not.toContain(privateText)
    expect(JSON.stringify(diagnostics.data)).not.toMatch(/sourceText|enc:v1/)
    expect((await request('POST', `${jobPath}/${documentId}/retry`, owner.key)).status).toBe(202)
    expect(await processPendingIngestionJob(documentId)).toBe(true)
    expect(await contents(owner, 'alice')).toEqual([privateText])
    expect((await request('DELETE', `/knowledge-bases/${kbId}/documents/${documentId}`, bob)).status).toBe(404)
    expect((await request('DELETE', `/knowledge-bases/${kbId}/documents/${documentId}`, alice)).status).toBe(200)
    expect(await db.select().from(chunks).where(eq(chunks.documentId, documentId))).toEqual([])
    expect(await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, documentId))).toEqual([])
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ documents: 0, storedChars: 0, indexedChars: 0 })
    const replacement = await ingest(kbId, alice, 'Replacement statement: deleted reference has been removed.')
    expect(replacement).not.toBe(documentId)
    expect(await contents(owner, 'alice')).toEqual(['Replacement statement: deleted reference has been removed.'])
    expect(await processPendingIngestionJob(documentId)).toBe(false)
  })
})
