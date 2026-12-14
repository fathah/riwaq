import { logError } from '../lib/log-error'
import { sql } from '../db/client'
import { randomUUID } from 'node:crypto'
import { processLearn, type LearnPayload } from './learn'

let timer: NodeJS.Timeout | undefined
let active: Promise<void> | undefined
const LEASE_SECONDS = 300

/** Completed chat writes this outbox atomically with the assistant message. A
 * claimed job survives process death and can be picked up by another replica. */
export async function processPendingLearningJob(): Promise<void> {
  const token = randomUUID()
  const rows = await sql<{ message_id: string; payload: LearnPayload; attempts: number }[]>`
    UPDATE learning_jobs SET leased_until = now() + ${LEASE_SECONDS} * interval '1 second', lease_token = ${token}, attempts = attempts + 1
    WHERE message_id = (
      SELECT job.message_id FROM learning_jobs job
      JOIN messages message ON message.id = job.message_id
      LEFT JOIN messages source ON source.id = message.reply_to_message_id
      WHERE job.completed_at IS NULL AND job.attempts < 5
        AND job.next_attempt_at <= now() AND (job.leased_until IS NULL OR job.leased_until < now())
        AND NOT EXISTS (
          SELECT 1 FROM learning_jobs earlier JOIN messages old ON old.id = earlier.message_id
          LEFT JOIN messages prior ON prior.id = old.reply_to_message_id
          WHERE earlier.completed_at IS NULL AND (earlier.attempts < 5 OR earlier.leased_until > now())
            AND earlier.payload->>'agentId' = job.payload->>'agentId'
            AND earlier.payload->>'endUserId' = job.payload->>'endUserId'
            AND (coalesce(prior.created_at, old.created_at), coalesce(prior.id, old.id))
              < (coalesce(source.created_at, message.created_at), coalesce(source.id, message.id))
        )
      ORDER BY coalesce(source.created_at, message.created_at), coalesce(source.id, message.id)
      LIMIT 1 FOR UPDATE OF job SKIP LOCKED
    )
    RETURNING message_id, payload, attempts
  `
  const job = rows[0]
  if (!job) return
  const renewal = setInterval(() => {
    void sql`UPDATE learning_jobs SET leased_until = now() + ${LEASE_SECONDS} * interval '1 second' WHERE message_id = ${job.message_id} AND lease_token = ${token} AND leased_until > now() AND completed_at IS NULL`.catch(() => {})
  }, 30_000)
  renewal.unref()
  try {
    await processLearn(job.payload)
    await sql`UPDATE learning_jobs SET completed_at = now(), leased_until = NULL, lease_token = NULL, last_error = NULL WHERE message_id = ${job.message_id} AND lease_token = ${token}`
  } catch (error) {
    // Payloads/credentials are not logged. Attempts remain visible to metrics.
    logError('learning.job_failed', error, { resourceId: job.message_id })
    await sql`UPDATE learning_jobs SET leased_until = NULL, lease_token = NULL, next_attempt_at = now() + ${2 ** job.attempts} * interval '1 minute', last_error = 'Background learning failed; inspect provider configuration and worker logs.' WHERE message_id = ${job.message_id} AND lease_token = ${token}`
  } finally { clearInterval(renewal) }
}

export async function learningJobMetrics() {
  const [row] = await sql`SELECT count(*) FILTER (WHERE completed_at IS NULL AND attempts < 5)::int AS pending,
    count(*) FILTER (WHERE completed_at IS NULL AND attempts >= 5 AND (leased_until IS NULL OR leased_until < now()))::int AS failed FROM learning_jobs`
  return { learning_outbox_pending: Number(row?.pending ?? 0), learning_outbox_failed: Number(row?.failed ?? 0) }
}

export function startLearningJobs(): void {
  if (timer) return
  const tick = () => {
    if (active) return
    active = processPendingLearningJob().catch(error => logError('learning.poll_failed', error)).finally(() => { active = undefined })
  }
  timer = setInterval(tick, 2000)
  timer.unref()
  tick()
}

export async function stopLearningJobs(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  await active
}
