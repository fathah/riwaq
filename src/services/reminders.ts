import { logError } from '../lib/log-error'
import { createHash, randomUUID } from 'node:crypto'
import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { agentChannels, agents, channelSessions, conversations, endUserIdentities, endUsers, messages, organizations, reminderDeliveries, reminders } from '../db/schema'
import { z } from 'zod'
import { complete, type Usage } from '../lib/llm'
import { resolveLlmConfig } from './llm-config'
import { recordBackgroundUsage } from './usage'
import { decryptSecret } from '../lib/crypto'
import { postSignedWebhook } from '../lib/webhook'
import { sendTelegramMessage } from '../lib/telegram'
import { nextReminderOccurrence, parseReminderDateTime, validTimezone, type Recurrence } from '../lib/reminder-time'
import { env } from '../env'

export type { Recurrence } from '../lib/reminder-time'
export type ReminderRow = typeof reminders.$inferSelect
export type ReminderScope = { orgId: string; agentId: string; endUserId: string }
export class ReminderInputError extends Error {}
const activeStatuses = ['scheduled', 'firing', 'error']

export type CreateReminderInput = {
  orgId: string
  agentId: string
  endUserId?: string
  title: string
  message?: string
  prompt?: string
  dueAt: Date
  timezone?: string
  recurrence?: Recurrence | null
  source?: 'api' | 'auto' | 'tool'
  idempotencyKey?: string
  sourceTurnId?: string
}

function idempotencyHash(input: CreateReminderInput): string | null {
  return input.idempotencyKey ? createHash('sha256').update(JSON.stringify([
    input.orgId, input.agentId, input.endUserId ?? null, input.source ?? 'api', input.idempotencyKey,
  ])).digest('hex') : null
}

export async function createReminder(input: CreateReminderInput): Promise<ReminderRow> {
  const timezone = input.timezone ?? 'UTC'
  if (!input.title.trim() || input.title.length > 200) throw new ReminderInputError('title must contain 1–200 characters')
  if (!validTimezone(timezone)) throw new ReminderInputError('timezone must be a valid IANA timezone')
  if (!Number.isFinite(input.dueAt.getTime())) throw new ReminderInputError('dueAt must be a valid date')
  if ((input.message?.length ?? 0) > 4000 || (input.prompt?.length ?? 0) > 4000) throw new ReminderInputError('reminder body must be at most 4000 characters')
  if (input.recurrence && !['daily', 'weekly', 'monthly', 'yearly'].includes(input.recurrence)) throw new ReminderInputError('invalid recurrence')
  const idempotencyKey = idempotencyHash(input)
  return db.transaction(async (tx) => {
    // Serialize creation for this owner so concurrent requests cannot exceed the cap.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([input.orgId, input.agentId, input.endUserId ?? null])}, 0))`)
    const [agent] = await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.id, input.agentId), eq(agents.orgId, input.orgId))).limit(1)
    if (!agent) throw new ReminderInputError('agent not found')
    if (idempotencyKey) {
      const [existing] = await tx.select().from(reminders).where(eq(reminders.idempotencyKey, idempotencyKey)).limit(1)
      if (existing) return existing
    }
    if (input.dueAt.getTime() <= Date.now()) throw new ReminderInputError('dueAt must be in the future')
    if (input.endUserId) {
      const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(reminders).where(and(
        eq(reminders.orgId, input.orgId), eq(reminders.agentId, input.agentId), eq(reminders.endUserId, input.endUserId), inArray(reminders.status, activeStatuses),
      ))
      if ((count?.total ?? 0) >= env.REMINDER_MAX_PER_USER) throw new ReminderInputError('active reminder limit reached')
      await tx.insert(endUsers).values({ orgId: input.orgId, id: input.endUserId }).onConflictDoNothing()
    }
    const [row] = await tx.insert(reminders).values({
      orgId: input.orgId, agentId: input.agentId, endUserId: input.endUserId ?? null,
      title: input.title.trim(), message: input.message ?? (input.prompt ? null : input.title.trim()), prompt: input.prompt ?? null,
      dueAt: input.dueAt, scheduledFor: input.dueAt, nextFireAt: input.dueAt, timezone,
      recurrence: input.recurrence ?? null, source: input.source ?? 'api', idempotencyKey, sourceTurnId: input.sourceTurnId ?? null,
    }).returning()
    return row!
  })
}

