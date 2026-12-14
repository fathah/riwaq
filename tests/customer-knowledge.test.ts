import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'

const mocks = vi.hoisted(() => ({ enqueue: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../src/lib/queue', async original => ({
  ...await original<typeof import('../src/lib/queue')>(), enqueueIngest: mocks.enqueue,
}))

import { app } from '../src/index'
import { db, sql } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import { agentKnowledgeBases, agents, chunks, documents, knowledgeBases, learnedAnswers } from '../src/db/schema'
import { resolveAgentKbIds, searchChunks } from '../src/services/retrieve'
import { signEndUserToken } from '../src/lib/end-user-token'
import { connectEndUser } from '../src/services/users'
import { scheduledRuns, scheduledWorkflows } from '../src/db/schedules-schema'
import { apiTools, apiToolRuns } from '../src/db/api-tools-schema'
import { createSchedule } from '../src/services/schedules'

const vector = [1, 0, 0, 0, 0, 0, 0, 0]
async function api(method: string, path: string, key: string, body?: unknown, token?: string) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(token ? { 'x-end-user-token': token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: response.status, data: await response.json() as any }
}
async function setup(name: string) {
  const { data: org } = await api('POST', '/organizations', 'test-admin-token', { name })
  const { data: a } = await api('POST', '/agents', org.apiKey, { name })
  return { orgId: org.id as string, key: org.apiKey as string, agentId: a.agent.id as string, privateKbId: a.privateKbId as string }
}
function token(orgId: string, sub: string) { return signEndUserToken({ orgId, sub, exp: Math.floor(Date.now() / 1000) + 600 }) }
async function customerKb(owner: Awaited<ReturnType<typeof setup>>, endUserId: string, name = `${endUserId} confidential`) {
  const response = await api('POST', `/agents/${owner.agentId}/customer-knowledge-bases`, owner.key, { name, endUserId })
  expect(response.status).toBe(201)
  return response.data as { id: string; endUserId: string }
}
async function seed(kbId: string, content: string) {
  const [document] = await db.insert(documents).values({ knowledgeBaseId: kbId, name: content, source: 'text', status: 'ready' }).returning()
  await db.insert(chunks).values({ knowledgeBaseId: kbId, documentId: document!.id, content, embedding: vector })
  return document!.id
}
beforeAll(() => migrate())
beforeEach(() => mocks.enqueue.mockClear())
afterAll(() => sql.end({ timeout: 5 }))

describe('customer-private knowledge retrieval', () => {
  it('enforces organization, agent, customer and private delivery scope in every search', async () => {
    const owner = await setup('customer-retrieval')
    const alice = await customerKb(owner, 'alice')
    const bob = await customerKb(owner, 'bob')
    const { data: shared } = await api('POST', '/knowledge-bases', owner.key, { name: 'public policy' })
    const { data: second } = await api('POST', '/agents', owner.key, { name: 'second agent' })
    const secondOwner = { ...owner, agentId: second.agent.id }
    const secondAlice = await customerKb(secondOwner, 'alice', 'Alice on another agent')
    const otherOrg = await setup('customer-other-org')
    const otherAlice = await customerKb(otherOrg, 'alice')
    for (const [kbId, content] of [
      [owner.privateKbId, 'agent knowledge'], [shared.id, 'shared policy'],
      [alice.id, 'alice private'], [bob.id, 'bob private'],
      [second.privateKbId, 'different agent SOP'], [secondAlice.id, 'alice second collection'],
      [otherAlice.id, 'different organization private'],
    ]) await seed(kbId!, content!)

    const search = (scope = {}) => searchChunks(owner.agentId, vector, 20, scope).then(rows => rows.map(row => row.content).sort())
    expect(await search({ endUserId: 'alice', visibility: 'private' })).toEqual(['agent knowledge', 'alice private', 'alice second collection', 'shared policy'])
    expect(await search({ endUserId: 'bob', visibility: 'private' })).toEqual(['agent knowledge', 'bob private', 'shared policy'])
    expect(await search({ endUserId: 'alice', visibility: 'group' })).toEqual(['agent knowledge', 'shared policy'])
    expect(await search()).toEqual(['agent knowledge', 'shared policy'])
    const detail = await api('GET', `/agents/${owner.agentId}`, owner.key)
    expect(detail.data.knowledgeBases.map((kb: { id: string }) => kb.id)).toEqual([owner.privateKbId, shared.id])
  })
})

