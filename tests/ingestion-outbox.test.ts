import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'

const mocks = vi.hoisted(() => ({ perform: vi.fn(), real: undefined as undefined | ((...args: any[]) => Promise<void>) }))
vi.mock('../src/lib/embeddings', () => ({ EMBEDDING_DIM: 8,
  embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]),
  embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0],
}))
vi.mock('../src/services/ingest', async original => {
  const actual = await original<typeof import('../src/services/ingest')>()
  mocks.real = actual.performIngest
  return { ...actual, performIngest: mocks.perform }
})

import { app } from '../src/index'
import { migrate } from '../src/db/migrate'
import { db, sql } from '../src/db/client'
import { chunks, documents, knowledgeBases } from '../src/db/schema'
import { ingestionJobs } from '../src/db/ingestion-schema'
import { createAndIngest, IngestQueueUnavailable } from '../src/routes/documents'
import { processPendingIngestionJob, processQueuedIngestion } from '../src/services/ingestion-jobs'
import { recoverStuckIngestions } from '../src/services/ingest'
import { decryptSecret } from '../src/lib/crypto'
import { signEndUserToken } from '../src/lib/end-user-token'

async function api(method: string, path: string, key: string, body?: unknown, token?: string) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(token ? { 'x-end-user-token': token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: response.status, data: await response.json().catch(() => null) as any }
}
async function setup(name: string) {
  const { data: org } = await api('POST', '/organizations', 'test-admin-token', { name })
  const { data: agent } = await api('POST', '/agents', org.apiKey, { name })
  return { orgId: org.id as string, key: org.apiKey as string, kbId: agent.privateKbId as string }
}
async function stage(owner: Awaited<ReturnType<typeof setup>>, text = 'Durable accepted source') {
  return createAndIngest(owner.orgId, owner.kbId, 'durable.txt', 'text', text, async () => {})
}
async function job(documentId: string) { return (await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, documentId)))[0]! }
beforeAll(() => migrate())
beforeEach(() => { mocks.perform.mockReset(); mocks.perform.mockImplementation(mocks.real!) })
afterAll(() => sql.end({ timeout: 5 }))