export async function createUserReminder(input: CreateReminderInput & ReminderScope): Promise<ReminderRow> {
  if (!await hasPrivateReminderDestination(input)) {
    throw new ReminderInputError('No delivery route is available. Use a connected private Telegram chat, a reminder webhook, or a private WhatsApp chat with an approved reminder template for later delivery, then try again.')
  }
  return createReminder({ ...input, source: 'tool' })
}

/** Shared preflight for user-created scheduled work. Group-only sessions never
 * provide a personal delivery destination. Transports are resolved again at send. */
export async function hasPrivateReminderDestination(input: ReminderScope & { dueAt?: Date; recurrence?: string | null }): Promise<boolean> {
  const [org] = await db.select({ url: organizations.webhookUrl, secret: organizations.webhookSecret }).from(organizations)
    .where(eq(organizations.id, input.orgId)).limit(1)
  const telegram = org?.url ? null : await privateTelegramDestination(input)
  const whatsapp = org?.url || telegram ? null : await (await import('./whatsapp')).privateWhatsAppDestination(input)
  return !!((org?.url && org.secret) || telegram || whatsapp)
}

export async function listReminders(agentId: string, status: string | undefined, limit: number, offset: number) {
  return db.select().from(reminders).where(and(eq(reminders.agentId, agentId), status ? eq(reminders.status, status) : undefined))
    .orderBy(reminders.scheduledFor).limit(limit).offset(offset)
}

function userScope(scope: ReminderScope) {
  return and(eq(reminders.orgId, scope.orgId), eq(reminders.agentId, scope.agentId), eq(reminders.endUserId, scope.endUserId))
}

export async function listUserReminders(scope: ReminderScope, status?: string, limit = 50): Promise<ReminderRow[]> {
  return db.select().from(reminders).where(and(userScope(scope), status ? eq(reminders.status, status) : inArray(reminders.status, activeStatuses)))
    .orderBy(reminders.scheduledFor).limit(Math.max(1, Math.min(limit, 100)))
}

export async function getReminder(agentId: string, id: string) {
  const [row] = await db.select().from(reminders).where(and(eq(reminders.id, id), eq(reminders.agentId, agentId))).limit(1)
  return row ?? null
}

export async function cancelReminder(agentId: string, id: string, scope?: ReminderScope): Promise<boolean> {
  const cancelled = await db.update(reminders).set({ status: 'cancelled', claimUntil: null, claimToken: null, updatedAt: new Date() })
    .where(and(eq(reminders.id, id), eq(reminders.agentId, agentId), inArray(reminders.status, activeStatuses), scope ? userScope(scope) : undefined))
    .returning({ id: reminders.id })
  return cancelled.length > 0
}

export async function cancelUserReminder(scope: ReminderScope, id: string): Promise<boolean> {
  if (await cancelReminder(scope.agentId, id, scope)) return true
  // A repeated tool call after an interrupted turn must report the same result.
  const [cancelled] = await db.select({ id: reminders.id }).from(reminders)
    .where(and(userScope(scope), eq(reminders.id, id), eq(reminders.status, 'cancelled'))).limit(1)
  return !!cancelled
}

export async function retryReminder(agentId: string, id: string): Promise<boolean> {
  const now = new Date()
  const retried = await db.update(reminders).set({
    status: 'scheduled', attemptCount: 0, nextFireAt: now, claimUntil: null, claimToken: null, updatedAt: now,
  }).where(and(eq(reminders.id, id), eq(reminders.agentId, agentId), or(eq(reminders.status, 'error'),
    and(eq(reminders.status, 'firing'), or(isNull(reminders.claimUntil), lte(reminders.claimUntil, now))),
  ))).returning({ id: reminders.id })
  return retried.length > 0
}

export async function listDeliveries(reminderId: string, limit: number, offset: number) {
  return db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, reminderId))
    .orderBy(desc(reminderDeliveries.firedAt)).limit(limit).offset(offset)
}

