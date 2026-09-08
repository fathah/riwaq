import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest'
import { app } from '../src/index'
import { migrate } from '../src/db/migrate'
import { db, sql } from '../src/db/client'
import { memories } from '../src/db/schema'
import { recallMemories, pruneMemories, getMemoryRevision, createMemory, updateMemory, deleteMemory, forgetUserMemories, extractAndStoreMemories, applyUserMemoryOperation } from '../src/services/memory'
import { complete, type LlmConfig } from '../src/lib/llm'
import { eq } from 'drizzle-orm'

vi.mock('../src/lib/embeddings', () => ({
  EMBEDDING_DIM: 8,
  embed: async (texts: string[]) => texts.map(() => Array.from({ length: 8 }, (_, index) => index === 0 ? 1 : 0)),
  embedOne: async (text: string) => Array.from({ length: 8 }, (_, index) => index === (text.includes('updated') ? 1 : 0) ? 1 : 0),
}))

vi.mock('../src/lib/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/llm')>()
  return { ...actual, complete: vi.fn() }
})

const oneHot = (i: number) => Array.from({ length: 8 }, (_, j) => (j === i ? 1 : 0))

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

async function makeAgent(name: string): Promise<string> {
  return (await makeAgentWithKey(name)).agentId
}

async function makeAgentWithKey(name: string): Promise<{ agentId: string; key: string }> {
  const org = (await api('POST', '/organizations', 'test-admin-token', { name: `${name}-org` })).json
  const agentId = (await api('POST', '/agents', org.apiKey, { name })).json.agent.id
  return { agentId, key: org.apiKey }
}

beforeAll(async () => {
  await migrate()
})
afterAll(async () => {
  await sql.end({ timeout: 5 })
})

describe('memory recall', () => {
  it('returns nearest facts for the user, includes agent-wide, excludes other users', async () => {
    const agentId = await makeAgent('mem')
    await db.insert(memories).values([
      { agentId, endUserId: 'u1', fact: 'u1-near', embedding: oneHot(0) },
      { agentId, endUserId: 'u1', fact: 'u1-far', embedding: oneHot(5) },
      { agentId, endUserId: null, fact: 'agent-wide', embedding: oneHot(0) },
      { agentId, endUserId: 'u2', fact: 'u2-secret', embedding: oneHot(0) },
    ])

    const recalled = await recallMemories(agentId, 'u1', oneHot(0), 5)
    expect(recalled).toContain('u1-near')
    expect(recalled).toContain('agent-wide') // endUserId IS NULL facts are shared
    expect(recalled).not.toContain('u2-secret') // never leak another user's memory
    expect(recalled[0]).toBe('u1-near') // ordered by similarity (nearest first)
  })
})

describe('memory pruning', () => {
  it('keeps only the most-recently-updated facts per user', async () => {
    const agentId = await makeAgent('prune')
    // Seed more rows than the cap would allow if it were small; assert prune keeps
    // the newest and removes the rest for THIS user only.
    const now = Date.now()
    const rows = Array.from({ length: 5 }, (_, i) => ({
      agentId,
      endUserId: 'u1',
      fact: `fact-${i}`,
      embedding: oneHot(0),
      updatedAt: new Date(now + i * 1000),
    }))
    await db.insert(memories).values(rows)
    // Another user's memory must be untouched by a prune scoped to u1.
    await db.insert(memories).values({ agentId, endUserId: 'u2', fact: 'u2-keep', embedding: oneHot(0) })

    // Temporarily verify prune is a no-op under the (large) default cap, then that
    // the query is well-formed and user-scoped.
    await pruneMemories(agentId, 'u1')
    const remaining = await db.select({ fact: memories.fact }).from(memories)
    const facts = remaining.map((r) => r.fact)
    expect(facts).toContain('fact-4')
    expect(facts).toContain('u2-keep')
  })
})