describe('PostgreSQL ingestion outbox', () => {
  it('stops empty legacy uploads without reporting a searchable document', async () => {
    const owner = await setup('empty-legacy')
    const [legacy] = await db.insert(documents).values({ knowledgeBaseId: owner.kbId, name: 'blank scan', source: 'file' }).returning()
    await processQueuedIngestion({ documentId: legacy!.id, knowledgeBaseId: owner.kbId, text: ' \n\t' })
    const saved = await job(legacy!.id)
    expect(saved.lastError).toContain('No searchable text')
    expect(await processPendingIngestionJob(legacy!.id)).toBe(false)
    expect((await db.select().from(documents).where(eq(documents.id, legacy!.id)))[0]!.status).toBe('error')
    expect(await db.select().from(chunks).where(eq(chunks.documentId, legacy!.id))).toEqual([])
  })

  it('retains encrypted source after queue submission failure and indexes without Redis after restart', async () => {
    const owner = await setup('ingestion-durable')
    const privateSource = 'A customer private invoice accepted before a Redis outage'
    let documentId = ''
    try {
      await createAndIngest(owner.orgId, owner.kbId, 'invoice.txt', 'text', privateSource, async () => { throw new Error('Queue unavailable') })
      throw new Error('Expected queue failure')
    } catch (error) {
      expect(error).toBeInstanceOf(IngestQueueUnavailable)
      documentId = (error as IngestQueueUnavailable).documentId
    }
    const saved = await job(documentId)
    expect(saved.sourceText).not.toContain(privateSource)
    expect(JSON.parse(decryptSecret(saved.sourceText!, saved.sourceEncrypted))).toBe(privateSource)
    expect(saved.completedAt).toBeNull()
    expect((await db.select().from(documents).where(eq(documents.id, documentId)))[0]!.status).toBe('error')

    // No queue state is consulted: a newly started outbox worker has all input.
    expect(await processPendingIngestionJob(documentId)).toBe(true)
    expect((await db.select().from(chunks).where(eq(chunks.documentId, documentId)))[0]!.content).toBe(privateSource)
    expect((await db.select().from(documents).where(eq(documents.id, documentId)))[0]!.status).toBe('ready')
    expect(await job(documentId)).toMatchObject({ sourceText: null, sourceEncrypted: false, attempts: 1, leaseToken: null })
    expect((await job(documentId)).completedAt).not.toBeNull()
    expect(await processPendingIngestionJob(documentId)).toBe(false)
    expect(mocks.perform).toHaveBeenCalledTimes(1)
  })

  it('keeps document creation and saved source atomic when persistence fails', async () => {
    const owner = await setup('ingestion-atomic')
    const before = await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))
    // Inject a database failure at the second insert. The document insert must
    // roll back with it rather than accept an orphan without recovery material.
    const enqueue = vi.fn()
    await sql`ALTER TABLE ingestion_jobs ADD CONSTRAINT test_reject_ingestion_insert CHECK (false) NOT VALID`
    try {
      await expect(createAndIngest(owner.orgId, owner.kbId, 'uncommitted.txt', 'text', 'Short valid input', enqueue)).rejects.toThrow()
    } finally { await sql`ALTER TABLE ingestion_jobs DROP CONSTRAINT test_reject_ingestion_insert` }
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))).toHaveLength(before.length)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('serializes concurrent wakeups, recovers an abandoned claim and preserves its source', async () => {
    const owner = await setup('ingestion-leases')
    const document = await stage(owner)
    await sql`UPDATE ingestion_jobs SET lease_token = gen_random_uuid(), leased_until = now() - interval '1 minute', attempts = 1 WHERE document_id = ${document.id}`
    let unblock!: () => void
    let started!: () => void
    const startedPromise = new Promise<void>(resolve => { started = resolve })
    const blocked = new Promise<void>(resolve => { unblock = resolve })
    mocks.perform.mockImplementationOnce(async (...args) => { started(); await blocked; await mocks.real!(...args) })
    const first = processPendingIngestionJob(document.id)
    await startedPromise
    try {
      expect(await processPendingIngestionJob(document.id)).toBe(false)
      expect((await job(document.id)).attempts).toBe(2)
      expect((await job(document.id)).sourceText).not.toBeNull()
    } finally { unblock() }
    await first
    expect(mocks.perform).toHaveBeenCalledTimes(1)
    expect((await job(document.id)).completedAt).not.toBeNull()
  })

  it('clears recovery text after a crash following the successful chunk commit without embedding again', async () => {
    const owner = await setup('ingestion-after-commit')
    const document = await stage(owner, 'Already indexed before worker crashed')
    await mocks.real!(document.id, owner.kbId, 'Already indexed before worker crashed')
    expect(await processPendingIngestionJob(document.id)).toBe(true)
    expect(mocks.perform).not.toHaveBeenCalled()
    expect((await job(document.id)).sourceText).toBeNull()
    expect(await db.select().from(chunks).where(eq(chunks.documentId, document.id))).toHaveLength(1)
  })

  it('bounds failures, omits sensitive text from operator metadata and permits only scoped operator retry', async () => {
    const owner = await setup('ingestion-retry')
    const stranger = await setup('ingestion-stranger')
    const document = await stage(owner, 'Do not return this invoice in diagnostics')
    await sql`UPDATE ingestion_jobs SET attempts = 4 WHERE document_id = ${document.id}`
    mocks.perform.mockRejectedValueOnce(new Error('Secret provider echo: Do not return this invoice in diagnostics'))
    await processPendingIngestionJob(document.id)
    expect(await job(document.id)).toMatchObject({ attempts: 5, completedAt: null })
    expect(await processPendingIngestionJob(document.id)).toBe(false)
    const list = await api('GET', `/knowledge-bases/${owner.kbId}/ingestion-jobs`, owner.key)
    expect(list.status).toBe(200)
    expect(list.data[0]).toMatchObject({ documentId: document.id, attempts: 5, status: 'error' })
    expect(JSON.stringify(list.data)).not.toContain('invoice')
    expect(JSON.stringify(list.data)).not.toContain('sourceText')
    const userToken = signEndUserToken({ sub: 'alice', orgId: owner.orgId, exp: Math.floor(Date.now() / 1000) + 60 })
    expect((await api('POST', `/knowledge-bases/${owner.kbId}/ingestion-jobs/${document.id}/retry`, owner.key, undefined, userToken)).status).toBe(403)
    expect((await api('POST', `/knowledge-bases/${owner.kbId}/ingestion-jobs/${document.id}/retry`, stranger.key)).status).toBe(404)
    expect((await api('POST', `/knowledge-bases/${owner.kbId}/ingestion-jobs/${document.id}/retry`, owner.key)).status).toBe(202)
    expect(await processPendingIngestionJob(document.id)).toBe(true)
    expect((await job(document.id)).sourceText).toBeNull()
    expect((await api('POST', `/knowledge-bases/${owner.kbId}/ingestion-jobs/${document.id}/retry`, owner.key)).status).toBe(404)
  })

  it('preserves outbox-backed documents during legacy recovery and adopts legacy raw queue entries safely', async () => {
    const owner = await setup('ingestion-upgrade')
    const document = await stage(owner)
    await sql`UPDATE documents SET created_at = now() - interval '1 hour' WHERE id = ${document.id}`
    await recoverStuckIngestions()
    expect((await db.select().from(documents).where(eq(documents.id, document.id)))[0]!.status).toBe('processing')
    const [legacy] = await db.insert(documents).values({ knowledgeBaseId: owner.kbId, name: 'old queue only', source: 'text' }).returning()
    await processQueuedIngestion({ documentId: legacy!.id, knowledgeBaseId: owner.kbId, text: 'Legacy source safely adopted' })
    expect((await job(legacy!.id)).sourceText).toBeNull()
    expect((await db.select().from(chunks).where(eq(chunks.documentId, legacy!.id)))[0]!.content).toBe('Legacy source safely adopted')
    await db.delete(knowledgeBases).where(eq(knowledgeBases.id, owner.kbId))
    expect(await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, document.id))).toHaveLength(0)
  })
})