function ownedClaim(r: ReminderRow) {
  return and(eq(reminders.id, r.id), eq(reminders.status, 'firing'), eq(reminders.claimToken, r.claimToken!), gte(reminders.claimUntil, new Date()))
}

/** Claim one at a time so a large batch never lets waiting claims expire. */
async function claimDue(leaseMs: number): Promise<ReminderRow | null> {
  const now = new Date()
  return db.transaction(async (tx) => {
    const expired = and(eq(reminders.status, 'firing'), or(isNull(reminders.claimUntil), lte(reminders.claimUntil, now)))
    await tx.update(reminders).set({ status: 'error', claimUntil: null, claimToken: null, updatedAt: now })
      .where(and(expired, gte(reminders.attemptCount, env.REMINDER_MAX_ATTEMPTS)))
    const [due] = await tx.select({ id: reminders.id }).from(reminders).where(and(
      lt(reminders.attemptCount, env.REMINDER_MAX_ATTEMPTS),
      or(and(eq(reminders.status, 'scheduled'), lte(reminders.nextFireAt, now)), expired),
    )).orderBy(reminders.nextFireAt).limit(1).for('update', { skipLocked: true })
    if (!due) return null
    const [row] = await tx.update(reminders).set({
      status: 'firing', claimToken: randomUUID(), claimUntil: new Date(now.getTime() + leaseMs),
      attemptCount: sql`${reminders.attemptCount} + 1`, updatedAt: now,
    }).where(eq(reminders.id, due.id)).returning()
    return row!
  })
}

export async function runReminderTick(options: { signal?: AbortSignal } = {}): Promise<number> {
  let count = 0
  const leaseMs = env.REMINDER_CLAIM_LEASE_MS
  for (; count < env.REMINDER_BATCH; count++) {
    if (options.signal?.aborted || (options.signal && !env.REMINDER_SCHEDULER_ENABLED)) break
    const r = await claimDue(leaseMs)
    if (!r) break
    const renewal = setInterval(() => {
      db.update(reminders).set({ claimUntil: new Date(Date.now() + leaseMs), updatedAt: new Date() })
        .where(ownedClaim(r)).catch((error) => logError('reminder.claim_failed', error, { resourceId: r.id }))
    }, Math.max(250, Math.floor(leaseMs / 3)))
    renewal.unref()
    try { await fireReminder(r) }
    catch (error) {
      logError('reminder.fire_failed', error, { resourceId: r.id })
      await finishDelivery(r, { status: 'failed', responseCode: null, error: 'reminder processing failed', message: r.pendingMessage ?? r.message ?? r.title, transport: null }).catch(() => {})
    } finally { clearInterval(renewal) }
  }
  return count
}

function occurrenceId(r: ReminderRow): string { return `${r.id}:${r.scheduledFor.toISOString()}` }
type Delivery = { status: 'ok' | 'failed' | 'skipped'; responseCode: number | null; error: string | null; message: string; transport: 'webhook' | 'telegram' | 'whatsapp' | null }

async function privateTelegramDestination(r: { orgId: string; agentId: string; endUserId?: string | null }) {
  if (!r.endUserId) return null
  // Resolve canonical identities after merges. Never use the last group chat or
  // infer a Telegram ID from an unverified canonical user ID.
  const rows = await db.select({ credential: agentChannels.credential, encrypted: agentChannels.credentialEncrypted, chatId: channelSessions.externalChatId })
    .from(agentChannels)
    .innerJoin(channelSessions, eq(channelSessions.channelId, agentChannels.id))
    .innerJoin(conversations, and(eq(conversations.id, channelSessions.conversationId),
      eq(conversations.agentId, agentChannels.agentId), eq(conversations.visibility, 'private'), eq(conversations.endUserId, r.endUserId)))
    .innerJoin(endUserIdentities, and(eq(endUserIdentities.orgId, agentChannels.orgId),
      eq(endUserIdentities.externalUserId, channelSessions.externalUserId), eq(endUserIdentities.provider, 'telegram'), eq(endUserIdentities.namespace, 'default')))
    .where(and(eq(agentChannels.orgId, r.orgId), eq(agentChannels.agentId, r.agentId), eq(agentChannels.provider, 'telegram'), eq(agentChannels.status, 'active'),
      eq(endUserIdentities.endUserId, r.endUserId), eq(channelSessions.externalChatId, channelSessions.externalUserId)))
    .orderBy(desc(channelSessions.updatedAt)).limit(1)
  const row = rows[0]
  return row && /^[1-9]\d*$/.test(row.chatId) ? row : null
}