describe('customer document management', () => {
  it('lets operators file a receipt directly under an existing organization customer', async () => {
    const owner = await setup('organization-receipt')
    const other = await setup('other-receipt-business')
    const id = 'order customer-42'
    const path = '/users/' + encodeURIComponent(id) + '/knowledge-bases'
    const receipt = { name: ' Phone receipt ' }
    expect((await api('POST', path, owner.key, receipt)).status).toBe(404)
    expect((await api('POST', '/users/connect', owner.key, { userId: id })).status).toBe(200)
    expect((await api('POST', path, owner.key, { ...receipt, agentId: owner.agentId })).status).toBe(400)
    const created = await api('POST', path, owner.key, receipt)
    expect(created).toMatchObject({
      status: 201,
      data: { orgId: owner.orgId, name: 'Phone receipt', endUserId: id, agentId: null, isDefault: false },
    })
    const alice = token(owner.orgId, id)
    expect((await api('GET', path, alice)).status).toBe(403)
    expect((await api('POST', path, alice, receipt)).status).toBe(403)
    expect((await api('GET', path, other.key)).status).toBe(404)
    await api('POST', '/users/connect', other.key, { userId: id })
    expect((await api('GET', path, other.key)).data).toEqual([])
    const legacy = await customerKb(owner, id)
    expect((await api('GET', path + '?limit=1', owner.key)).data).toMatchObject([{ id: legacy.id }])
    expect((await api('GET', path + '?limit=1&offset=1', owner.key)).data).toMatchObject([created.data])
    const doc = await seed(created.data.id, 'Bought one mobile phone')
    const docPath = `/knowledge-bases/${created.data.id}/documents/${doc}`
    expect((await api('GET', docPath, alice)).data.chunks[0].content).toBe('Bought one mobile phone')
    expect((await api('GET', docPath, token(other.orgId, id))).status).toBe(404)
    expect((await searchChunks(owner.agentId, vector, 6, { endUserId: id })).map((row) => row.content)).toEqual([
      'Bought one mobile phone',
    ])
    expect(await searchChunks(other.agentId, vector, 6, { endUserId: id })).toEqual([])
    expect(await searchChunks(owner.agentId, vector, 6, { endUserId: id, visibility: 'group' })).toEqual([])
  })

  it('requires approval in the same agent KB before showing a learned answer through documents or search', async () => {
    const owner = await setup('publication-boundary')
    const { data: other } = await api('POST', '/agents', owner.key, { name: 'Other agent' })
    const [doc] = await db
      .insert(documents)
      .values({
        knowledgeBaseId: owner.privateKbId,
        name: 'FAQ',
        status: 'ready',
        source: 'learned',
      })
      .returning()
    await db
      .insert(chunks)
      .values({ documentId: doc!.id, knowledgeBaseId: owner.privateKbId, content: 'Reviewed FAQ', embedding: vector })
    const [candidate] = await db
      .insert(learnedAnswers)
      .values({
        agentId: other.agent.id,
        orgId: owner.orgId,
        status: 'approved',
        question: 'Raw',
        answer: 'Raw',
        promotedDocumentId: doc!.id,
        reviewedAt: new Date(),
        publishedQuestion: 'FAQ',
        publishedAnswer: 'Reviewed FAQ',
        embedding: vector,
      })
      .returning()
    const path = `/knowledge-bases/${owner.privateKbId}/documents`
    const customer = token(owner.orgId, 'alice')
    async function verify(allowed: boolean) {
      const hits = await searchChunks(owner.agentId, vector, 6, { endUserId: 'alice' })
      expect(hits).toHaveLength(allowed ? 1 : 0)
      expect((await api('GET', path, customer)).data).toHaveLength(allowed ? 1 : 0)
      expect((await api('GET', path + '/' + doc!.id, customer)).status).toBe(allowed ? 200 : 404)
    }
    await verify(false)
    await db
      .update(learnedAnswers)
      .set({ agentId: owner.agentId, status: 'publishing' })
      .where(eq(learnedAnswers.id, candidate!.id))
    await verify(false)
    await db.update(learnedAnswers).set({ status: 'approved' }).where(eq(learnedAnswers.id, candidate!.id))
    await verify(true)
    await db.update(learnedAnswers).set({ status: 'rejected' }).where(eq(learnedAnswers.id, candidate!.id))
    await verify(false)
  })

  it('keeps business files available to chat while restricting direct access to operators', async () => {
    const owner = await setup('customer-business-content')
    const customer = token(owner.orgId, 'alice')
    const { data: shared } = await api('POST', '/knowledge-bases', owner.key, { name: 'Shared policies' })
    for (const kbId of [shared.id, owner.privateKbId]) {
      const id = await seed(kbId, 'Internal operating manual')
      const path = `/knowledge-bases/${kbId}/documents`
      for (const [auth, scoped] of [
        [customer, undefined],
        [owner.key, customer],
      ] as const) {
        expect(await api('GET', path, auth, undefined, scoped)).toMatchObject({ status: 200, data: [] })
        expect((await api('GET', path + '/' + id, auth, undefined, scoped)).status).toBe(404)
      }
      expect((await api('GET', path + '/' + id, owner.key)).data.chunks[0].content).toBe('Internal operating manual')
    }
    const hits = await searchChunks(owner.agentId, vector, 6, { endUserId: 'alice', visibility: 'private' })
    expect(hits.map((hit) => hit.knowledgeBaseId).sort()).toEqual([shared.id, owner.privateKbId].sort())
  })

  it('supports scoped deep links, literal name search and stable paging of equally recent collections', async () => {
    const owner = await setup('operator-kb-lookup')
    const other = await setup('other-operator-kb-lookup')
    const own = await customerKb(owner, 'alice')
    const customer = token(owner.orgId, 'alice')
    const detail = '/knowledge-bases/' + own.id
    expect((await api('GET', detail, owner.key)).data).toMatchObject({
      id: own.id,
      endUserId: 'alice',
      agentId: owner.agentId,
    })
    expect((await api('GET', detail, other.key)).status).toBe(404)
    expect((await api('GET', detail, customer)).status).toBe(403)
    const path = '/knowledge-bases?search='
    expect((await api('GET', path + own.id.toUpperCase(), owner.key)).data).toMatchObject([{ id: own.id }])
    expect((await api('GET', path + own.id, other.key)).data).toEqual([])
    expect((await api('GET', path + 'x'.repeat(301), owner.key)).status).toBe(400)
    const names = ['Window %_ sale', 'window %_ support', 'window xx sales']
    const collections = await db
      .insert(knowledgeBases)
      .values(names.map((name) => ({ orgId: owner.orgId, name, createdAt: new Date(1_700_000_000_000) })))
      .returning()
    const search = path + encodeURIComponent('WINDOW %_')
    const first = await api('GET', search + '&limit=1', owner.key)
    const second = await api('GET', search + '&limit=1&offset=1', owner.key)
    expect([first.data[0].id, second.data[0].id]).toEqual(
      collections
        .slice(0, 2)
        .map((kb) => kb.id)
        .sort()
        .reverse(),
    )
    expect((await api('GET', search + '&limit=1&offset=2', owner.key)).data).toEqual([])
    expect((await api('GET', search, customer)).data).toEqual([])
  })

  it('rejects empty text and blank file uploads before reserving storage or enqueuing work', async () => {
    const owner = await setup('empty-upload')
    const path = `/knowledge-bases/${owner.privateKbId}/documents`
    for (const endpoint of [path, `/agents/${owner.agentId}/documents`]) {
      const result = await api('POST', endpoint, owner.key, { text: '  \n\t ' })
      expect(result.status).toBe(422)
      expect(result.data.error).toContain('No searchable text')
    }
    const form = new FormData()
    form.set('file', new File(['\n '], 'blank.txt', { type: 'text/plain' }))
    const response = await app.fetch(new Request(`http://localhost${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${owner.key}` }, body: form,
    }))
    expect(response.status).toBe(422)
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.privateKbId))).toEqual([])
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('binds creation and listing to a verified token and hides other customers', async () => {
    const owner = await setup('customer-api')
    const aliceToken = token(owner.orgId, 'alice')
    const bob = await customerKb(owner, 'bob')
    const own = await api('POST', `/agents/${owner.agentId}/customer-knowledge-bases`, owner.key, { name: 'my files' }, aliceToken)
    expect(own.status).toBe(201)
    expect(own.data).toMatchObject({ agentId: owner.agentId, endUserId: 'alice', isDefault: false })
    expect((await api('POST', `/agents/${owner.agentId}/customer-knowledge-bases`, owner.key, { name: 'forged', endUserId: 'bob' }, aliceToken)).status).toBe(403)
    expect((await api('POST', '/knowledge-bases', owner.key, { name: 'shared injection' }, aliceToken)).status).toBe(403)
    const list = await api('GET', '/knowledge-bases', owner.key, undefined, aliceToken)
    expect(list.data.map((kb: any) => kb.id)).toEqual([own.data.id])
    const agentList = await api('GET', `/agents/${owner.agentId}/knowledge-bases`, owner.key, undefined, aliceToken)
    expect(agentList.data.map((kb: any) => kb.id)).toContain(own.data.id)
    expect(agentList.data.map((kb: any) => kb.id)).not.toContain(bob.id)
    expect((await api('GET', `/agents/${owner.agentId}/customer-knowledge-bases?endUserId=bob`, owner.key, undefined, aliceToken)).status).toBe(403)
    expect((await api('GET', '/knowledge-bases', owner.key, undefined, `${aliceToken}corrupt`)).status).toBe(401)
    const stranger = await setup('token-other-tenant')
    expect((await api('GET', '/knowledge-bases', owner.key, undefined, token(stranger.orgId, 'alice'))).status).toBe(401)
  })

  it('authorizes upload, inspection and deletion before accessing customer content', async () => {
    const owner = await setup('customer-documents')
    const alice = await customerKb(owner, 'alice')
    const bob = await customerKb(owner, 'bob')
    const aliceToken = token(owner.orgId, 'alice')
    const secretId = await seed(bob.id, 'Bob account balance is confidential')
    for (const path of [`/knowledge-bases/${bob.id}/documents`, `/knowledge-bases/${bob.id}/documents/${secretId}`]) {
      expect((await api('GET', path, owner.key, undefined, aliceToken)).status).toBe(404)
    }
    expect((await api('POST', `/knowledge-bases/${bob.id}/documents`, owner.key, { text: 'overwrite another customer' }, aliceToken)).status).toBe(404)
    expect((await api('DELETE', `/knowledge-bases/${bob.id}/documents/${secretId}`, owner.key, undefined, aliceToken)).status).toBe(404)
    expect((await api('DELETE', `/knowledge-bases/${bob.id}`, owner.key, undefined, aliceToken)).status).toBe(404)
    expect((await api('POST', `/agents/${owner.agentId}/documents`, owner.key, { text: 'shared injection' }, aliceToken)).status).toBe(403)
    expect((await api('POST', `/knowledge-bases/${owner.privateKbId}/documents`, owner.key, { text: 'shared injection' }, aliceToken)).status).toBe(403)
    expect(mocks.enqueue).not.toHaveBeenCalled()

    const upload = await api('POST', `/knowledge-bases/${alice.id}/documents`, owner.key, { name: 'invoice', text: 'My private invoice' }, aliceToken)
    expect(upload.status).toBe(202)
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ knowledgeBaseId: alice.id, text: 'My private invoice' }))
    const pending = await api('GET', `/knowledge-bases/${alice.id}/documents/${upload.data.documentId}`, owner.key, undefined, aliceToken)
    expect(pending.data.document.status).toBe('processing')
    const ownId = await seed(alice.id, 'Alice private invoice')
    const inspected = await api('GET', `/knowledge-bases/${alice.id}/documents/${ownId}`, owner.key, undefined, aliceToken)
    expect(inspected.status).toBe(200)
    expect(inspected.data.chunks[0].content).toBe('Alice private invoice')
    expect((await api('DELETE', `/knowledge-bases/${alice.id}/documents/${ownId}`, owner.key, undefined, aliceToken)).status).toBe(200)
    expect((await api('DELETE', `/knowledge-bases/${alice.id}`, owner.key, undefined, aliceToken)).status).toBe(200)
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, alice.id))).toHaveLength(0)
    expect((await api('GET', `/knowledge-bases/${bob.id}/documents/${secretId}`, owner.key)).status).toBe(200)
  })
})

