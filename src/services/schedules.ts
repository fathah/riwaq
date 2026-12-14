import { createHash, randomUUID } from 'node:crypto'
import { and, desc, eq, getTableColumns, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, conversations, endUsers, reminders } from '../db/schema'
import { scheduledRuns, scheduledWorkflows } from '../db/schedules-schema'
import { CronInputError, nextCronOccurrence, validateCronExpression } from '../lib/cron'
import { validTimezone } from '../lib/reminder-time'
import { checkRateLimit } from '../lib/rate-limit'
import { logError } from '../lib/log-error'
import { hasPrivateReminderDestination } from './reminders'
import { env } from '../env'

export class ScheduleInputError extends Error {}
export async function scheduleMetrics(): Promise<Record<string,number>> {
  const [row]=await db.execute(sql`SELECT count(*) FILTER (WHERE status='active' AND next_attempt_at<=now())::int AS due,
    count(*) FILTER (WHERE status='error')::int AS failed, count(*) FILTER (WHERE status='active' AND leased_until>now())::int AS active FROM scheduled_workflows`)
  return {schedules_due:Number(row?.due??0),schedules_failed:Number(row?.failed??0),schedules_active:Number(row?.active??0)}
}
export type ScheduleScope = { orgId: string; agentId: string; endUserId?: string }
export type ScheduleRow = typeof scheduledWorkflows.$inferSelect
type RunRow = typeof scheduledRuns.$inferSelect
export type CreateScheduleInput = ScheduleScope & {
  endUserId: string
  title: string
  prompt: string
  timezone: string
  cronExpression?: string
  runAt?: Date
  idempotencyKey?: string
  requireDelivery?: boolean
}

function owned(scope: ScheduleScope) {
  return and(eq(scheduledWorkflows.orgId, scope.orgId), eq(scheduledWorkflows.agentId, scope.agentId),
    scope.endUserId !== undefined ? eq(scheduledWorkflows.endUserId, scope.endUserId) : undefined)
}

function keyFor(input: CreateScheduleInput): string | null {
  return input.idempotencyKey ? createHash('sha256').update(JSON.stringify(['schedule', input.orgId, input.agentId, input.endUserId, input.idempotencyKey])).digest('hex') : null
}