async function fireReminder(r: ReminderRow): Promise<void> {
  const message = r.pendingMessage ?? await composeMessage(r)
  const [org] = await db.select({ url: organizations.webhookUrl, secret: organizations.webhookSecret, enc: organizations.webhookSecretEncrypted })
    .from(organizations).where(eq(organizations.id, r.orgId)).limit(1)
  const telegram = org?.url ? null : await privateTelegramDestination(r)
  const whatsapp = org?.url || telegram ? null : await (await import('./whatsapp')).privateWhatsAppDestination({ ...r, dueAt: new Date(), recurrence: null })
  // Persist composed text once; repeat attempts carry the same occurrence/body.
  // Check ownership immediately before delivery to respect cancellation/reclaims.
  const owned = await db.update(reminders).set({ pendingMessage: message }).where(ownedClaim(r)).returning({ id: reminders.id })
  if (!owned.length) return
  if ((!org?.url || !org.secret) && !telegram && !whatsapp) {
    await finishDelivery(r, { status: 'skipped', responseCode: null, error: org?.url ? 'webhook secret is missing' : 'no permitted private Telegram or WhatsApp delivery route for this user', message, transport: null })
    return
  }
  const transport = org?.url ? 'webhook' as const : telegram ? 'telegram' as const : 'whatsapp' as const
  try {
    if (transport === 'webhook') {
      const result = await postSignedWebhook(org!.url!, decryptSecret(org!.secret!, org!.enc), {
        type: 'reminder', reminderId: r.id, occurrenceId: occurrenceId(r), agentId: r.agentId, endUserId: r.endUserId,
        title: r.title, message, dueAt: r.dueAt.toISOString(), scheduledFor: r.scheduledFor.toISOString(), timezone: r.timezone,
        firedAt: new Date().toISOString(), recurrence: r.recurrence, source: r.source, occurrence: r.fireCount + 1,
      })
      await finishDelivery(r, { status: result.ok ? 'ok' : 'failed', responseCode: result.status, error: result.ok ? null : `webhook returned ${result.status}`, message, transport })
    } else if (transport === 'telegram') {
      await sendTelegramMessage(decryptSecret(telegram!.credential, telegram!.encrypted), { chatId: telegram!.chatId, text: message })
      await finishDelivery(r, { status: 'ok', responseCode: 200, error: null, message, transport })
    } else {
      await (await import('./whatsapp')).sendPrivateWhatsAppReminder(whatsapp!, message)
      await finishDelivery(r, { status: 'ok', responseCode: 200, error: null, message, transport })
    }
  } catch (error) {
    await finishDelivery(r, { status: 'failed', responseCode: null, error: error instanceof Error ? error.message : 'delivery failed', message, transport })
  }
}

/** Audit and transition are atomic. A stale worker cannot overwrite a newer
 * claim or resurrect a cancellation. External transports are at-least-once:
 * webhook consumers should deduplicate the stable occurrenceId in the payload. */