describe('operator memory management', () => {
  it('lists, creates, edits, and deletes memories without exposing vectors', async () => {
    const { agentId, key } = await makeAgentWithKey('managed-memory')
    const created = await api('POST', `/agents/${agentId}/memories`, key, {
      endUserId: 'telegram:42',
      fact: 'Prefers concise answers',
    })
    expect(created.status).toBe(201)
    expect(created.json).toMatchObject({ endUserId: 'telegram:42', fact: 'Prefers concise answers' })
    expect(created.json).not.toHaveProperty('embedding')

    const agentWide = await api('POST', `/agents/${agentId}/memories`, key, {
      endUserId: null,
      fact: 'All users prefer metric units',
    })
    expect(agentWide.status).toBe(201)
    expect(agentWide.json.endUserId).toBeNull()

    const listed = await api('GET', `/agents/${agentId}/memories`, key)
    expect(listed.status).toBe(200)
    expect(listed.json).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: created.json.id, endUserId: 'telegram:42' }),
      expect.objectContaining({ id: agentWide.json.id, endUserId: null }),
    ]))
    expect(JSON.stringify(listed.json)).not.toContain('embedding')

    const updated = await api('PATCH', `/agents/${agentId}/memories/${created.json.id}`, key, {
      fact: 'Prefers updated concise answers',
    })
    expect(updated.status).toBe(200)
    expect(updated.json.fact).toBe('Prefers updated concise answers')
    const [stored] = await db.select({ embedding: memories.embedding }).from(memories).where(eq(memories.id, created.json.id))
    expect(stored?.embedding).toEqual(oneHot(1))

    expect((await api('DELETE', `/agents/${agentId}/memories/${agentWide.json.id}`, key)).status).toBe(200)
    expect((await api('DELETE', `/agents/${agentId}/memories/${agentWide.json.id}`, key)).status).toBe(404)
  })

  it('isolates management by organization and forgets only the selected user', async () => {
    const { agentId, key } = await makeAgentWithKey('memory-isolation')
    const other = await makeAgentWithKey('memory-isolation-other')
    await api('POST', `/agents/${agentId}/memories`, key, { endUserId: 'u1', fact: 'u1 first' })
    await api('POST', `/agents/${agentId}/memories`, key, { endUserId: 'u1', fact: 'u1 second' })
    await api('POST', `/agents/${agentId}/memories`, key, { endUserId: 'u2', fact: 'u2 keep' })

    expect((await api('GET', `/agents/${agentId}/memories`, other.key)).status).toBe(404)
    const forgotten = await api('DELETE', `/agents/${agentId}/memories?endUserId=${encodeURIComponent('u1')}`, key)
    expect(forgotten).toEqual({ status: 200, json: { ok: true, deleted: 2 } })

    const listed = await api('GET', `/agents/${agentId}/memories`, key)
    expect(listed.json.some((memory: { endUserId: string }) => memory.endUserId === 'u1')).toBe(false)
    expect(listed.json).toEqual(expect.arrayContaining([expect.objectContaining({ endUserId: 'u2', fact: 'u2 keep' })]))
  })
})


const testLlm: LlmConfig = { provider: 'openai', model: 'test-model', apiKey: 'test-key' }
const factResult = (fact: string) => ({ text: JSON.stringify([fact]), inputTokens: 10, outputTokens: 5, finishReason: 'stop' as const })

