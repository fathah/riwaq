import { logError } from '../lib/log-error'
import { and, eq, isNotNull, lt, notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import { chunks, documents, knowledgeBases, learnedAnswers } from '../db/schema'
import { chunkText } from '../lib/chunk'
import { embed } from '../lib/embeddings'
import { ingestionJobs } from '../db/ingestion-schema'
import { assertStorageQuota, lockOrganizationStorage } from './usage'

type IngestTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export class EmptyDocumentError extends Error {
  constructor() {
    super('No searchable text found. Paste text or upload a text document. For scanned PDFs, run OCR first.')
  }
}

export function searchableChunks(text: string): string[] {
  const pieces = chunkText(text)
  if (!pieces.length) throw new EmptyDocumentError()
  return pieces
}

/** Old durable queue entries may still contain an unreviewed conversation answer.
 * Never let a replay re-enable quarantined knowledge or overwrite reviewed text.
 * The second check runs under row locks in the chunk-write transaction. */
async function assertIngestAllowed(
  connection: typeof db | IngestTransaction, documentId: string, knowledgeBaseId: string, text: string, lock = false,
) {
  const documentQuery = connection.select({ source: documents.source, kbId: documents.knowledgeBaseId, storageChars: documents.storageChars })
    .from(documents).where(eq(documents.id, documentId)).limit(1)
  const [document] = await (lock ? documentQuery.for('update') : documentQuery)
  if (!document || document.kbId !== knowledgeBaseId) throw new Error('ingest document is missing or belongs to another knowledge base')
  if (document.source !== 'learned') return document
  const candidateQuery = connection.select({
    status: learnedAnswers.status, reviewedAt: learnedAnswers.reviewedAt,
    question: learnedAnswers.publishedQuestion, answer: learnedAnswers.publishedAnswer,
  }).from(learnedAnswers).where(eq(learnedAnswers.promotedDocumentId, documentId)).limit(1)
  const [candidate] = await (lock ? candidateQuery.for('share') : candidateQuery)
  if (!candidate || !['publishing', 'approved'].includes(candidate.status) || !candidate.reviewedAt ||
      !candidate.question || !candidate.answer || text !== `Q: ${candidate.question}\nA: ${candidate.answer}`) {
    throw new Error('learned document ingestion requires the exact reviewed publication')
  }
  return document
}

/**
 * Core ingestion: parse-already-done → chunk → embed → store. THROWS on failure
 * (so a durable queue can retry it). Idempotent + atomic: any prior chunks for the
 * document are cleared first (a retry never duplicates), and the chunk insert +
 * status flip happen in ONE transaction (a crash can't leave "ready" with missing
 * chunks, or orphan chunks under a still-"processing" row).
 */
export async function performIngest(documentId: string, knowledgeBaseId: string, text: string): Promise<void> {
  await assertIngestAllowed(db, documentId, knowledgeBaseId, text)
  const [owner] = await db.select({ orgId: knowledgeBases.orgId }).from(knowledgeBases).where(eq(knowledgeBases.id, knowledgeBaseId)).limit(1)
  if (!owner) throw new Error('ingest knowledge base no longer exists')
  const pieces = searchableChunks(text)
  const indexed = pieces.reduce((total, piece) => total + piece.length, 0)

  // Embedding is the slow, external step — do it BEFORE opening the transaction so
  // we don't hold a DB transaction open across a network round-trip.
  const vectors = await embed(pieces, 'document')

  await db.transaction(async (tx) => {
    await lockOrganizationStorage(owner.orgId, tx)
    const [currentKb] = await tx.select({ id: knowledgeBases.id }).from(knowledgeBases)
      .where(and(eq(knowledgeBases.id, knowledgeBaseId), eq(knowledgeBases.orgId, owner.orgId))).limit(1)
    if (!currentKb) throw new Error('ingest knowledge base ownership changed')
    const document = await assertIngestAllowed(tx, documentId, knowledgeBaseId, text, true)
    const [pendingSource] = await tx.select({ id: ingestionJobs.documentId }).from(ingestionJobs)
      .where(and(eq(ingestionJobs.documentId, documentId), isNotNull(ingestionJobs.sourceText))).limit(1)
    // Source and old index coexist until the outbox commit clears recovery text.
    // The cleanup transaction later releases any excess source reservation.
    const reservation = pendingSource ? Math.max(document.storageChars, indexed) : indexed
    await assertStorageQuota(owner.orgId, reservation, tx, { excludeDocumentId: documentId })
    await tx.delete(chunks).where(eq(chunks.documentId, documentId))
    await tx.insert(chunks).values(
      pieces.map((content, i) => ({
        documentId,
        knowledgeBaseId,
        content,
        embedding: vectors[i]!,
        metadata: { index: i },
      })),
    )
    await tx.update(documents).set({ status: 'ready', storageChars: reservation }).where(eq(documents.id, documentId))
  })
  console.log(`[ingest] document ${documentId}: ${pieces.length} chunks ready`)
}

/** Mark a document failed (after retries are exhausted / in-process failure). */
export async function markIngestFailed(documentId: string): Promise<void> {
  // A stale failed queue job must not hide a newer successful publication.
  await db.update(documents).set({ status: 'error' })
    .where(and(eq(documents.id, documentId), eq(documents.status, 'processing')))
}

/**
 * In-process fallback used when no durable queue is configured: run once,
 * fire-and-forget, and flip status to error on failure (no retry).
 */
export async function ingestText(documentId: string, knowledgeBaseId: string, text: string): Promise<void> {
  try {
    await performIngest(documentId, knowledgeBaseId, text)
  } catch (err) {
    logError('ingestion.index_failed', err, { resourceId: documentId })
    await markIngestFailed(documentId)
  }
}

/**
 * Recovery scan: mark documents stuck in `processing` past a cutoff as `error`.
 * Legacy jobs without a PostgreSQL outbox cannot recover source after queue loss.
 * Outbox-backed documents retain their state for the leased ingestion worker.
 */
export async function recoverStuckIngestions(olderThanMinutes = 15): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000)
  const recovered = await db
    .update(documents)
    .set({ status: 'error' })
    .where(and(eq(documents.status, 'processing'), lt(documents.createdAt, cutoff),
      notInArray(documents.id, db.select({ id: ingestionJobs.documentId }).from(ingestionJobs))))
    .returning({ id: documents.id })
  if (recovered.length > 0) console.log(`[ingest] recovered ${recovered.length} stuck document(s) → error`)
  return recovered.length
}
