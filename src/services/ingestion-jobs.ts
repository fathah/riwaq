import { logError } from '../lib/log-error'
import { randomUUID } from 'node:crypto'
import { and, eq, gte, isNotNull } from 'drizzle-orm'
import { db, sql } from '../db/client'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../lib/crypto'
import { EmptyDocumentError, performIngest } from './ingest'
import { ingestionJobs } from '../db/ingestion-schema'
import { documents, knowledgeBases } from '../db/schema'
import { chunkText } from '../lib/chunk'
import { assertStorageQuota, documentIndexedChars, lockOrganizationStorage } from './usage'

const MAX_ATTEMPTS = 5
const LEASE_SECONDS = 300
let timer: NodeJS.Timeout | undefined
let polling: Promise<boolean> | undefined
const active = new Set<Promise<boolean>>()

/** Upgrade pre-outbox queue payloads without ever replacing a newer saved source. */
export async function processQueuedIngestion(payload: { documentId: string; knowledgeBaseId?: string; text?: string }): Promise<void> {
  if (payload.knowledgeBaseId && typeof payload.text === 'string') {
    if (payload.text.length > 5_000_000) throw new Error('Stored ingestion input is too large')
    const [owner] = await db.select({ orgId: knowledgeBases.orgId }).from(documents)
      .innerJoin(knowledgeBases, eq(knowledgeBases.id, documents.knowledgeBaseId))
      .where(and(eq(documents.id, payload.documentId), eq(documents.knowledgeBaseId, payload.knowledgeBaseId))).limit(1)
    if (owner) await db.transaction(async tx => {
      await lockOrganizationStorage(owner.orgId, tx)
      const [document] = await tx.select().from(documents)
        .where(and(eq(documents.id, payload.documentId), eq(documents.knowledgeBaseId, payload.knowledgeBaseId!))).limit(1).for('update')
      if (!document || document.status === 'ready' || !['file', 'text'].includes(document.source)) return
      const [existing] = await tx.select({ id: ingestionJobs.documentId }).from(ingestionJobs).where(eq(ingestionJobs.documentId, document.id)).limit(1)
      if (existing) return
      const text = payload.text!
      const reservation = Math.max(document.storageChars, await documentIndexedChars(document.id, tx), text.length,
        chunkText(text).reduce((total, piece) => total + piece.length, 0))
      await assertStorageQuota(owner.orgId, reservation, tx, { excludeDocumentId: document.id })
      await tx.update(documents).set({ storageChars: reservation }).where(eq(documents.id, document.id))
      await tx.insert(ingestionJobs).values({ documentId: document.id, knowledgeBaseId: document.knowledgeBaseId,
        sourceText: encryptSecret(JSON.stringify(text)), sourceEncrypted: encryptionEnabled() })
    })
  }
  await processPendingIngestionJob(payload.documentId)
}