async function finishDelivery(r: ReminderRow, delivery: Delivery): Promise<void> {
  const now = new Date()
  await db.transaction(async (tx) => {
    const [current] = await tx.select({ id: reminders.id }).from(reminders).where(ownedClaim(r)).limit(1).for('update')
    if (!current) return
    await tx.insert(reminderDeliveries).values({ reminderId: r.id, occurrenceId: occurrenceId(r), scheduledFor: r.scheduledFor, ...delivery })
    const common = { claimUntil: null, claimToken: null, updatedAt: now }
    if (delivery.status === 'ok') {
      const next = r.recurrence ? nextReminderOccurrence(r.dueAt, r.recurrence as Recurrence, new Date(Math.max(now.getTime(), r.scheduledFor.getTime())), r.timezone) : null
      await tx.update(reminders).set({ ...common, status: next ? 'scheduled' : 'completed', fireCount: r.fireCount + 1,
        lastFiredAt: now, attemptCount: 0, pendingMessage: null, ...(next ? { nextFireAt: next, scheduledFor: next } : {}),
      }).where(eq(reminders.id, r.id))
    } else {
      const retry = delivery.status === 'failed' && r.attemptCount < env.REMINDER_MAX_ATTEMPTS
      await tx.update(reminders).set({ ...common, status: retry ? 'scheduled' : 'error',
        ...(retry ? { nextFireAt: new Date(now.getTime() + Math.min(2 ** r.attemptCount, 240) * 60_000) } : {}),
      }).where(eq(reminders.id, r.id))
    }
  })
}

async function composeMessage(r: ReminderRow): Promise<string> {
  if (r.message) return r.message
  if (!r.prompt) return r.title
  try {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, r.agentId), eq(agents.orgId, r.orgId))).limit(1)
    if (!agent) return r.title
    const llm = await resolveLlmConfig(r.orgId, { provider: agent.provider, model: agent.model })
    const system = (agent.systemPrompt?.trim() ? agent.systemPrompt.trim() + '\n\n' : '') +
      'Write a short, friendly reminder message to send to the user. Output only the message text — no preamble.'
    const result = await complete({ config: llm, system, messages: [{ role: 'user', content: r.prompt }], maxTokens: 300 })
    await recordBackgroundUsage(r.orgId, result.inputTokens, result.outputTokens).catch(() => {})
    return result.text.trim().slice(0, 4000) || r.title
  } catch (error) {
    logError('reminder.compose_failed', error, { resourceId: r.id })
    return r.title
  }
}

let intervalMs: number | undefined
let timer: NodeJS.Timeout | undefined
let currentTick: Promise<number> | undefined
let schedulerAbort: AbortController | undefined
export function startReminderScheduler(): void {
  // Refresh polling without aborting a delivery already in progress.
  const interval = env.REMINDER_SCHEDULER_ENABLED ? env.REMINDER_POLL_INTERVAL_MS : undefined
  if (interval === intervalMs) return
  if (timer) clearInterval(timer)
  intervalMs = interval
  if (!interval) return
  schedulerAbort ??= new AbortController()
  const signal = schedulerAbort.signal
  const tick = () => {
    if (currentTick || signal.aborted) return
    currentTick = runReminderTick({ signal })
    currentTick.catch((error) => logError('reminder.poll_failed', error)).finally(() => { currentTick = undefined })
  }
  timer = setInterval(tick, interval)
  timer.unref()
  tick()
  console.log(`[reminders] scheduler running (every ${env.REMINDER_POLL_INTERVAL_MS}ms)`)
}
export async function stopReminderScheduler(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  intervalMs = undefined
  schedulerAbort?.abort()
  schedulerAbort = undefined
  // Finish the current delivery before closing the database; don't claim more.
  await currentTick?.catch(() => {})
}

const REMINDER_EXTRACT_SYSTEM = `Extract concrete future commitments for reminder scheduling from the user's message.
Return ONLY a JSON array. Each item: {"title": string, "dueAt": "YYYY-MM-DDTHH:mm:ss with timezone offset", "timezone": "IANA timezone", "recurrence": "daily"|"weekly"|"monthly"|"yearly"|null}.
Use the provided current instant and timezone to resolve today, tomorrow, weekdays and relative durations such as "in 30 minutes". Preserve explicit hours, minutes and offsets. If a date has no time, omit it: the assistant must clarify the time before creating a reminder. Use the supplied timezone unless the user explicitly names another. Only include concrete future dates/commitments with an explicit time or relative duration. Do not invent a date or time for vague requests. If nothing concrete, return []. No prose.`

export type ExtractedReminder = { title: string; dueAt: Date; timezone: string; recurrence: Recurrence | null }
const modelReminderSchema = z.array(z.object({
  title: z.string().trim().min(1).max(200),
  dueAt: z.string().max(40).regex(/T\d{2}:\d{2}/),
  timezone: z.string().max(100).refine(validTimezone).optional(),
  recurrence: z.enum(['daily', 'weekly', 'monthly', 'yearly']).nullable().optional(),
}).strict()).max(100)