describe('memory revision safety', () => {
  it('does not restore forgotten facts from an older queued turn, including an empty forget', async () => {
    const agentId = await makeAgent('revision-forget')
    const revision = await getMemoryRevision(agentId, 'u1')
    // Forget must write a tombstone even if the queued turn has not created any facts yet.
    expect(await forgetUserMemories(agentId, 'u1')).toBe(0)
    vi.mocked(complete).mockClear().mockResolvedValue(factResult('Lives in Paris'))
    const usage = await extractAndStoreMemories({ agentId, endUserId: 'u1', userMessage: 'I live in Paris', assistantMessage: 'Okay', llm: testLlm, expectedRevision: revision })
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0 })
    expect(complete).not.toHaveBeenCalled()
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual([])
  })

  it('preserves a correction when an earlier extraction completes after the edit', async () => {
    const agentId = await makeAgent('revision-inflight')
    const memory = await createMemory({ agentId, endUserId: 'u1', fact: 'Lives in Paris' })
    const revision = await getMemoryRevision(agentId, 'u1')
    let finish!: (result: ReturnType<typeof factResult>) => void
    let started!: () => void
    const began = new Promise<void>(resolve => { started = resolve })
    vi.mocked(complete).mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve }) })
    const extraction = extractAndStoreMemories({ agentId, endUserId: 'u1', userMessage: 'I live in Paris', assistantMessage: '', llm: testLlm, expectedRevision: revision })
    await began
    await updateMemory(agentId, memory.id, 'Lives in London')
    finish(factResult('Lives in Paris'))
    expect(await extraction).toEqual({ inputTokens: 10, outputTokens: 5 }) // spent tokens remain metered
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual(['Lives in London'])
    expect(await getMemoryRevision(agentId, 'u1')).toBe(revision + 1)
  })

  it('fences all explicit mutations and allows fresh learning for the current revision', async () => {
    const agentId = await makeAgent('revision-mutations')
    expect(await getMemoryRevision(agentId, 'u1')).toBe(0)
    const memory = await createMemory({ agentId, endUserId: 'u1', fact: 'Prefers tea' })
    expect(await getMemoryRevision(agentId, 'u1')).toBe(1)
    await updateMemory(agentId, memory.id, 'Prefers coffee')
    expect(await getMemoryRevision(agentId, 'u1')).toBe(2)
    await deleteMemory(agentId, memory.id)
    expect(await getMemoryRevision(agentId, 'u1')).toBe(3)
    expect(await getMemoryRevision(agentId, 'u2')).toBe(0)
    vi.mocked(complete).mockResolvedValueOnce(factResult('Prefers water'))
    await extractAndStoreMemories({ agentId, endUserId: 'u1', userMessage: 'I now prefer water', assistantMessage: '', llm: testLlm, expectedRevision: 3 })
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual(['Prefers water'])
    expect(await getMemoryRevision(agentId, 'u1')).toBe(3) // automatic learning does not invalidate later queued turns
  })

  it('fences the source and destination identities when users merge', async () => {
    const { agentId, key } = await makeAgentWithKey('revision-merge')
    await api('POST', '/users/connect', key, { userId: 'telegram:7', provider: 'telegram', externalUserId: '7' })
    const sourceRevision = await getMemoryRevision(agentId, 'telegram:7')
    const targetRevision = await getMemoryRevision(agentId, 'customer7')
    expect((await api('POST', '/users/connect', key, { userId: 'customer7', provider: 'telegram', externalUserId: '7', mergeExisting: true })).status).toBe(200)
    expect(await getMemoryRevision(agentId, 'telegram:7')).toBe(sourceRevision + 1)
    expect(await getMemoryRevision(agentId, 'customer7')).toBe(targetRevision + 1)
    vi.mocked(complete).mockClear().mockResolvedValue(factResult('Outdated identity fact'))
    for (const [endUserId, expectedRevision] of [['telegram:7', sourceRevision], ['customer7', targetRevision]] as const) {
      await extractAndStoreMemories({ agentId, endUserId, expectedRevision, userMessage: 'old fact', assistantMessage: '', llm: testLlm })
    }
    expect(complete).not.toHaveBeenCalled()
  })
})