async function runOne(documentId?: string): Promise<boolean> {
  const token = randomUUID()
  const [job] = await sql<{ document_id: string; knowledge_base_id: string; source_text: string; source_encrypted: boolean; attempts: number }[]>`
    UPDATE ingestion_jobs SET lease_token = ${token}, leased_until = now() + ${LEASE_SECONDS} * interval '1 second', attempts = attempts + 1
    WHERE document_id = (
      SELECT job.document_id FROM ingestion_jobs job
      WHERE job.completed_at IS NULL AND job.source_text IS NOT NULL AND job.attempts < ${MAX_ATTEMPTS}
        AND job.next_attempt_at <= now() AND (job.leased_until IS NULL OR job.leased_until < now())
        AND (${documentId ?? null}::uuid IS NULL OR job.document_id = ${documentId ?? null}::uuid)
      ORDER BY job.next_attempt_at, job.created_at, job.document_id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) RETURNING document_id, knowledge_base_id, source_text, source_encrypted, attempts`
  if (!job) return false
  const renewal = setInterval(() => {
    void sql`UPDATE ingestion_jobs SET leased_until = now() + ${LEASE_SECONDS} * interval '1 second'
      WHERE document_id = ${job.document_id} AND lease_token = ${token} AND leased_until > now() AND completed_at IS NULL`.catch(() => {})
  }, 30_000)
  renewal.unref()
  try {
    const [document] = await sql<{ status: string }[]>`SELECT status FROM documents
      WHERE id = ${job.document_id} AND knowledge_base_id = ${job.knowledge_base_id}`
    if (!document) return true // Cascading delete removed both the document and its job.
    // A crash after the atomic chunk/status commit may precede outbox completion.
    // Ready is authoritative; replay should only clear the temporary source.
    if (document.status !== 'ready') {
      await sql`UPDATE documents SET status = 'processing' WHERE id = ${job.document_id} AND status <> 'ready'`
      const text: unknown = JSON.parse(decryptSecret(job.source_text, job.source_encrypted))
      if (typeof text !== 'string') throw new Error('Invalid saved source')
      await performIngest(job.document_id, job.knowledge_base_id, text)
    }
    await db.transaction(async tx => {
      const [owner] = await tx.select({ orgId: knowledgeBases.orgId }).from(knowledgeBases)
        .where(eq(knowledgeBases.id, job.knowledge_base_id)).limit(1)
      if (!owner) return
      await lockOrganizationStorage(owner.orgId, tx)
      const [document] = await tx.select({ id: documents.id }).from(documents)
        .where(and(eq(documents.id, job.document_id), eq(documents.knowledgeBaseId, job.knowledge_base_id))).limit(1).for('update')
      if (!document) return
      const [owned] = await tx.select({ id: ingestionJobs.documentId }).from(ingestionJobs)
        .where(and(eq(ingestionJobs.documentId, job.document_id), eq(ingestionJobs.leaseToken, token),
          gte(ingestionJobs.leasedUntil, new Date()), isNotNull(ingestionJobs.sourceText))).limit(1).for('update')
      if (!owned) return
      const indexed = await documentIndexedChars(job.document_id, tx)
      await tx.update(documents).set({ storageChars: indexed }).where(eq(documents.id, job.document_id))
      await tx.update(ingestionJobs).set({ completedAt: new Date(), sourceText: null, sourceEncrypted: false,
        leasedUntil: null, leaseToken: null, lastError: null }).where(and(eq(ingestionJobs.documentId, job.document_id), eq(ingestionJobs.leaseToken, token)))
    })
  } catch (error) {
    // Provider errors can echo document content or credentials. Persist and log
    // only an actionable generic error; source remains available for safe retry.
    logError('ingestion.index_failed', undefined, { resourceId: job.document_id })
    // A pre-upgrade job may contain empty text. Replaying the same source
    // cannot fix it. Surface the validation error without echoing the source.
    const empty = error instanceof EmptyDocumentError
    const lastError = empty ? error.message : 'Indexing failed; verify embedding configuration and retry after resolving the cause.'
    await sql.begin(async tx => {
      // Document-before-job matches cascade deletion and successful cleanup.
      await tx`SELECT id FROM documents WHERE id = ${job.document_id} FOR UPDATE`
      const updated = await tx`UPDATE ingestion_jobs SET leased_until = NULL, lease_token = NULL,
        next_attempt_at = now() + ${2 ** job.attempts} * interval '1 second',
        attempts = ${empty ? MAX_ATTEMPTS : job.attempts}, last_error = ${lastError}
        WHERE document_id = ${job.document_id} AND lease_token = ${token} RETURNING document_id`
      if (updated.length) await tx`UPDATE documents SET status = 'error' WHERE id = ${job.document_id} AND status <> 'ready'`
    })
  } finally { clearInterval(renewal) }
  return true
}

/** Every transport converges on the same PostgreSQL claim, including Redis wakeups. */
export function processPendingIngestionJob(documentId?: string): Promise<boolean> {
  const task = runOne(documentId)
  active.add(task)
  void task.finally(() => active.delete(task)).catch(() => {})
  return task
}

export function startIngestionJobs(): void {
  if (timer) return
  const tick = () => {
    if (polling) return
    polling = processPendingIngestionJob().catch(error => { logError('ingestion.poll_failed', error); return false })
      .finally(() => { polling = undefined })
  }
  timer = setInterval(tick, 2000)
  timer.unref()
  tick()
}

export async function stopIngestionJobs(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  await Promise.allSettled([...active])
}

export async function ingestionJobMetrics(): Promise<Record<string, number>> {
  const [row] = await sql`SELECT count(*) FILTER (WHERE completed_at IS NULL AND attempts < ${MAX_ATTEMPTS})::int AS pending,
    count(*) FILTER (WHERE completed_at IS NULL AND attempts >= ${MAX_ATTEMPTS} AND (leased_until IS NULL OR leased_until < now()))::int AS failed
    FROM ingestion_jobs`
  return { ingestion_outbox_pending: Number(row?.pending ?? 0), ingestion_outbox_failed: Number(row?.failed ?? 0) }
}
