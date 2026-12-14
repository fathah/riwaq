import { logError } from '../lib/log-error'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { chunks, documents, knowledgeBases } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg, getKbInOrg } from '../db/guards'
import { parseToText } from '../lib/parse'
import { enqueueIngest, type IngestPayload } from '../lib/queue'
import { EmptyDocumentError, markIngestFailed, searchableChunks } from '../services/ingest'
import { env } from '../env'
import type { AppEnv } from '../types'
import { assertStorageQuota, lockOrganizationStorage, QuotaExceededError } from '../services/usage'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import { approvedPublication, assertKnowledgeAccess, knowledgeCustomer } from '../lib/knowledge-access'
import { ingestionJobs } from '../db/ingestion-schema'
import { encryptSecret, encryptionEnabled } from '../lib/crypto'

export const documentsRoute = new Hono<AppEnv>()
documentsRoute.use('*', orgAuth)

// Bound ingestion work: cap raw upload bytes and the extracted-text length so a
// single tenant can't exhaust memory or run away on embedding cost. The upload cap
// is clamped below the global body limit so a large file is never silently rejected
// at the server boundary before this route's friendlier 413 can fire.
const MULTIPART_OVERHEAD_BYTES = 64 * 1024
const maxUploadBytes = () => Math.min(
  15 * 1024 * 1024,
  Math.max(0, env.MAX_BODY_BYTES - MULTIPART_OVERHEAD_BYTES),
)
const MAX_TEXT_CHARS = 5_000_000 // ~5 MB of extracted text
const MAX_NAME_LEN = 300

function accessibleKbIds(orgId: string, customer: string | undefined) {
  return db.select({ id: knowledgeBases.id }).from(knowledgeBases).where(and(
    eq(knowledgeBases.orgId, orgId),
    customer === undefined ? undefined : eq(knowledgeBases.endUserId, customer),
  ))
}

// Customer credentials allow direct access to their own files and explicitly
// published answers. An agent can use business files in chat without granting
// customers the ability to download the full operating procedures by ID.
function readableDocuments(kb: typeof knowledgeBases.$inferSelect, customer: string | undefined) {
  const publishedOnly = customer !== undefined && kb.endUserId === null
  return and(
    eq(documents.knowledgeBaseId, kb.id),
    inArray(documents.knowledgeBaseId, accessibleKbIds(kb.orgId, publishedOnly ? undefined : customer)),
    publishedOnly ? approvedPublication() : undefined,
  )
}

class UploadTooLarge extends Error {}

export class IngestQueueUnavailable extends Error {
  constructor(readonly documentId: string) {
    super('indexing queue unavailable')
    this.name = 'IngestQueueUnavailable'
  }
}

function capText(text: string): string {
  if (text.length > MAX_TEXT_CHARS) throw new UploadTooLarge(`document text exceeds ${MAX_TEXT_CHARS} characters`)
  return text
}

// Create a document row, kick off async ingestion, return immediately.
export async function createAndIngest(
  orgId: string,
  kbId: string,
  name: string,
  source: 'file' | 'text',
  text: string,
  enqueue: (payload: IngestPayload) => Promise<void> = enqueueIngest,
  customer?: string,
) {
  const reservation = Math.max(text.length, searchableChunks(text).reduce((total, piece) => total + piece.length, 0))
  const doc = await db.transaction(async tx => {
    await lockOrganizationStorage(orgId, tx)
    const [kb] = await tx.select().from(knowledgeBases)
      .where(and(eq(knowledgeBases.id, kbId), eq(knowledgeBases.orgId, orgId))).limit(1).for('share')
    if (!kb) throw new Error('knowledge base not found in organization')
    assertKnowledgeAccess(kb, customer, true)
    await assertStorageQuota(orgId, reservation, tx)
    const [row] = await tx.insert(documents)
      .values({ knowledgeBaseId: kbId, name, source, status: 'processing', storageChars: reservation })
      .returning({ id: documents.id, status: documents.status, name: documents.name })
    await tx.insert(ingestionJobs).values({ documentId: row!.id, knowledgeBaseId: kbId,
      sourceText: encryptSecret(JSON.stringify(text)), sourceEncrypted: encryptionEnabled() })
    return row!
  })

  // The source is already committed in PostgreSQL. Redis is only a wakeup;
  // periodic outbox processing also recovers an absent or lost queue entry.
  try {
    await enqueue({ documentId: doc!.id, knowledgeBaseId: kbId, text })
  } catch (err) {
    // Preserve the existing immediate 503/error contract while retaining the
    // accepted source for the outbox's automatic or operator-triggered retry.
    await markIngestFailed(doc!.id).catch((markErr) => {
      logError('ingestion.mark_failed', markErr, { resourceId: doc!.id })
    })
    logError('ingestion.enqueue_failed', err, { resourceId: doc!.id })
    throw new IngestQueueUnavailable(doc!.id)
  }
  return doc!
}

