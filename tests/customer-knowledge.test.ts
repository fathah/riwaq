import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'

const mocks = vi.hoisted(() => ({ enqueue: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../src/lib/queue', async original => ({
  ...await original<typeof import('../src/lib/queue')>(), enqueueIngest: mocks.enqueue,
}))

import { app } from '../src/index'
import { db, sql } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import { agentKnowledgeBases, chunks, documents, knowledgeBases } from '../src/db/schema'
import { searchChunks } from '../src/services/retrieve'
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
    const secondAlice = await customerKb(secondOwner, 'alice', 'another agent private data')
    const otherOrg = await setup('customer-other-org')
    const otherAlice = await customerKb(otherOrg, 'alice')
    for (const [kbId, content] of [
      [owner.privateKbId, 'agent knowledge'], [shared.id, 'shared policy'],
      [alice.id, 'alice private'], [bob.id, 'bob private'],
      [secondAlice.id, 'different agent private'], [otherAlice.id, 'different organization private'],
    ]) await seed(kbId!, content!)

    const search = (scope = {}) => searchChunks(owner.agentId, vector, 20, scope).then(rows => rows.map(row => row.content).sort())
    expect(await search({ endUserId: 'alice', visibility: 'private' })).toEqual(['agent knowledge', 'alice private', 'shared policy'])
    expect(await search({ endUserId: 'bob', visibility: 'private' })).toEqual(['agent knowledge', 'bob private', 'shared policy'])
    expect(await search({ endUserId: 'alice', visibility: 'group' })).toEqual(['agent knowledge', 'shared policy'])
    expect(await search()).toEqual(['agent knowledge', 'shared policy'])
    const detail = await api('GET', `/agents/${owner.agentId}`, owner.key)
    expect(detail.data.knowledgeBases.map((kb: { id: string }) => kb.id)).toEqual([owner.privateKbId, shared.id])
  })
})

describe('customer document management', () => {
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
  it('rejects missing/cross-tenant owners, cross-agent links and conversion to shared scope', async () => {
    const owner = await setup('customer-db-boundaries')
    const alice = await customerKb(owner, 'alice')
    const other = await setup('customer-db-other')
    const { data: second } = await api('POST', '/agents', owner.key, { name: 'second' })
    await expect(db.insert(knowledgeBases).values({ orgId: owner.orgId, name: 'ownerless customer', endUserId: 'alice' })).rejects.toThrow()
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
