import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'

const mocks = vi.hoisted(() => ({ enqueue: vi.fn().mockResolvedValue(undefined), embed: vi.fn(async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0])) }))
vi.mock('../src/lib/queue', async original => ({ ...await original<typeof import('../src/lib/queue')>(), enqueueIngest: mocks.enqueue }))
vi.mock('../src/lib/embeddings', () => ({ EMBEDDING_DIM: 8, embed: mocks.embed, embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0] }))

import { app } from '../src/index'
import { db, sql } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import { chunks, documents, learnedAnswers } from '../src/db/schema'
import { ingestionJobs } from '../src/db/ingestion-schema'
import { createAndIngest } from '../src/routes/documents'
import { performIngest } from '../src/services/ingest'
import * as ingestService from '../src/services/ingest'
import { processPendingIngestionJob } from '../src/services/ingestion-jobs'
import { getUsageSnapshot, QuotaExceededError } from '../src/services/usage'
import { env } from '../src/env'
import { chunkText } from '../src/lib/chunk'

const originalLimits = { documents: env.ORG_MAX_DOCUMENTS, chars: env.ORG_MAX_STORED_CHARS, chunk: env.CHUNK_MAX_CHARS, overlap: env.CHUNK_OVERLAP_CHARS }
async function api(method: string, path: string, key: string, body?: unknown) {
  const response = await app.fetch(new Request(`http://localhost${path}`, { method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: response.status, data: await response.json().catch(() => null) as any }
}
async function setup(name: string) {
  const { data: org } = await api('POST', '/organizations', 'test-admin-token', { name })
  const { data: agent } = await api('POST', '/agents', org.apiKey, { name })
  return { orgId: org.id as string, key: org.apiKey as string, kbId: agent.privateKbId as string, agentId: agent.agent.id as string }
}
const stage = (owner: Awaited<ReturnType<typeof setup>>, text: string) => createAndIngest(owner.orgId, owner.kbId, 'accepted.txt', 'text', text, mocks.enqueue)
beforeAll(() => migrate())
beforeEach(() => { env.ORG_MAX_DOCUMENTS = 10; env.ORG_MAX_STORED_CHARS = 100; mocks.enqueue.mockClear(); mocks.embed.mockClear() })
afterEach(() => { env.ORG_MAX_DOCUMENTS = originalLimits.documents; env.ORG_MAX_STORED_CHARS = originalLimits.chars; env.CHUNK_MAX_CHARS = originalLimits.chunk; env.CHUNK_OVERLAP_CHARS = originalLimits.overlap; vi.restoreAllMocks() })
afterAll(() => sql.end({ timeout: 5 }))

describe('atomic organization storage reservations', () => {
  it('charges accepted source before indexing and rejects another pending upload with HTTP 429', async () => {
    const owner = await setup('storage-pending')
    const first = await api('POST', `/knowledge-bases/${owner.kbId}/documents`, owner.key, { text: 'a'.repeat(60) })
    expect(first.status).toBe(202)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ documents: 1, storedChars: 60, indexedChars: 0 })
    const second = await api('POST', `/knowledge-bases/${owner.kbId}/documents`, owner.key, { text: 'b'.repeat(60) })
    expect(second.status).toBe(429)
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))).toHaveLength(1)
    expect(mocks.enqueue).toHaveBeenCalledOnce()
    expect(mocks.embed).not.toHaveBeenCalled()
  })

  it('serializes competing uploads against the same character allowance', async () => {
    const owner = await setup('storage-concurrent-chars')
    const results = await Promise.allSettled([stage(owner, 'a'.repeat(60)), stage(owner, 'b'.repeat(60))])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const failure = results.find(result => result.status === 'rejected') as PromiseRejectedResult
    expect(failure.reason).toBeInstanceOf(QuotaExceededError)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ documents: 1, storedChars: 60 })
  })

  it('serializes competing uploads against the document cap', async () => {
    env.ORG_MAX_DOCUMENTS = 1
    const owner = await setup('storage-concurrent-documents')
    const results = await Promise.allSettled([stage(owner, 'a'), stage(owner, 'b')])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect((await getUsageSnapshot(owner.orgId)).usage.documents).toBe(1)
  })

  it('releases an abandoned source reservation when its document is deleted', async () => {
    const owner = await setup('storage-delete-release')
    const document = await stage(owner, 'a'.repeat(60))
    await expect(stage(owner, 'b'.repeat(60))).rejects.toBeInstanceOf(QuotaExceededError)
    expect((await api('DELETE', `/knowledge-bases/${owner.kbId}/documents/${document.id}`, owner.key)).status).toBe(200)
    expect(await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, document.id))).toHaveLength(0)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ documents: 0, storedChars: 0 })
    expect((await stage(owner, 'b'.repeat(60))).id).not.toBe(document.id)
  })

  it('reserves overlapping chunk storage before dispatching embedding work', async () => {
    env.CHUNK_MAX_CHARS = 10; env.CHUNK_OVERLAP_CHARS = 4
    const owner = await setup('storage-overlap')
    const source = 'abcdefghijklmnopqrstuvwxyz'
    const indexed = chunkText(source).reduce((total, chunk) => total + chunk.length, 0)
    expect(indexed).toBeGreaterThan(source.length)
    env.ORG_MAX_STORED_CHARS = indexed - 1
    await expect(stage(owner, source)).rejects.toBeInstanceOf(QuotaExceededError)
    expect(mocks.enqueue).not.toHaveBeenCalled()
    env.ORG_MAX_STORED_CHARS = indexed
    const document = await stage(owner, source)
    expect((await getUsageSnapshot(owner.orgId)).usage.storedChars).toBe(indexed)
    await processPendingIngestionJob(document.id)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ storedChars: indexed, indexedChars: indexed })
  })

  it('retains source allowance after indexing until fenced source cleanup commits', async () => {
    const owner = await setup('storage-source-cleanup')
    const source = ' '.repeat(30) + 'x' + ' '.repeat(30)
    const document = await stage(owner, source)
    await performIngest(document.id, owner.kbId, source)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ storedChars: source.length, indexedChars: 1 })
    expect((await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, document.id)))[0]!.sourceText).not.toBeNull()
    await expect(stage(owner, 'b'.repeat(40))).rejects.toBeInstanceOf(QuotaExceededError)
    await processPendingIngestionJob(document.id)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ storedChars: 1, indexedChars: 1 })
    await expect(stage(owner, 'b'.repeat(40))).resolves.toMatchObject({ status: 'processing' })
  })

  it('checks final indexing allowance for legacy documents and never recounts its own reservation', async () => {
    const owner = await setup('storage-final-reconciliation')
    const accepted = await stage(owner, 'a'.repeat(80))
    const [legacy] = await db.insert(documents).values({ knowledgeBaseId: owner.kbId, name: 'legacy input', source: 'text' }).returning()
    await expect(performIngest(legacy!.id, owner.kbId, 'b'.repeat(30))).rejects.toBeInstanceOf(QuotaExceededError)
    expect(await db.select().from(chunks).where(eq(chunks.documentId, legacy!.id))).toHaveLength(0)
    await db.delete(documents).where(eq(documents.id, accepted.id))
    await performIngest(legacy!.id, owner.kbId, 'b'.repeat(30))
    await performIngest(legacy!.id, owner.kbId, 'b'.repeat(30))
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ documents: 1, storedChars: 30, indexedChars: 30 })
  })

  it('does not release source allowance when a worker loses its claim before cleanup', async () => {
    const owner = await setup('storage-lost-cleanup-claim')
    const source = ' '.repeat(30) + 'x' + ' '.repeat(30)
    const document = await stage(owner, source)
    const realIngest = performIngest
    vi.spyOn(ingestService, 'performIngest').mockImplementationOnce(async (...args) => {
      await realIngest(...args)
      // Simulate another process recovering ownership between the chunk commit
      // and this worker's attempted source cleanup.
      await sql`UPDATE ingestion_jobs SET lease_token = gen_random_uuid(), leased_until = now() + interval '1 minute'
        WHERE document_id = ${document.id}`
    })
    await processPendingIngestionJob(document.id)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ storedChars: source.length, indexedChars: 1 })
    expect((await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, document.id)))[0]!.sourceText).not.toBeNull()
    await sql`UPDATE ingestion_jobs SET leased_until = now() - interval '1 minute' WHERE document_id = ${document.id}`
    await processPendingIngestionJob(document.id)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ storedChars: 1, indexedChars: 1 })
  })

  it('reserves reviewed publications before queuing them and leaves rejected approvals unchanged', async () => {
    const owner = await setup('storage-reviewed-publication')
    const accepted = await stage(owner, 'a'.repeat(60))
    const [candidate] = await db.insert(learnedAnswers).values({ orgId: owner.orgId, agentId: owner.agentId,
      question: 'q', answer: 'unreviewed', embedding: [1, 0, 0, 0, 0, 0, 0, 0] }).returning()
    const path = `/agents/${owner.agentId}/learned-answers/${candidate!.id}/approve`
    const review = { question: 'q', answer: 'b'.repeat(60), confirmShared: true }
    expect((await api('POST', path, owner.key, review)).status).toBe(429)
    expect((await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, candidate!.id)))[0]).toMatchObject({ status: 'pending', promotedDocumentId: null })
    await db.delete(documents).where(eq(documents.id, accepted.id))
    expect((await api('POST', path, owner.key, review)).status).toBe(202)
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ documents: 1, storedChars: 'Q: q\nA: '.length + 60, indexedChars: 0 })
  })

  it('counts legacy zero-reservation chunks with JavaScript-compatible Unicode lengths', async () => {
    const owner = await setup('storage-legacy-unicode')
    const content = '🕌 أبواب'
    const [legacy] = await db.insert(documents).values({ knowledgeBaseId: owner.kbId, name: 'legacy Unicode', source: 'text', status: 'ready' }).returning()
    await db.insert(chunks).values({ knowledgeBaseId: owner.kbId, documentId: legacy!.id, content, embedding: [1, 0, 0, 0, 0, 0, 0, 0] })
    expect((await getUsageSnapshot(owner.orgId)).usage).toMatchObject({ storedChars: content.length, indexedChars: content.length })
    env.ORG_MAX_STORED_CHARS = content.length + 2
    await expect(stage(owner, 'new')).rejects.toBeInstanceOf(QuotaExceededError)
  })
})