// Accepts multipart (field `file`, optional `name`) OR JSON `{ text, name }`.
async function readUpload(c: Context<AppEnv>) {
  const contentType = c.req.header('content-type') ?? ''
  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody()
    const file = body['file']
    if (file instanceof File) {
      if (file.size > maxUploadBytes()) throw new UploadTooLarge(`file exceeds ${maxUploadBytes()} bytes`)
      const buf = Buffer.from(await file.arrayBuffer())
      const name = ((typeof body['name'] === 'string' && body['name']) || file.name || 'upload').slice(0, MAX_NAME_LEN)
      const text = capText(await parseToText(file.name || name, file.type, buf))
      return { name, source: 'file' as const, text }
    }
    if (typeof body['text'] === 'string') {
      const name = ((typeof body['name'] === 'string' && body['name']) || 'text').slice(0, MAX_NAME_LEN)
      return { name, source: 'text' as const, text: capText(body['text']) }
    }
    return null
  }

  // JSON body
  const json = (await c.req.json().catch(() => null)) as { text?: string; name?: string } | null
  if (json && typeof json.text === 'string') {
    if (json.name !== undefined && typeof json.name !== 'string') return null
    return { name: (json.name || 'text').slice(0, MAX_NAME_LEN), source: 'text' as const, text: capText(json.text) }
  }
  return null
}

// Upload into a specific KB.
documentsRoute.post('/knowledge-bases/:kbId/documents', async (c) => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const kb = await getKbInOrg(c.req.param('kbId'), orgId)
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  assertKnowledgeAccess(kb, customer, true)

  let upload
  try {
    upload = await readUpload(c)
  } catch (err) {
    if (err instanceof UploadTooLarge) return c.json({ error: err.message }, 413)
    throw err
  }
  if (!upload) return c.json({ error: 'provide a `file` (multipart) or `text` (json/form)' }, 400)

  let doc
  try {
    doc = await createAndIngest(orgId, kb.id, upload.name, upload.source, upload.text, undefined, customer)
  } catch (err) {
    if (err instanceof EmptyDocumentError) return c.json({ error: err.message }, 422)
    if (err instanceof QuotaExceededError) return c.json({ error: err.message }, 429)
    if (err instanceof IngestQueueUnavailable) {
      return c.json({ error: 'indexing wakeup is unavailable; source is saved for automatic retry', documentId: err.documentId, recovery: 'pending' }, 503)
    }
    throw err
  }
  return c.json({ documentId: doc.id, name: doc.name, status: doc.status }, 202)
})