export async function createSchedule(input: CreateScheduleInput): Promise<ScheduleRow> {
  if (!input.endUserId?.trim() || input.endUserId.length > 500) throw new ScheduleInputError('A customer identity is required')
  if (!input.title?.trim() || input.title.length > 200) throw new ScheduleInputError('Schedule title must contain 1–200 characters')
  if (!input.prompt?.trim() || input.prompt.length > 4000) throw new ScheduleInputError('Scheduled task must contain 1–4000 characters')
  if (!validTimezone(input.timezone)) throw new ScheduleInputError('Use a valid IANA timezone')
  if (!!input.cronExpression === !!input.runAt) throw new ScheduleInputError('Provide exactly one of cronExpression or runAt')
  if ((input.idempotencyKey?.length ?? 0) > 200) throw new ScheduleInputError('Idempotency key is too long')
  const idempotencyKey = keyFor(input)
  if (idempotencyKey) {
    const [existing] = await db.select().from(scheduledWorkflows).where(and(owned(input), eq(scheduledWorkflows.idempotencyKey, idempotencyKey))).limit(1)
    if (existing) return existing
  }
  const now = new Date()
  let cronExpression: string | null = null
  let nextRunAt: Date
  try {
    if (input.cronExpression) {
      const validated = validateCronExpression(input.cronExpression, input.timezone, now, env.SCHEDULE_MIN_INTERVAL_MINUTES)
      cronExpression = validated.expression
      nextRunAt = validated.nextRunAt
    } else {
      nextRunAt = input.runAt!
      if (!Number.isFinite(nextRunAt.getTime()) || nextRunAt.getTime() <= now.getTime()) throw new ScheduleInputError('runAt must be in the future')
      if (nextRunAt.getTime() - now.getTime() > 366 * 8 * 86_400_000) throw new ScheduleInputError('runAt must be within eight years')
    }
  } catch (error) {
    if (error instanceof CronInputError) throw new ScheduleInputError(error.message)
    throw error
  }
  if (input.requireDelivery && !await hasPrivateReminderDestination({ ...input, dueAt: nextRunAt, recurrence: cronExpression ? 'cron' : null })) {
    throw new ScheduleInputError('No private delivery route is available for this schedule')
  }
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['schedule', input.orgId, input.agentId, input.endUserId])}, 0))`)
    const [agent] = await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.id, input.agentId), eq(agents.orgId, input.orgId))).limit(1)
    if (!agent) throw new ScheduleInputError('Agent not found')
    if (idempotencyKey) {
      const [existing] = await tx.select().from(scheduledWorkflows).where(eq(scheduledWorkflows.idempotencyKey, idempotencyKey)).limit(1)
      if (existing) return existing
    }
    const [count] = await tx.select({ count: sql<number>`count(*)::int` }).from(scheduledWorkflows)
      .where(and(owned(input), inArray(scheduledWorkflows.status, ['active', 'error'])))
    if ((count?.count ?? 0) >= env.SCHEDULE_MAX_PER_USER) throw new ScheduleInputError('Active schedule limit reached')
    await tx.insert(endUsers).values({ orgId: input.orgId, id: input.endUserId }).onConflictDoNothing()
    const [row] = await tx.insert(scheduledWorkflows).values({
      orgId: input.orgId, agentId: input.agentId, endUserId: input.endUserId,
      title: input.title.trim(), prompt: input.prompt.trim(), timezone: input.timezone,
      cronExpression, runAt: input.runAt ?? null, nextRunAt, nextAttemptAt: nextRunAt, idempotencyKey,
    }).returning()
    return row!
  })
}

export async function listSchedules(scope: ScheduleScope, status?: string, limit = 50, offset = 0) {
  return db.select().from(scheduledWorkflows).where(and(owned(scope), status ? eq(scheduledWorkflows.status, status) : undefined))
    .orderBy(scheduledWorkflows.nextRunAt, scheduledWorkflows.id).limit(Math.min(200, Math.max(1, limit))).offset(Math.max(0, offset))
}

export async function getSchedule(scope: ScheduleScope, id: string): Promise<ScheduleRow | null> {
  const [row] = await db.select().from(scheduledWorkflows).where(and(owned(scope), eq(scheduledWorkflows.id, id))).limit(1)
  return row ?? null
}

export async function listScheduleRuns(scope: ScheduleScope, id: string, limit = 50, offset = 0) {
  if (!await getSchedule(scope, id)) return null
  return db.select(getTableColumns(scheduledRuns)).from(scheduledRuns).innerJoin(scheduledWorkflows, eq(scheduledWorkflows.id, scheduledRuns.scheduleId))
    .where(and(eq(scheduledRuns.scheduleId, id), owned(scope))).orderBy(desc(scheduledRuns.scheduledFor))
    .limit(Math.min(200, Math.max(1, limit))).offset(Math.max(0, offset))
}

export async function cancelSchedule(scope: ScheduleScope, id: string): Promise<boolean> {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(scheduledWorkflows).where(and(owned(scope), eq(scheduledWorkflows.id, id))).limit(1).for('update')
    if (!row) return false
    if (row.status === 'completed') return false
    await tx.update(scheduledWorkflows).set({ status: 'cancelled', leaseToken: null, leasedUntil: null, updatedAt: new Date() }).where(eq(scheduledWorkflows.id, id))
    const deliveries = tx.select({ id: scheduledRuns.deliveryReminderId }).from(scheduledRuns).where(eq(scheduledRuns.scheduleId, id))
    await tx.update(reminders).set({ status: 'cancelled', claimUntil: null, claimToken: null, updatedAt: new Date() })
      .where(and(inArray(reminders.id, deliveries), inArray(reminders.status, ['scheduled', 'firing', 'error'])))
    await tx.update(scheduledRuns).set({ status: 'cancelled', completedAt: new Date() })
      .where(and(eq(scheduledRuns.scheduleId, id), inArray(scheduledRuns.status, ['running', 'generated', 'error'])))
    return true
  })
}

export async function retrySchedule(scope: ScheduleScope, id: string): Promise<boolean> {
  const now = new Date()
  const rows = await db.update(scheduledWorkflows).set({ status: 'active', attemptCount: 0, nextAttemptAt: now, leaseToken: null, leasedUntil: null, lastError: null, updatedAt: now })
    .where(and(owned(scope), eq(scheduledWorkflows.id, id), or(eq(scheduledWorkflows.status, 'error'),
      and(eq(scheduledWorkflows.status, 'active'), gte(scheduledWorkflows.attemptCount, env.SCHEDULE_MAX_ATTEMPTS), lte(scheduledWorkflows.leasedUntil, now)))))
    .returning({ id: scheduledWorkflows.id })
  return rows.length > 0
}

function claimOwned(row: ScheduleRow) {
  return and(eq(scheduledWorkflows.id, row.id), eq(scheduledWorkflows.status, 'active'),
    eq(scheduledWorkflows.leaseToken, row.leaseToken!), gte(scheduledWorkflows.leasedUntil, new Date()))
}

async function claimDue(leaseMs: number): Promise<{ schedule: ScheduleRow; run: RunRow } | null> {
  const now = new Date()
  return db.transaction(async tx => {
    const exhausted = await tx.update(scheduledWorkflows).set({ status: 'error', leaseToken: null, leasedUntil: null, lastError: 'Scheduled workflow exhausted its attempt budget', updatedAt: now })
      .where(and(eq(scheduledWorkflows.status, 'active'), gte(scheduledWorkflows.attemptCount, env.SCHEDULE_MAX_ATTEMPTS),
        or(isNull(scheduledWorkflows.leasedUntil), lte(scheduledWorkflows.leasedUntil, now)))).returning({ id: scheduledWorkflows.id, nextRunAt: scheduledWorkflows.nextRunAt })
    for (const row of exhausted) await tx.update(scheduledRuns).set({ status: 'error', lastError: 'Worker lease expired after the last attempt' })
      .where(and(eq(scheduledRuns.scheduleId, row.id), eq(scheduledRuns.scheduledFor, row.nextRunAt), inArray(scheduledRuns.status, ['running', 'generated'])))
    const [due] = await tx.select().from(scheduledWorkflows).where(and(eq(scheduledWorkflows.status, 'active'),
      lte(scheduledWorkflows.nextRunAt, now), lte(scheduledWorkflows.nextAttemptAt, now), lt(scheduledWorkflows.attemptCount, env.SCHEDULE_MAX_ATTEMPTS),
      or(isNull(scheduledWorkflows.leasedUntil), lte(scheduledWorkflows.leasedUntil, now))))
      .orderBy(scheduledWorkflows.nextAttemptAt, scheduledWorkflows.id).limit(1).for('update', { skipLocked: true })
    if (!due) return null
    const [schedule] = await tx.update(scheduledWorkflows).set({ leaseToken: randomUUID(), leasedUntil: new Date(now.getTime() + leaseMs),
      attemptCount: due.attemptCount + 1, updatedAt: now }).where(eq(scheduledWorkflows.id, due.id)).returning()
    const [run] = await tx.insert(scheduledRuns).values({ scheduleId: due.id, scheduledFor: due.nextRunAt, attempts: 1 })
      .onConflictDoUpdate({ target: [scheduledRuns.scheduleId, scheduledRuns.scheduledFor], set: {
        attempts: sql`${scheduledRuns.attempts} + 1`, status: sql`CASE WHEN ${scheduledRuns.responseText} IS NULL THEN 'running' ELSE 'generated' END`, lastError: null,
      } }).returning()
    return { schedule: schedule!, run: run! }
  })
}

async function ensureConversation(schedule: ScheduleRow, run: RunRow): Promise<string> {
  if (run.conversationId) return run.conversationId
  return db.transaction(async tx => {
    const [owned] = await tx.select({ id: scheduledWorkflows.id }).from(scheduledWorkflows).where(claimOwned(schedule)).limit(1).for('update')
    if (!owned) throw new Error('Scheduled workflow claim lost')
    const [conversation] = await tx.insert(conversations).values({ agentId: schedule.agentId, endUserId: schedule.endUserId, visibility: 'private' }).returning({ id: conversations.id })
    await tx.update(scheduledRuns).set({ conversationId: conversation!.id }).where(eq(scheduledRuns.id, run.id))
    return conversation!.id
  })
}

async function completeRun(schedule: ScheduleRow, run: RunRow, responseText: string): Promise<void> {
  const now = new Date()
  await db.transaction(async tx => {
    const [owned] = await tx.select({ id: scheduledWorkflows.id }).from(scheduledWorkflows).where(claimOwned(schedule)).limit(1).for('update')
    if (!owned) return
    const dueAt = new Date(now.getTime() + 1000)
    const idempotencyKey = createHash('sha256').update(`scheduled-run:${run.id}`).digest('hex')
    const reminderId = randomUUID()
    // The durable delivery handoff and occurrence completion commit together.
    // If this transaction rolls back, a retry reuses the saved generated result.
    await tx.insert(reminders).values({ id: reminderId, orgId: schedule.orgId, agentId: schedule.agentId, endUserId: schedule.endUserId,
      title: schedule.title, message: responseText, dueAt, scheduledFor: dueAt, nextFireAt: dueAt, timezone: schedule.timezone, source: 'api', idempotencyKey })
    await tx.update(scheduledRuns).set({ status: 'completed', deliveryReminderId: reminderId, completedAt: now, lastError: null }).where(eq(scheduledRuns.id, run.id))
    const nextRunAt = schedule.cronExpression ? nextCronOccurrence(schedule.cronExpression, schedule.timezone, new Date(Math.max(now.getTime(), run.scheduledFor.getTime()))) : null
    await tx.update(scheduledWorkflows).set({ status: nextRunAt ? 'active' : 'completed', leaseToken: null, leasedUntil: null,
      attemptCount: 0, lastError: null, updatedAt: now, ...(nextRunAt ? { nextRunAt, nextAttemptAt: nextRunAt } : {}) }).where(eq(scheduledWorkflows.id, schedule.id))
  })
}

async function failRun(schedule: ScheduleRow, run: RunRow): Promise<void> {
  const now = new Date()
  await db.transaction(async tx => {
    const [owned] = await tx.select({ id: scheduledWorkflows.id }).from(scheduledWorkflows).where(claimOwned(schedule)).limit(1).for('update')
    if (!owned) return
    const retry = schedule.attemptCount < env.SCHEDULE_MAX_ATTEMPTS
    const error = 'Scheduled workflow failed; inspect agent configuration and retry after correcting the cause'
    await tx.update(scheduledRuns).set({ status: 'error', lastError: error }).where(eq(scheduledRuns.id, run.id))
    await tx.update(scheduledWorkflows).set({ status: retry ? 'active' : 'error', leaseToken: null, leasedUntil: null, lastError: error, updatedAt: now,
      nextAttemptAt: new Date(now.getTime() + Math.min(2 ** schedule.attemptCount, 240) * 60_000) }).where(eq(scheduledWorkflows.id, schedule.id))
  })
}

export async function runScheduleTick(options: { signal?: AbortSignal } = {}): Promise<number> {
  let count = 0
  const leaseMs = env.SCHEDULE_CLAIM_LEASE_MS
  for (; count < env.SCHEDULE_BATCH; count++) {
    if (options.signal?.aborted || (options.signal && !env.SCHEDULE_SCHEDULER_ENABLED)) break
    const claimed = await claimDue(leaseMs)
    if (!claimed) break
    const { schedule, run } = claimed
    const controller = new AbortController()
    const abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    const renew = async () => {
      const rows = await db.update(scheduledWorkflows).set({ leasedUntil: new Date(Date.now() + leaseMs), updatedAt: new Date() })
        .where(claimOwned(schedule)).returning({ id: scheduledWorkflows.id })
      if (!rows.length) controller.abort()
    }
    const timer = setInterval(() => { void renew().catch(() => controller.abort()) }, Math.max(250, Math.floor(leaseMs / 3)))
    timer.unref()
    try {
      let responseText = run.responseText
      if (!responseText) {
        const rate = await checkRateLimit(`org:${schedule.orgId}`, env.RATE_LIMIT_PER_ORG, env.RATE_LIMIT_WINDOW_SECONDS)
        if (!rate.allowed) throw new Error('Organization rate limit exceeded')
        const [agent] = await db.select().from(agents).where(and(eq(agents.id, schedule.agentId), eq(agents.orgId, schedule.orgId))).limit(1)
        if (!agent) throw new Error('Scheduled agent no longer exists')
        const conversationId = await ensureConversation(schedule, run)
        const { prepareChatTurn, runPrepared } = await import('./chat')
        const prepared = await prepareChatTurn({ agent, endUserId: schedule.endUserId, conversationId,
          timezone: schedule.timezone, visibility: 'private', execution: 'scheduled', requestKey: `schedule:${run.id}`,
          message: `Execute this existing user-requested scheduled task for this occurrence only. Do not create or change schedules or reminders.\nScheduled occurrence: ${run.scheduledFor.toISOString()}\nTask: ${schedule.prompt}` })
        const result = await runPrepared(prepared, { signal: controller.signal })
        if (result.finishReason !== 'stop' || !result.answer.trim()) throw new Error('Scheduled agent did not complete')
        if (result.actions.some(action => action.status === 'error')) throw new Error('Scheduled workflow required action failed')
        responseText = result.answer.trim().slice(0, 4000)
        await db.transaction(async tx => {
          const [owned] = await tx.select({ id: scheduledWorkflows.id }).from(scheduledWorkflows).where(claimOwned(schedule)).limit(1).for('update')
          if (!owned) throw new Error('Scheduled workflow claim lost')
          await tx.update(scheduledRuns).set({ responseText, messageId: result.messageId, status: 'generated' }).where(eq(scheduledRuns.id, run.id))
        })
      }
      if (controller.signal.aborted) throw new Error('Scheduled workflow aborted')
      await completeRun(schedule, run, responseText)
    } catch (error) {
      // User prompts, provider errors and credentials are not written to logs.
      logError('schedule.run_failed', error, { resourceId: schedule.id, relatedResourceId: run.id })
      await failRun(schedule, run).catch(() => {})
    } finally {
      clearInterval(timer)
      options.signal?.removeEventListener('abort', abort)
    }
  }
  return count
}

let intervalMs: number | undefined
let timer: NodeJS.Timeout | undefined
let active: Promise<number> | undefined
let shutdown: AbortController | undefined
export function startScheduleScheduler(): void {
  // Refresh polling without aborting a delivery already in progress.
  const interval = env.SCHEDULE_SCHEDULER_ENABLED ? env.SCHEDULE_POLL_INTERVAL_MS : undefined
  if (interval === intervalMs) return
  if (timer) clearInterval(timer)
  intervalMs = interval
  if (!interval) return
  shutdown ??= new AbortController()
  const signal = shutdown.signal
  const tick = () => {
    if (active || signal.aborted) return
    active = runScheduleTick({ signal }).catch(error => { logError('schedule.poll_failed', error); return 0 }).finally(() => { active = undefined })
  }
  timer = setInterval(tick, interval)
  timer.unref()
  tick()
}

export async function stopScheduleScheduler(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  intervalMs = undefined
  shutdown?.abort()
  shutdown = undefined
  await active
}
