import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import { inArray } from 'drizzle-orm'
import { app } from '../src/index'
import { env } from '../src/env'
import { migrate } from '../src/db/migrate'
import { db, sql } from '../src/db/client'
import { documents, chunks, organizations } from '../src/db/schema'
import { searchChunks } from '../src/services/retrieve'

// 8-dim vectors (EMBEDDING_DIM=8 in the test env). One-hot vectors are unit-norm,
// so cosine similarity is 1 for identical and 0 for orthogonal.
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

async function seedChunk(kbId: string, embedding: number[], content: string) {
  const [doc] = await db
    .insert(documents)
    .values({ knowledgeBaseId: kbId, name: 'doc', source: 'text', status: 'ready' })
    .returning({ id: documents.id })
  await db.insert(chunks).values({ documentId: doc!.id, knowledgeBaseId: kbId, content, embedding })
}

beforeAll(async () => {
  await migrate()
})
afterAll(async () => {
  await sql.end({ timeout: 5 })
})

describe('retrieval', () => {
  it('finds the permitted SOP and policy even when other tenants dominate a narrow ANN window', async () => {
    const org = (await api('POST', '/organizations', 'test-admin-token', { name: 'narrow-ann' })).json
    const other = (await api('POST', '/organizations', 'test-admin-token', { name: 'ann-noise' })).json
    const prior = env.RETRIEVAL_HNSW_EF_SEARCH
    try {
      const sales = (await api('POST', '/agents', org.apiKey, { name: 'Sales' })).json
      const support = (await api('POST', '/agents', org.apiKey, { name: 'Support' })).json
      const shared = (await api('POST', '/knowledge-bases', org.apiKey, { name: 'Company policy' })).json
      const unrelated = (await api('POST', '/knowledge-bases', other.apiKey, { name: 'Other company policy' })).json
      for (const kbId of [unrelated.id, support.privateKbId]) {
        const [doc] = await db
          .insert(documents)
          .values({ knowledgeBaseId: kbId, name: 'Noise', status: 'ready' })
          .returning()
        await db.insert(chunks).values(
          Array.from({ length: 128 }, () => ({
            documentId: doc!.id,
            knowledgeBaseId: kbId,
            content: 'Inaccessible match',
            embedding: oneHot(0),
          })),
        )
      }
      await seedChunk(sales.privateKbId, [0.8, 0.2, 0, 0, 0, 0, 0, 0], 'Sales SOP')
      await seedChunk(shared.id, [0.7, 0.3, 0, 0, 0, 0, 0, 0], 'Organization policy')
      env.RETRIEVAL_HNSW_EF_SEARCH = 1
      const hits = await searchChunks(sales.agent.id, oneHot(0), 6)
      expect(hits.map((hit) => hit.content)).toEqual(['Sales SOP', 'Organization policy'])
    } finally {
      env.RETRIEVAL_HNSW_EF_SEARCH = prior
      await db.delete(organizations).where(inArray(organizations.id, [org.id, other.id]))
    }
  })

  it('returns chunks ordered by similarity, drops sub-threshold, and stays within the agent’s KB set', async () => {
    const org = (await api('POST', '/organizations', 'test-admin-token', { name: 'retrieval-org' })).json
    const agentA = (await api('POST', '/agents', org.apiKey, { name: 'a' })).json
    const agentB = (await api('POST', '/agents', org.apiKey, { name: 'b' })).json

    const query = oneHot(0)
    // KB A: one on-topic chunk (sim 1) and one orthogonal chunk (sim 0, below the
    // 0.2 default floor → must be dropped).
    await seedChunk(agentA.privateKbId, oneHot(0), 'relevant-A')
    await seedChunk(agentA.privateKbId, oneHot(3), 'irrelevant-A')
    // KB B belongs to another agent; an on-topic chunk there must NOT leak into A.
    await seedChunk(agentB.privateKbId, oneHot(0), 'relevant-B')
    // Shared organization knowledge is readable immediately, without a hidden
    // per-agent linking step.
    const shared = (await api('POST', '/knowledge-bases', org.apiKey, { name: 'company policy' })).json
    await seedChunk(shared.id, [0.9, 0.1, 0, 0, 0, 0, 0, 0], 'shared-A')

    // A shared KB from another organization must still never cross the tenant boundary.
    const otherOrg = (await api('POST', '/organizations', 'test-admin-token', { name: 'other-retrieval-org' })).json
    const otherShared = (await api('POST', '/knowledge-bases', otherOrg.apiKey, { name: 'other policy' })).json
    await seedChunk(otherShared.id, oneHot(0), 'shared-other-org')

    const hits = await searchChunks(agentA.agent.id, query, 6)
    const contents = hits.map((h) => h.content)

    expect(contents).toContain('relevant-A')
    expect(contents).toContain('shared-A')
    expect(contents).not.toContain('irrelevant-A') // dropped by RETRIEVAL_MIN_SIMILARITY
    expect(contents).not.toContain('relevant-B') // KB scoping: not in agent A's set
    expect(contents).not.toContain('shared-other-org')
    // Top hit is the exact match.
    expect(hits[0]!.content).toBe('relevant-A')
    expect(hits[0]!.similarity).toBeGreaterThan(0.99)
  })

  it('returns nothing for an agent with no linked chunks', async () => {
    const org = (await api('POST', '/organizations', 'test-admin-token', { name: 'empty-org' })).json
    const agent = (await api('POST', '/agents', org.apiKey, { name: 'empty' })).json
    expect(await searchChunks(agent.agent.id, oneHot(0), 6)).toEqual([])
  })
})
