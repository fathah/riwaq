import { logError } from './log-error'
import { Queue, Worker, type Job, type JobJsonRaw } from 'bullmq'
import { redisEnabled } from './redis'
import { env } from '../env'
import { performIngest, markIngestFailed, ingestText } from '../services/ingest'
import { processLearn, type LearnPayload } from '../services/learn'

// Durable background jobs on DragonflyDB via BullMQ. When Redis is configured,
// ingestion + learning are enqueued and survive an API restart (with retries for
// idempotent ingestion). When it is NOT configured, both fall back to the original
// in-process fire-and-forget path, so nothing is required to run the app.

export type IngestPayload = { documentId: string; knowledgeBaseId: string; text: string }
export type ChannelEventPayload = { eventId: string }

async function processQueuedChannelEvent(eventId: string): Promise<void> {
  // Loaded lazily to avoid queue → channels → chat → queue initialization cycles.
  const { processChannelEvent } = await import('../services/channels')
  await processChannelEvent(eventId)
}

async function processQueuedIngestion(payload: IngestPayload): Promise<void> {
  const { processQueuedIngestion } = await import('../services/ingestion-jobs')
  await processQueuedIngestion(payload)
}

const INGEST = 'ingest'
const LEARN = 'learn'
const CHANNEL = 'channel'
const CHANNEL_MAX_ATTEMPTS = 6
const localChannelAttempts = new Map<string, { attempts: number; failedAt: number; active: boolean }>()

class ChannelWorker extends Worker {
  protected override createJob(data: JobJsonRaw, jobId: string): Job {
    const job = super.createJob(data, jobId)
    // Upgrade legacy retention before BullMQ can fail a stalled job without
    // entering our processor. This hook also covers its fast next-job path.
    job.opts.removeOnFail = false
    return job
  }
}

function channelRetryAt(attempts: number, failedAt: number): number {
  return failedAt + Math.min(3_600_000, 60_000 * 2 ** Math.max(0, attempts - 3))
}

// Give BullMQ a connection-options object (parsed from REDIS_URL) rather than an
// ioredis instance — BullMQ manages its own connection (and the required
// maxRetriesPerRequest:null) internally, and this avoids a dual-ioredis type clash.
function bullConnection() {
  const u = new URL(env.REDIS_URL)
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
  }
}

let ingestQueue: Queue | null = null
let learnQueue: Queue | null = null
let channelQueue: Queue | null = null
let workers: Worker[] = []

function getIngestQueue(): Queue {
  if (!ingestQueue) ingestQueue = new Queue(INGEST, { connection: bullConnection() })
  return ingestQueue
}
function getLearnQueue(): Queue {
  if (!learnQueue) learnQueue = new Queue(LEARN, { connection: bullConnection() })
  return learnQueue
}
function getChannelQueue(): Queue {
  if (!channelQueue) channelQueue = new Queue(CHANNEL, { connection: bullConnection() })
  return channelQueue
}

/** Enqueue ingestion (durable) or run it in-process when no queue is configured. */
export async function enqueueIngest(p: IngestPayload): Promise<void> {
  if (!redisEnabled) {
    // Fire-and-forget fallback. ingestText already swallows failures, but guard the
    // promise so a bug there can never surface as an unhandled rejection.
    void processQueuedIngestion(p).catch((err) =>
      logError('queue.ingest_failed', err, { resourceId: p.documentId }),
    )
    return
  }
  await getIngestQueue().add(INGEST, { documentId: p.documentId }, {
    attempts: 3, // ingestion is idempotent (delete+reinsert), so retries are safe
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: true,
    removeOnFail: 500,
  })
}

/** Enqueue learning (durable) or run it in-process when no queue is configured. */
export async function enqueueLearn(p: LearnPayload): Promise<void> {
  if (!redisEnabled) {
    // processLearn THROWS on any sub-task failure (by design, so a durable worker
    // retries). In the no-Redis path it is fire-and-forget, so an uncaught rejection
    // here would crash the whole process — a background learn failure must never
    // take down chat. Swallow it (already logged inside processLearn).
    void processLearn(p).catch(() => {})
    return
  }
  await getLearnQueue().add(LEARN, p, {
    jobId: `learn-${p.userMessageId}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: true,
    removeOnFail: 500,
  })
}

/** Run messaging updates through the canonical chat pipeline in a durable worker.
 * The DB event makes polling replays and worker retries idempotent. */
export async function enqueueChannelEvent(p: ChannelEventPayload): Promise<void> {
  if (!redisEnabled) {
    const previous = localChannelAttempts.get(p.eventId)
    if (previous && (previous.active || previous.attempts >= CHANNEL_MAX_ATTEMPTS || Date.now() < channelRetryAt(previous.attempts, previous.failedAt))) return
    const state = { attempts: (previous?.attempts ?? 0) + 1, failedAt: 0, active: true }
    localChannelAttempts.set(p.eventId, state)
    void processQueuedChannelEvent(p.eventId).then(() => localChannelAttempts.delete(p.eventId)).catch((err) => {
      state.failedAt = Date.now()
      state.active = false
      logError('queue.channel_failed', err, { resourceId: p.eventId })
    })
    return
  }
  const queue = getChannelQueue()
  const existing = await queue.getJob(`channel-${p.eventId}`)
  if (existing) {
    const state = await existing.getState()
    if (state !== 'failed') return
    const attempts = Math.max(existing.attemptsMade, existing.attemptsStarted)
    if (attempts >= CHANNEL_MAX_ATTEMPTS || Date.now() < channelRetryAt(attempts, existing.finishedOn ?? 0)) return
    try {
      // Keep the attempt counters: recovery adds one bounded attempt after the
      // initial three BullMQ retries, rather than resetting a permanent failure.
      await existing.retry('failed', { resetAttemptsMade: false, resetAttemptsStarted: false })
    } catch (error) {
      // Another replica may have moved this same failed job to waiting first.
      const current = await existing.getState()
      if (current === 'failed' || current === 'unknown') throw error
    }
    return
  }
  await queue.add(CHANNEL, p, {
    jobId: `channel-${p.eventId}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: true,
    // Retain the exhausted job and its counters until an operator retries it.
    // Count eviction would let the DB recovery sweep create an endless new job.
    removeOnFail: false,
  })
}