describe('customer knowledge database invariants and identity linking', () => {
  it('retains a customer collection after deleting the originating agent without making it shared', async () => {
    const owner = await setup('retained-private-files')
    const { data: support } = await api('POST', '/agents', owner.key, { name: 'Support' })
    const alice = await customerKb(owner, 'alice')
    const doc = await seed(alice.id, 'Customer phone receipt')
    await seed(owner.privateKbId, 'Old agent sales policy')
    await db.delete(agents).where(eq(agents.id, owner.agentId))
    const path = `/agents/${support.agent.id}/customer-knowledge-bases`
    const customer = token(owner.orgId, 'alice')
    expect((await api('GET', path, customer)).data).toMatchObject([{ id: alice.id, agentId: null, endUserId: 'alice' }])
    expect((await api('GET', `/knowledge-bases/${alice.id}/documents/${doc}`, customer)).status).toBe(200)
    expect(
      (await api('POST', `/agents/${support.agent.id}/knowledge-bases`, owner.key, { knowledgeBaseId: alice.id }))
        .status,
    ).toBe(400)
    const currentScope = { endUserId: 'alice' }
    expect(await resolveAgentKbIds(support.agent.id, currentScope)).toContain(alice.id)
    expect((await searchChunks(support.agent.id, vector, 6, currentScope)).map((row) => row.content)).toEqual([
      'Customer phone receipt',
    ])
    for (const scope of [{}, { endUserId: 'bob' }, { endUserId: 'alice', visibility: 'group' as const }]) {
      expect(await resolveAgentKbIds(support.agent.id, scope)).not.toContain(alice.id)
      expect(await searchChunks(support.agent.id, vector, 6, scope)).toEqual([])
    }
  })

  it('rejects missing/cross-tenant owners, cross-agent links and conversion to shared scope', async () => {
    const owner = await setup('customer-db-boundaries')
    const alice = await customerKb(owner, 'alice')
    const other = await setup('customer-db-other')
    const { data: second } = await api('POST', '/agents', owner.key, { name: 'second' })
    await expect(db.insert(knowledgeBases).values({ orgId: owner.orgId, name: 'ownerless customer', endUserId: 'absent' })).rejects.toThrow()
    await expect(db.insert(knowledgeBases).values({ orgId: owner.orgId, name: 'absent customer', agentId: owner.agentId, endUserId: 'absent' })).rejects.toThrow()
    await expect(db.insert(knowledgeBases).values({ orgId: owner.orgId, name: 'wrong agent tenant', agentId: other.agentId, endUserId: 'alice' })).rejects.toThrow()
    await expect(db.insert(knowledgeBases).values({ orgId: owner.orgId, name: 'default customer', agentId: owner.agentId, endUserId: 'alice', isDefault: true })).rejects.toThrow()
    await expect(db.insert(agentKnowledgeBases).values({ orgId: owner.orgId, agentId: second.agent.id, knowledgeBaseId: alice.id })).rejects.toThrow()
    await expect(db.update(knowledgeBases).set({ endUserId: null, agentId: null }).where(eq(knowledgeBases.id, alice.id))).rejects.toThrow()
    await expect(db.update(knowledgeBases).set({ agentId: second.agent.id }).where(eq(knowledgeBases.id, alice.id))).rejects.toThrow()
    const anotherAlice = await customerKb(owner, 'alice', 'second Alice collection')
    expect(anotherAlice.id).not.toBe(alice.id)
  })

  it('preserves private documents when a platform identity is merged into its canonical customer', async () => {
    const owner = await setup('customer-merge')
    await connectEndUser({ orgId: owner.orgId, userId: 'telegram:88', provider: 'telegram', externalUserId: '88' })
    const legacy = await customerKb(owner, 'telegram:88')
    const documentId = await seed(legacy.id, 'Customer uploaded receipt')
    const schedule = await createSchedule({ orgId: owner.orgId, agentId: owner.agentId, endUserId: 'telegram:88',
      title: 'Customer report', prompt: 'Summarize my account', timezone: 'UTC', runAt: new Date(Date.now() + 3600000) })
    const [run] = await db.insert(scheduledRuns).values({ scheduleId: schedule.id, scheduledFor: schedule.nextRunAt,
      responseText: 'A saved private report', status: 'generated' }).returning()
    const [tool] = await db.insert(apiTools).values({ orgId: owner.orgId, agentId: owner.agentId, name: 'check_account',
      description: 'Check this customer account', method: 'GET', url: 'https://api.example.com/account', parameters: { type: 'object', properties: {} } }).returning()
    const [action] = await db.insert(apiToolRuns).values({ orgId: owner.orgId, agentId: owner.agentId, endUserId: 'telegram:88', toolId: tool!.id,
      key: 'saved-action', argumentHash: 'saved-hash', status: 'completed', result: { ok: true, message: 'Saved outcome' } }).returning()
    await connectEndUser({ orgId: owner.orgId, userId: 'crm-123', provider: 'telegram', externalUserId: '88', mergeExisting: true })
    const [kb] = await db.select().from(knowledgeBases).where(eq(knowledgeBases.id, legacy.id))
    expect(kb?.endUserId).toBe('crm-123')
    expect((await db.select().from(scheduledWorkflows).where(eq(scheduledWorkflows.id, schedule.id)))[0]!.endUserId).toBe('crm-123')
    expect((await db.select().from(scheduledRuns).where(eq(scheduledRuns.id, run!.id)))[0]!.responseText).toBe('A saved private report')
    const [mergedAction] = await db.select().from(apiToolRuns).where(eq(apiToolRuns.id, action!.id))
    expect(mergedAction).toMatchObject({ endUserId: 'crm-123', status: 'completed', result: { ok: true, message: 'Saved outcome' } })
    expect(await db.select().from(documents).where(and(eq(documents.id, documentId), eq(documents.knowledgeBaseId, legacy.id)))).toHaveLength(1)
    expect((await searchChunks(owner.agentId, vector, 6, { endUserId: 'crm-123' })).map(row => row.content)).toContain('Customer uploaded receipt')
    expect(await searchChunks(owner.agentId, vector, 6, { endUserId: 'telegram:88' })).toHaveLength(0)
  })

  it('keeps identities and private data intact when action journals make a merge ambiguous', async () => {
    const owner = await setup('customer-merge-conflict')
    await connectEndUser({ orgId: owner.orgId, userId: 'telegram:99', provider: 'telegram', externalUserId: '99' })
    await connectEndUser({ orgId: owner.orgId, userId: 'crm-456' })
    const legacy = await customerKb(owner, 'telegram:99')
    const merge = () => connectEndUser({ orgId: owner.orgId, userId: 'crm-456', provider: 'telegram', externalUserId: '99', mergeExisting: true })
    const schedule = await createSchedule({ orgId: owner.orgId, agentId: owner.agentId, endUserId: 'telegram:99',
      title: 'In progress', prompt: 'A task waiting for its current response', timezone: 'UTC', runAt: new Date(Date.now() + 3600000) })
    await db.update(scheduledWorkflows).set({ leasedUntil: new Date(Date.now() + 60000), leaseToken: '00000000-0000-4000-8000-000000000001' }).where(eq(scheduledWorkflows.id, schedule.id))
    await expect(merge()).rejects.toMatchObject({ status: 409 })
    await db.update(scheduledWorkflows).set({ leasedUntil: null, leaseToken: null }).where(eq(scheduledWorkflows.id, schedule.id))
    const [tool] = await db.insert(apiTools).values({ orgId: owner.orgId, agentId: owner.agentId, name: 'account_lookup',
      description: 'Account lookup', method: 'GET', url: 'https://api.example.com/account', parameters: { type: 'object', properties: {} } }).returning()
    const [processing] = await db.insert(apiToolRuns).values({ orgId: owner.orgId, agentId: owner.agentId, endUserId: 'telegram:99',
      toolId: tool!.id, key: 'same-client-key', argumentHash: 'one', status: 'processing' }).returning()
    await expect(merge()).rejects.toMatchObject({ status: 409 })
    await db.update(apiToolRuns).set({ status: 'completed' }).where(eq(apiToolRuns.id, processing!.id))
    await db.insert(apiToolRuns).values({ orgId: owner.orgId, agentId: owner.agentId, endUserId: 'crm-456', toolId: tool!.id,
      key: 'same-client-key', argumentHash: 'two', status: 'completed' })
    await expect(merge()).rejects.toMatchObject({ status: 409 })
    expect((await db.select().from(knowledgeBases).where(eq(knowledgeBases.id, legacy.id)))[0]!.endUserId).toBe('telegram:99')
  })
})
