import { Hono } from 'hono'
import { getKbInOrg } from '../db/guards'
import { sql } from '../db/client'
import { orgAuth } from '../middleware/auth'
import { pageParams } from '../lib/pagination'
import { isUuid } from '../lib/uuid'
import type { AppEnv } from '../types'

export const ingestionJobsRoute = new Hono<AppEnv>()
ingestionJobsRoute.use('/knowledge-bases/:kbId/ingestion-jobs', orgAuth)
ingestionJobsRoute.use('/knowledge-bases/:kbId/ingestion-jobs/*', orgAuth)

ingestionJobsRoute.get('/knowledge-bases/:kbId/ingestion-jobs', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const kb = await getKbInOrg(c.req.param('kbId'), c.get('orgId'))
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  const { limit, offset } = pageParams(name => c.req.query(name))
  return c.json(await sql`SELECT document_id AS "documentId", attempts,
    CASE WHEN completed_at IS NOT NULL THEN 'completed' WHEN leased_until > now() THEN 'processing'
      WHEN attempts >= 5 THEN 'error' ELSE 'pending' END AS status,
    next_attempt_at AS "nextAttemptAt", last_error AS "lastError", completed_at AS "completedAt"
    FROM ingestion_jobs WHERE knowledge_base_id = ${kb.id} ORDER BY created_at DESC, document_id DESC LIMIT ${limit} OFFSET ${offset}`)
})

ingestionJobsRoute.post('/knowledge-bases/:kbId/ingestion-jobs/:docId/retry', async c => {
  if (c.req.header('x-end-user-token')) return c.json({ error: 'Operator access required' }, 403)
  const kb = await getKbInOrg(c.req.param('kbId'), c.get('orgId'))
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  const documentId = c.req.param('docId')
  if (!isUuid(documentId)) return c.json({ error: 'job not found' }, 404)
  const retried = await sql.begin(async tx => {
    await tx`SELECT id FROM documents WHERE id = ${documentId} AND knowledge_base_id = ${kb.id} FOR UPDATE`
    const rows = await tx`UPDATE ingestion_jobs SET attempts = 0, next_attempt_at = now(),
      leased_until = NULL, lease_token = NULL, last_error = NULL
      WHERE document_id = ${documentId} AND knowledge_base_id = ${kb.id} AND completed_at IS NULL
        AND source_text IS NOT NULL AND (leased_until IS NULL OR leased_until < now()) RETURNING document_id`
    if (rows.length) await tx`UPDATE documents SET status = 'processing' WHERE id = ${documentId} AND status <> 'ready'`
    return rows.length > 0
  })
  if (!retried) return c.json({ error: 'No retryable ingestion job with that ID' }, 404)
  return c.json({ ok: true, status: 'pending' }, 202)
})