/** Keep best-effort parsing for legacy inputs. A durable extraction must validate
 * the entire model response before saving any slot, including an empty plan. */
export function parseReminderExtractions(raw: string, now: Date, horizonDays: number, timezone = 'UTC', requireTime = false, strict = false): ExtractedReminder[] {
  let parsed: unknown
  if (strict) {
    try { parsed = JSON.parse(raw) } catch { throw new Error('Invalid reminder extraction JSON') }
    const validated = modelReminderSchema.safeParse(parsed)
    if (!validated.success) throw new Error('Invalid reminder extraction response')
    parsed = validated.data
  } else {
    const start = raw.indexOf('['), end = raw.lastIndexOf(']')
    if (start === -1 || end < start) return []
    try { parsed = JSON.parse(raw.slice(start, end + 1)) } catch { return [] }
  }
  if (!Array.isArray(parsed)) return []
  const out: ExtractedReminder[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    const title = typeof value.title === 'string' ? value.title.trim() : ''
    const zone = typeof value.timezone === 'string' ? value.timezone : timezone
    const datetime = typeof value.dueAt === 'string' ? value.dueAt : typeof value.dueDate === 'string' ? value.dueDate : ''
    if (requireTime && !datetime.includes('T')) continue
    const dueAt = parseReminderDateTime(datetime, zone)
    if (strict && !dueAt) throw new Error('Invalid reminder extraction date')
    if (!title || !dueAt || dueAt.getTime() <= now.getTime() || dueAt.getTime() - now.getTime() > horizonDays * 86_400_000) continue
    const recurrence = typeof value.recurrence === 'string' && ['daily', 'weekly', 'monthly', 'yearly'].includes(value.recurrence) ? value.recurrence as Recurrence : null
    out.push({ title: title.slice(0, 200), dueAt, timezone: zone, recurrence })
  }
  return out
}

function reminderFingerprint(value: { title: string; dueAt: Date; recurrence: string | null }): string {
  return JSON.stringify([value.title.trim().toLowerCase().replace(/\s+/g, ' '), value.dueAt.toISOString(), value.recurrence])
}

const extractionPlanSchema = z.object({
  version: z.literal(1),
  items: z.array(z.object({
    title: z.string().min(1).max(200), dueAt: z.string().max(40).datetime(),
    timezone: z.string().max(100).refine(validTimezone), recurrence: z.enum(['daily', 'weekly', 'monthly', 'yearly']).nullable(),
    adoptedReminderId: z.string().uuid().optional(),
  }).strict()).max(100),
}).strict()

type PlannedReminder = ExtractedReminder & { adoptedReminderId?: string }

function parseExtractionPlan(value: unknown): PlannedReminder[] {
  const serialized = JSON.stringify(value)
  if (!serialized || serialized.length > 64_000) throw new Error('Saved reminder extraction plan is invalid or too large')
  const plan = extractionPlanSchema.parse(value)
  return plan.items.map(item => ({ ...item, dueAt: new Date(item.dueAt) }))
}