// Convenience: upload into the agent's private (default) KB.
documentsRoute.post('/agents/:id/documents', async (c) => {
  const orgId = c.get('orgId')
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required for agent-wide uploads' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  // Deterministic: a private KB has an explicit owner + a unique constraint, so
  // this resolves to exactly one row (no ambiguous LIMIT 1 over a join).
  const [defaultKb] = await db
    .select({ id: knowledgeBases.id })
    .from(knowledgeBases)
    .where(and(eq(knowledgeBases.agentId, agent.id), eq(knowledgeBases.isDefault, true)))
    .limit(1)
  if (!defaultKb) return c.json({ error: 'agent has no private KB' }, 500)

  let upload
  try {
    upload = await readUpload(c)
  } catch (err) {
    if (err instanceof UploadTooLarge) return c.json({ error: err.message }, 413)
    throw err
  }
  if (!upload) return c.json({ error: 'provide a `file` (multipart) or `text` (json/form)' }, 400)

  let doc
  try {
    doc = await createAndIngest(orgId, defaultKb.id, upload.name, upload.source, upload.text)
  } catch (err) {
    if (err instanceof EmptyDocumentError) return c.json({ error: err.message }, 422)
    if (err instanceof QuotaExceededError) return c.json({ error: err.message }, 429)
    if (err instanceof IngestQueueUnavailable) {
      return c.json({ error: 'indexing wakeup is unavailable; source is saved for automatic retry', documentId: err.documentId, recovery: 'pending' }, 503)
    }
    throw err
  }
  return c.json({ documentId: doc.id, name: doc.name, status: doc.status, knowledgeBaseId: defaultKb.id }, 202)
})

// List documents in a KB (paginated, newest first).
documentsRoute.get('/knowledge-bases/:kbId/documents', async (c) => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const kb = await getKbInOrg(c.req.param('kbId'), orgId)
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  assertKnowledgeAccess(kb, customer)

  const { limit, offset } = pageParams((n) => c.req.query(n))
  const rows = await db
    .select()
    .from(documents)
    .where(readableDocuments(kb, customer))
    .orderBy(desc(documents.createdAt), desc(documents.id))
    .limit(limit)
    .offset(offset)
  return c.json(rows)
})

// Inspect one document and the text chunks Riwaq actually searches. Embedding
// vectors are intentionally excluded; callers only need the indexed knowledge.
documentsRoute.get('/knowledge-bases/:kbId/documents/:docId', async (c) => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const kb = await getKbInOrg(c.req.param('kbId'), orgId)
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  assertKnowledgeAccess(kb, customer)

  const docId = c.req.param('docId')
  if (!isUuid(docId)) return c.json({ error: 'document not found' }, 404)

  const [document] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, docId), readableDocuments(kb, customer)))
    .limit(1)
  if (!document) return c.json({ error: 'document not found' }, 404)

  const { limit, offset } = pageParams((name) => c.req.query(name))
  const rows = await db
    .select({
      id: chunks.id,
      content: chunks.content,
      metadata: chunks.metadata,
      createdAt: chunks.createdAt,
    })
    .from(chunks)
    .innerJoin(documents, and(eq(documents.id, chunks.documentId), eq(documents.knowledgeBaseId, chunks.knowledgeBaseId)))
    .where(and(eq(chunks.documentId, document.id), readableDocuments(kb, customer)))
    .orderBy(asc(chunks.createdAt), asc(chunks.id))
    .limit(limit + 1)
    .offset(offset)

  return c.json({
    document,
    chunks: rows.slice(0, limit),
    page: { limit, offset, hasMore: rows.length > limit },
  })
})

// Delete a document (cascades to its chunks).
documentsRoute.delete('/knowledge-bases/:kbId/documents/:docId', async (c) => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const kb = await getKbInOrg(c.req.param('kbId'), orgId)
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  assertKnowledgeAccess(kb, customer, true)

  const docId = c.req.param('docId')
  if (!isUuid(docId)) return c.json({ error: 'document not found' }, 404)

  const deleted = await db.transaction(async tx => {
    // Serialize with approval and indexing before locking a document and its
    // linked answer. The FK update reopens review in the same transaction.
    await lockOrganizationStorage(orgId, tx)
    return tx.delete(documents)
      .where(and(eq(documents.id, docId), eq(documents.knowledgeBaseId, kb.id), inArray(documents.knowledgeBaseId, accessibleKbIds(orgId, customer))))
      .returning({ id: documents.id })
  })
  if (deleted.length === 0) return c.json({ error: 'document not found' }, 404)
  return c.json({ ok: true })
})