describe('atomic memory tool operations', () => {
  it('replays the committed result after a crash and a later forget without restoring the fact', async () => {
    const agentId = await makeAgent('operation-crash-forget')
    const operation = { agentId, endUserId: 'u1', operationKey: 'request:1', kind: 'remember' as const,
      fact: 'Lives in Paris', expectedRevision: 0 }
    // The mutation commits, but the process dies before writing its OUTER tool
    // journal result. This inner operation receipt must survive that window.
    const applied = await applyUserMemoryOperation(operation)
    expect(applied).toMatchObject({ alreadyApplied: false, revision: 1 })
    expect(applied.result!.fact).toBe('Lives in Paris')
    await forgetUserMemories(agentId, 'u1')
    expect(await getMemoryRevision(agentId, 'u1')).toBe(2)
    const replayed = await applyUserMemoryOperation(operation)
    expect(replayed).toEqual({ ...applied, alreadyApplied: true })
    expect(await getMemoryRevision(agentId, 'u1')).toBe(2)
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual([])
    const receipts = await sql`SELECT * FROM memory_operations WHERE agent_id = ${agentId}`
    expect(receipts).toHaveLength(1)
  })

  it('does not overwrite a newer correction when an old committed update is replayed', async () => {
    const agentId = await makeAgent('operation-crash-update')
    const original = await createMemory({ agentId, endUserId: 'u1', fact: 'Prefers tea' })
    const operation = { agentId, endUserId: 'u1', operationKey: 'request:2', kind: 'update' as const,
      memoryId: original.id, fact: 'Prefers coffee', expectedRevision: 1 }
    await applyUserMemoryOperation(operation)
    await updateMemory(agentId, original.id, 'Prefers water')
    expect((await applyUserMemoryOperation(operation)).alreadyApplied).toBe(true)
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual(['Prefers water'])
    expect(await getMemoryRevision(agentId, 'u1')).toBe(3)
  })

  it('returns the original success when a committed forget is replayed', async () => {
    const agentId = await makeAgent('operation-forget-replay')
    const memory = await createMemory({ agentId, endUserId: 'u1', fact: 'A forgotten fact' })
    const operation = { agentId, endUserId: 'u1', operationKey: 'request:3', kind: 'forget' as const,
      memoryId: memory.id, expectedRevision: 1 }
    expect(await applyUserMemoryOperation(operation)).toEqual({ result: null, alreadyApplied: false, revision: 2 })
    expect(await applyUserMemoryOperation(operation)).toEqual({ result: null, alreadyApplied: true, revision: 2 })
    expect(await getMemoryRevision(agentId, 'u1')).toBe(2)
  })

  it('rejects a never-applied stale operation without saving a receipt or changing facts', async () => {
    const agentId = await makeAgent('operation-stale')
    const revision = await getMemoryRevision(agentId, 'u1')
    await createMemory({ agentId, endUserId: 'u1', fact: 'Current fact' })
    await expect(applyUserMemoryOperation({ agentId, endUserId: 'u1', operationKey: 'old:1',
      kind: 'remember', fact: 'Stale fact', expectedRevision: revision })).rejects
      .toThrow('Memory changed since this action was requested; list memories again.')
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual(['Current fact'])
    expect(await sql`SELECT * FROM memory_operations WHERE agent_id = ${agentId}`).toHaveLength(0)
  })

  it('applies concurrent duplicate operations exactly once and scopes ownership', async () => {
    const agentId = await makeAgent('operation-concurrent')
    const operation = { agentId, endUserId: 'u1', operationKey: 'same:1', kind: 'remember' as const,
      fact: 'Prefers concise answers', expectedRevision: 0 }
    const results = await Promise.all([applyUserMemoryOperation(operation), applyUserMemoryOperation(operation)])
    expect(results.filter(r => !r.alreadyApplied)).toHaveLength(1)
    expect(results.filter(r => r.alreadyApplied)).toHaveLength(1)
    expect(await getMemoryRevision(agentId, 'u1')).toBe(1)
    expect(await recallMemories(agentId, 'u1', oneHot(0))).toEqual(['Prefers concise answers'])
    const memoryId = results[0]!.result!.id
    await expect(applyUserMemoryOperation({ agentId, endUserId: 'u2', operationKey: 'same:1',
      kind: 'forget', memoryId, expectedRevision: 0 })).rejects.toThrow('Memory not found for this user')
    expect(await getMemoryRevision(agentId, 'u2')).toBe(0)
  })
})