export async function extractReminders(opts: ReminderScope & {
  userMessage: string; llm: Parameters<typeof complete>[0]['config']; now?: Date; timezone?: string; sourceTurnId?: string
  onUsage?: (usage: Usage) => void
}): Promise<Usage> {
  const [source] = opts.sourceTurnId ? await db.select({ createdAt: messages.createdAt, content: messages.content, plan: messages.reminderExtractionPlan }).from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(agents, eq(agents.id, conversations.agentId))
    .where(and(eq(messages.id, opts.sourceTurnId), eq(messages.role, 'user'),
      eq(conversations.agentId, opts.agentId), eq(conversations.endUserId, opts.endUserId), eq(agents.orgId, opts.orgId)))
    .limit(1) : []
  if (opts.sourceTurnId && !source) throw new Error('Reminder source turn not found in this user scope')
  const now = source?.createdAt ?? opts.now ?? new Date(), timezone = opts.timezone ?? 'UTC'
  let usage: Usage = { inputTokens: 0, outputTokens: 0 }
  let candidates: PlannedReminder[]
  if (source?.plan !== null && source?.plan !== undefined) {
    candidates = parseExtractionPlan(source.plan)
  } else {
    const legacy = opts.sourceTurnId ? await db.select().from(reminders)
      .where(and(userScope(opts), eq(reminders.source, 'auto'), eq(reminders.sourceTurnId, opts.sourceTurnId)))
      .orderBy(reminders.createdAt, reminders.id).limit(101) : []
    if (legacy.length > 100) throw new Error('Legacy reminder extraction exceeds the plan limit; review is required')
    if (legacy.length) {
      // Older workers saved fingerprint keys without an extraction plan. Adopt
      // their actual schedules, including cancelled/completed ones, rather than
      // asking the model to invent replacement dates during an upgrade replay.
      candidates = legacy.map(row => ({ title: row.title, dueAt: row.dueAt, timezone: row.timezone,
        recurrence: row.recurrence as Recurrence | null, adoptedReminderId: row.id }))
    } else {
      const result = await complete({ config: opts.llm, system: REMINDER_EXTRACT_SYSTEM,
        messages: [{ role: 'user', content: `Current instant: ${now.toISOString()}\nTimezone: ${timezone}\n\n${source?.content ?? opts.userMessage}` }], maxTokens: 600 })
      usage = { inputTokens: result.inputTokens, outputTokens: result.outputTokens }
      opts.onUsage?.(usage)
      if (result.finishReason !== 'stop' || result.toolCalls?.length) throw new Error('Incomplete reminder extraction response')
      candidates = parseReminderExtractions(result.text, now, env.REMINDER_MAX_HORIZON_DAYS, timezone, true, true)
    }
    if (opts.sourceTurnId) {
      const plan = { version: 1 as const, items: candidates.map(item => ({ ...item, dueAt: item.dueAt.toISOString() })) }
      // Persist even an empty extraction before any schedule. Concurrent workers
      // may both call the model; only the first committed plan is authoritative.
      parseExtractionPlan(plan)
      const saved = await db.update(messages).set({ reminderExtractionPlan: plan })
        .where(and(eq(messages.id, opts.sourceTurnId), isNull(messages.reminderExtractionPlan))).returning({ id: messages.id })
      if (!saved.length) {
        const [winner] = await db.select({ plan: messages.reminderExtractionPlan }).from(messages).where(eq(messages.id, opts.sourceTurnId)).limit(1)
        if (!winner || winner.plan === null) throw new Error('Reminder source turn disappeared before plan persistence')
        candidates = parseExtractionPlan(winner.plan)
      }
    }
  }
  if (!candidates.length) return usage
  const existing = await db.select().from(reminders).where(and(userScope(opts), inArray(reminders.status, activeStatuses))).limit(env.REMINDER_MAX_PER_USER)
  const countedIds = new Set(existing.map(row => row.id))
  const seen = new Set(existing.map(reminderFingerprint))
  let budget = env.REMINDER_MAX_PER_USER - existing.length
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.adoptedReminderId) continue
    if (budget <= 0) break
    const fingerprint = reminderFingerprint(candidate)
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    try {
      const row = await createReminder({ ...candidate, orgId: opts.orgId, agentId: opts.agentId, endUserId: opts.endUserId,
        message: `Reminder: ${candidate.title}`, source: 'auto', sourceTurnId: opts.sourceTurnId,
        // Freeze each source turn's extraction slot on first success. A model
        // retry may paraphrase a title or change a date; neither authorizes a
        // second schedule, even if the first reminder has since been cancelled.
        idempotencyKey: opts.sourceTurnId ? `${opts.sourceTurnId}:slot:${index}` : fingerprint,
      })
      // Idempotent replays can return cancelled/completed slots or active rows
      // already counted above. Only a newly counted active row consumes room.
      if (activeStatuses.includes(row.status) && !countedIds.has(row.id)) {
        countedIds.add(row.id)
        budget--
      }
    } catch (error) { if (!(error instanceof ReminderInputError)) throw error }
  }
  return usage
}