export async function channelEventQueueState(eventId: string) {
  if (!redisEnabled) {
    const state = localChannelAttempts.get(eventId)
    return { queueState: state?.active ? 'active' : state ? 'failed' : 'missing', attempts: state?.attempts ?? 0,
      automaticRetryExhausted: (state?.attempts ?? 0) >= CHANNEL_MAX_ATTEMPTS }
  }
  const job = await getChannelQueue().getJob(`channel-${eventId}`)
  if (!job) return { queueState: 'missing', attempts: 0, automaticRetryExhausted: false }
  const attempts = Math.max(job.attemptsMade, job.attemptsStarted)
  return { queueState: await job.getState(), attempts, automaticRetryExhausted: attempts >= CHANNEL_MAX_ATTEMPTS }
}

/** Explicit operator retry resets the budget only for an idle failed job. */
export async function retryChannelEvent(eventId: string): Promise<boolean> {
  if (!redisEnabled) {
    if (localChannelAttempts.get(eventId)?.active) return false
    localChannelAttempts.delete(eventId)
    await enqueueChannelEvent({ eventId })
    return true
  }
  const job = await getChannelQueue().getJob(`channel-${eventId}`)
  if (!job) { await enqueueChannelEvent({ eventId }); return true }
  if (await job.getState() !== 'failed') return false
  try { await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true }) }
  catch (error) {
    const state = await job.getState()
    if (state !== 'failed' && state !== 'unknown') return false
    throw error
  }
  return true
}

/** Start BullMQ workers (no-op without Redis). Call once at boot. */
export function startWorkers(): void {
  if (!redisEnabled) return

  const ingestWorker = new Worker(
    INGEST,
    async (job: Job) => {
      const d = job.data as IngestPayload
      await processQueuedIngestion(d)
    },
    { connection: bullConnection() },
  )
  ingestWorker.on('failed', async (job, err) => {
    // Only give up (mark the document errored) once retries are exhausted.
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      const d = job.data as IngestPayload
      logError('queue.ingest_failed', err, { resourceId: d.documentId })
    }
  })

  const learnWorker = new Worker(LEARN, async (job: Job) => processLearn(job.data as LearnPayload), {
    connection: bullConnection(),
  })
  learnWorker.on('failed', (job, err) => logError('queue.learn_failed', err, { resourceId: (job?.data as LearnPayload | undefined)?.userMessageId }))

  const channelWorker = new ChannelWorker(
    CHANNEL,
    async (job: Job) => {
      await processQueuedChannelEvent((job.data as ChannelEventPayload).eventId)
    },
    { connection: bullConnection() },
  )
  channelWorker.on('failed', (job, err) => logError('queue.channel_failed', err, { resourceId: (job?.data as ChannelEventPayload | undefined)?.eventId }))

  workers = [ingestWorker, learnWorker, channelWorker]
  console.log('[queue] durable workers started (ingest, learn, channel)')
}

export async function closeQueues(): Promise<void> {
  await Promise.all(workers.map((w) => w.close())).catch(() => {})
  await ingestQueue?.close().catch(() => {})
  await learnQueue?.close().catch(() => {})
  await channelQueue?.close().catch(() => {})
}

export async function queueMetrics(): Promise<Record<string, number>> {
  if (!redisEnabled) return { enabled: 0 }
  const [ingest, learn, channel] = await Promise.all([
    getIngestQueue().getJobCounts(),
    getLearnQueue().getJobCounts(),
    getChannelQueue().getJobCounts(),
  ])
  return {
    enabled: 1,
    ingest_waiting: ingest.waiting ?? 0,
    ingest_active: ingest.active ?? 0,
    ingest_failed: ingest.failed ?? 0,
    learn_waiting: learn.waiting ?? 0,
    learn_active: learn.active ?? 0,
    learn_failed: learn.failed ?? 0,
    channel_waiting: channel.waiting ?? 0,
    channel_active: channel.active ?? 0,
    channel_failed: channel.failed ?? 0,
  }
}
