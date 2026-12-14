import { logError } from '../lib/log-error'
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, ne, or } from 'drizzle-orm'
import { db, sql } from '../db/client'
import { agentChannels, agents, channelEvents, channelSessions, conversations, endUserIdentities } from '../db/schema'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../lib/crypto'
import { checkRateLimit } from '../lib/rate-limit'
import { env } from '../env'
import { isUuid } from '../lib/uuid'
import {
  hashWhatsAppVerifyToken, parseWhatsAppWebhook, sendWhatsAppMessage, splitWhatsAppText,
  verifyWhatsAppPhone, verifyWhatsAppSignature, verifyWhatsAppToken, whatsappConnectSchema,
  whatsappCredentialSchema, whatsappEventSchema, withinWhatsAppWindow,
  whatsappUpdateSchema,
  type WhatsAppCredential,
} from '../lib/whatsapp'
import { conversationForChannel } from './channels'
import { prepareChatTurn, runPrepared } from './chat'
import { currentEventOwner, resolvePlatformIdentity } from './users'

export class WhatsAppChannelError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

export function openWhatsAppCredential(row: { credential: string; credentialEncrypted: boolean }): WhatsAppCredential {
  return whatsappCredentialSchema.parse(JSON.parse(decryptSecret(row.credential, row.credentialEncrypted)))
}

export async function getWhatsAppChannel(id: string) {
  if (!isUuid(id)) return null
  const [channel] = await db.select().from(agentChannels).where(and(eq(agentChannels.id, id),
    eq(agentChannels.provider, 'whatsapp'), eq(agentChannels.status, 'active'))).limit(1)
  return channel ?? null
}

export async function connectWhatsAppChannel(input: { orgId: string; agentId: string; connection: unknown }) {
  const value = whatsappConnectSchema.parse(input.connection)
  const [existing] = await db.select({ id: agentChannels.id }).from(agentChannels)
    .where(and(eq(agentChannels.agentId, input.agentId), eq(agentChannels.provider, 'whatsapp'))).limit(1)
  if (existing) throw new WhatsAppChannelError('This agent already has a WhatsApp connection. Disconnect it before adding another.', 409)
  const phone = await verifyWhatsAppPhone(value.phoneNumberId, value)
  if (phone.id !== value.phoneNumberId) throw new WhatsAppChannelError('WhatsApp returned a different phone number ID', 502)
  const { phoneNumberId, verifyToken, ...stored } = value
  const credential = { ...stored, verifyTokenHash: hashWhatsAppVerifyToken(verifyToken) }
  try {
    const [channel] = await db.insert(agentChannels).values({ orgId: input.orgId, agentId: input.agentId,
      provider: 'whatsapp', externalId: phoneNumberId, displayName: phone.verified_name ?? phone.display_phone_number ?? 'WhatsApp',
      externalUsername: phone.display_phone_number ?? null, credential: encryptSecret(JSON.stringify(credential)),
      credentialEncrypted: encryptionEnabled(), status: 'active',
    }).returning({ id: agentChannels.id, agentId: agentChannels.agentId, provider: agentChannels.provider,
      displayName: agentChannels.displayName, externalUsername: agentChannels.externalUsername, status: agentChannels.status,
      lastError: agentChannels.lastError, lastReceivedAt: agentChannels.lastReceivedAt, createdAt: agentChannels.createdAt })
    return { ...channel!, webhookPath: `/webhooks/whatsapp/${channel!.id}`, groupsEnabled: value.groupsEnabled }
  } catch (error) {
    if ((error as { code?: string }).code === '23505' || (error as { cause?: { code?: string } }).cause?.code === '23505')
      throw new WhatsAppChannelError('This WhatsApp phone number is already connected', 409)
    throw error
  }
}

export async function verifyWhatsAppWebhook(id: string, token: string) {
  const channel = await getWhatsAppChannel(id)
  if (!channel || !verifyWhatsAppToken(token, openWhatsAppCredential(channel).verifyTokenHash)) return false
  return true
}

/** Rotate credentials or enable delivery capabilities without deleting the
 * channel's durable events, sessions and customer links. Concurrent changes fail
 * explicitly rather than silently restoring an older secret. */
export async function updateWhatsAppChannel(input: { orgId: string; agentId: string; channelId: string; settings: unknown }) {
  if (!isUuid(input.channelId)) throw new WhatsAppChannelError('WhatsApp channel not found', 404)
  const settings = whatsappUpdateSchema.parse(input.settings)
  const [channel] = await db.select().from(agentChannels).where(and(eq(agentChannels.id, input.channelId),
    eq(agentChannels.orgId, input.orgId), eq(agentChannels.agentId, input.agentId), eq(agentChannels.provider, 'whatsapp'))).limit(1)
  if (!channel) throw new WhatsAppChannelError('WhatsApp channel not found', 404)
  const prior = openWhatsAppCredential(channel)
  const { verifyToken, ...changes } = settings
  const merged = { ...prior, ...changes, verifyTokenHash: verifyToken ? hashWhatsAppVerifyToken(verifyToken) : prior.verifyTokenHash }
  if (merged.reminderTemplateName === null) delete merged.reminderTemplateName
  const credential = whatsappCredentialSchema.parse(merged)
  if (settings.accessToken || settings.apiVersion) {
    const phone = await verifyWhatsAppPhone(channel.externalId, credential)
    if (phone.id !== channel.externalId) throw new WhatsAppChannelError('WhatsApp returned a different phone number ID', 502)
  }
  const [updated] = await db.update(agentChannels).set({ credential: encryptSecret(JSON.stringify(credential)),
    credentialEncrypted: encryptionEnabled(), status: 'active', lastError: null, updatedAt: new Date() })
    .where(and(eq(agentChannels.id, channel.id), eq(agentChannels.credential, channel.credential)))
    .returning({ id: agentChannels.id, agentId: agentChannels.agentId, provider: agentChannels.provider, status: agentChannels.status })
  if (!updated) throw new WhatsAppChannelError('Channel settings changed; reload and retry', 409)
  return { ...updated, webhookPath: `/webhooks/whatsapp/${channel.id}`, groupsEnabled: credential.groupsEnabled }
}

/** Store the complete accepted batch before acknowledging Meta. If queue delivery
 * fails, the periodic outbox sweep finds the persisted events even after restart. */
export async function recordWhatsAppWebhook(id: string, raw: Uint8Array, signature: string | undefined): Promise<number> {
  const channel = await getWhatsAppChannel(id)
  if (!channel) throw new WhatsAppChannelError('WhatsApp channel not found', 404)
  const credential = openWhatsAppCredential(channel)
  if (!verifyWhatsAppSignature(raw, signature, credential.appSecret)) throw new WhatsAppChannelError('Invalid WhatsApp webhook signature', 401)
  let body: unknown
  try { body = JSON.parse(Buffer.from(raw).toString('utf8')) } catch { throw new WhatsAppChannelError('Invalid JSON payload') }
  const parsed = parseWhatsAppWebhook(body, channel.externalId, credential.businessAccountId)
  const events = parsed.filter(event => event.visibility === 'private' || credential.groupsEnabled)
  if (!events.length) return 0
  const unique = [...new Map(events.map(event => [event.messageId, event])).values()]
  await db.transaction(async tx => {
    const namespace = credential.businessAccountId
    // A signed message may carry both a phone number and a business-scoped ID.
    // Prefer an existing explicit phone link when no BSUID link exists. Never
    // create a second link from this hint. Conflicting owners fail verification.
    const paired = unique.flatMap(e => e.alternateSenderId ? [e.senderId, e.alternateSenderId] : [])
    if (paired.length) {
      const rows = await tx.select({ sender: endUserIdentities.externalUserId })
        .from(endUserIdentities).where(and(eq(endUserIdentities.orgId, channel.orgId),
          eq(endUserIdentities.provider, 'whatsapp'), eq(endUserIdentities.namespace, namespace),
          inArray(endUserIdentities.externalUserId, paired)))
      const linked = new Set(rows.map(r => r.sender))
      for (const event of unique) {
        if (!event.alternateSenderId || linked.has(event.senderId) || !linked.has(event.alternateSenderId)) continue
        const phone = event.alternateSenderId
        event.alternateSenderId = event.senderId
        event.senderId = phone
        event.senderKind = 'phone'
        if (event.visibility === 'private') event.chatId = phone
      }
    }
    const inserted = await tx.insert(channelEvents).values(unique.map(event => ({ channelId: id, providerEventId: event.messageId, payload: event })))
      .onConflictDoNothing({ target: [channelEvents.channelId, channelEvents.providerEventId] })
      .returning({ id: channelEvents.id, messageId: channelEvents.providerEventId })
    // Bind new messages only. Repeated webhook batches must never reassign an
    // earlier delivery or recreate a deliberately disconnected identity.
    const accepted = new Map(inserted.map(row => [row.messageId, row.id]))
    const senders = new Map<string, { displayName: string | null; ids: string[] }>()
    for (const event of unique) {
      const eventId = accepted.get(event.messageId)
      if (!eventId) continue
      const sender = senders.get(event.senderId) ?? { displayName: event.displayName, ids: [] }
      sender.ids.push(eventId)
      senders.set(event.senderId, sender)
    }
    // Acquire per-sender locks in a consistent order across overlapping batches.
    for (const senderId of [...senders.keys()].sort()) {
      const sender = senders.get(senderId)!
      const link = await resolvePlatformIdentity(tx, { orgId: channel.orgId, provider: 'whatsapp', namespace,
        externalUserId: senderId, fallbackUserId: `whatsapp:${namespace}:${senderId}`, displayName: sender.displayName })
      await tx.update(channelEvents).set({ senderIdentityId: link.id }).where(inArray(channelEvents.id, sender.ids))
    }
    await tx.update(agentChannels).set({ lastReceivedAt: new Date(), updatedAt: new Date() }).where(eq(agentChannels.id, id))
  })
  const pending = await db.select({ id: channelEvents.id }).from(channelEvents)
    .where(and(eq(channelEvents.channelId, id), inArray(channelEvents.providerEventId, unique.map(event => event.messageId)),
      inArray(channelEvents.status, ['pending', 'error'])))
  const { enqueueChannelEvent } = await import('../lib/queue')
  for (const event of pending) await enqueueChannelEvent({ eventId: event.id })
  return unique.length
}

export async function processWhatsAppEvent(eventId: string): Promise<void> {
  const [row] = await db.select({ event: channelEvents, channel: agentChannels, agent: agents }).from(channelEvents)
    .innerJoin(agentChannels, eq(agentChannels.id, channelEvents.channelId)).innerJoin(agents, eq(agents.id, agentChannels.agentId))
    .where(and(eq(channelEvents.id, eventId), eq(agentChannels.provider, 'whatsapp'))).limit(1)
  if (!row || row.event.status === 'processed' || row.channel.status !== 'active') return
  const token = randomUUID()
  const claimed = await sql`UPDATE channel_events SET dispatch_lease_token = ${token}, dispatch_lease_until = now() + interval '3 minutes', status = 'processing', last_error = NULL
    WHERE id = ${eventId} AND status <> 'processed' AND (dispatch_lease_until IS NULL OR dispatch_lease_until < now()) RETURNING id`
  if (!claimed.length) throw new WhatsAppChannelError('WhatsApp event is already processing', 409)
  let lost = false
  const renew = async () => {
    const rows = await sql`UPDATE channel_events SET dispatch_lease_until = now() + interval '3 minutes'
      WHERE id = ${eventId} AND dispatch_lease_token = ${token} AND dispatch_lease_until > now() RETURNING id`
    if (!rows.length) lost = true
  }
  const assertLease = async () => { await renew(); if (lost) throw new Error('WhatsApp event lease lost') }
  const renewal = setInterval(() => { void renew().catch(() => { lost = true }) }, 30_000)
  renewal.unref()
  try {
    const event = whatsappEventSchema.parse(row.event.payload)
    const credential = openWhatsAppCredential(row.channel)
    if (event.visibility === 'group' && !credential.groupsEnabled) throw new WhatsAppChannelError('WhatsApp group support is disabled', 409)
    const owner = () => currentEventOwner({ eventId, channelId: row.channel.id, orgId: row.agent.orgId,
      provider: 'whatsapp', namespace: credential.businessAccountId, externalUserId: event.senderId,
      alternateSenderId: event.alternateSenderId })
    const skipUnlinkedEvent = async () => {
      await sql`UPDATE channel_events SET status = 'processed', processed_at = now(),
        last_error = 'Delivery skipped because the original sender link is unavailable.',
        dispatch_lease_token = NULL, dispatch_lease_until = NULL
        WHERE id = ${eventId} AND dispatch_lease_token = ${token} AND dispatch_lease_until > now()`
    }
    const endUserId = await owner()
    if (!endUserId) return await skipUnlinkedEvent()
    let answer = row.event.responseText
    if (!answer) {
      if (!event.text) answer = 'I can currently respond to text messages. Please send your request as text.'
      else {
        const rate = await checkRateLimit(`org:${row.agent.orgId}`, env.RATE_LIMIT_PER_ORG, env.RATE_LIMIT_WINDOW_SECONDS)
        if (!rate.allowed) throw new WhatsAppChannelError(`Organization rate limit exceeded; retry in ${rate.retryAfter}s`, 429)
        const reset = event.visibility === 'private' && event.text.trim().toLowerCase() === '/new'
        const conversationId = await conversationForChannel({ channelId: row.channel.id, agentId: row.agent.id,
          externalChatId: event.chatId, externalUserId: event.visibility === 'group' ? `group:${event.senderId}` : event.senderId,
          endUserId, visibility: event.visibility, mode: reset ? 'reset' : 'turn' })
        await assertLease()
        if (reset) answer = 'Started a new conversation. What would you like to know?'
        else answer = (await runPrepared(await prepareChatTurn({ agent: row.agent, endUserId, message: event.text,
          conversationId, requestKey: `channel:${eventId}`, visibility: event.visibility }))).answer
      }
      await assertLease()
      await sql`UPDATE channel_events SET response_text = ${answer}, status = 'responding'
        WHERE id = ${eventId} AND dispatch_lease_token = ${token} AND dispatch_lease_until > now()`
    }
    const [fresh] = await db.select({ sentPartCount: channelEvents.sentPartCount }).from(channelEvents).where(eq(channelEvents.id, eventId)).limit(1)
    const parts = splitWhatsAppText(answer)
    const template = event.visibility === 'private' && !withinWhatsAppWindow((await latestPrivateWhatsAppEvent(row.channel.id, event.senderId))?.timestamp ?? null)
    for (let index = fresh?.sentPartCount ?? 0; index < parts.length; index++) {
      await assertLease()
      if (await owner() !== endUserId) return await skipUnlinkedEvent()
      await sendWhatsAppMessage(row.channel.externalId, credential, event, parts[index]!, template)
      const saved = await sql`UPDATE channel_events SET sent_part_count = ${index + 1}
        WHERE id = ${eventId} AND dispatch_lease_token = ${token} AND dispatch_lease_until > now() RETURNING id`
      if (!saved.length) throw new Error('WhatsApp event lease lost after sending')
    }
    const completed = await sql`UPDATE channel_events SET status = 'processed', processed_at = now(), last_error = NULL,
      dispatch_lease_token = NULL, dispatch_lease_until = NULL WHERE id = ${eventId} AND dispatch_lease_token = ${token} AND dispatch_lease_until > now() RETURNING id`
    if (!completed.length) throw new Error('WhatsApp event lease lost before completion')
    await db.update(agentChannels).set({ lastError: null, updatedAt: new Date() }).where(eq(agentChannels.id, row.channel.id))
  } catch (error) {
    const message = error instanceof WhatsAppChannelError ? error.message : 'WhatsApp event could not be completed; check provider configuration and retry'
    await sql`UPDATE channel_events SET status = 'error', last_error = ${message}, dispatch_lease_token = NULL, dispatch_lease_until = NULL
      WHERE id = ${eventId} AND dispatch_lease_token = ${token}`.catch(() => {})
    await db.update(agentChannels).set({ lastError: message, updatedAt: new Date() }).where(eq(agentChannels.id, row.channel.id)).catch(() => {})
    throw error
  } finally { clearInterval(renewal) }
}

type PrivateScope = { orgId: string; agentId: string; endUserId?: string | null; dueAt?: Date; recurrence?: string | null }
async function latestPrivateWhatsAppEvent(channelId: string, senderId: string) {
  const [recent] = await sql<{ id: string; timestamp: string; alternate: string | null }[]>`
    SELECT id, payload->>'timestamp' AS timestamp, payload->>'alternateSenderId' AS alternate FROM channel_events
    WHERE channel_id = ${channelId} AND payload->>'kind' = 'whatsapp_message'
      AND payload->>'visibility' = 'private' AND payload->>'senderId' = ${senderId} AND payload->>'timestamp' ~ '^[0-9]{1,12}$'
    ORDER BY (payload->>'timestamp')::numeric DESC, created_at DESC LIMIT 1`
  return recent
}

export async function privateWhatsAppDestination(scope: PrivateScope) {
  if (!scope.endUserId) return null
  // A session can survive unlinking or reassignment. Require a live link in the
  // connected business account as well as a private chat with this agent.
  const [channel] = await db.select().from(agentChannels)
    .where(and(eq(agentChannels.orgId, scope.orgId), eq(agentChannels.agentId, scope.agentId), eq(agentChannels.provider, 'whatsapp'),
      eq(agentChannels.status, 'active'))).limit(1)
  if (!channel) return null
  const credential = openWhatsAppCredential(channel)
  const namespace = credential.businessAccountId
  const sessions = await db.select({ senderId: channelSessions.externalUserId }).from(channelSessions)
    .innerJoin(conversations, and(eq(conversations.id, channelSessions.conversationId), eq(conversations.agentId, scope.agentId)))
    .innerJoin(endUserIdentities, and(eq(endUserIdentities.orgId, scope.orgId), eq(endUserIdentities.provider, 'whatsapp'),
      eq(endUserIdentities.namespace, namespace), eq(endUserIdentities.endUserId, scope.endUserId),
      eq(endUserIdentities.externalUserId, channelSessions.externalUserId)))
    .where(and(eq(channelSessions.channelId, channel.id), eq(channelSessions.externalChatId, channelSessions.externalUserId),
      eq(conversations.endUserId, scope.endUserId), eq(conversations.visibility, 'private')))
    .orderBy(desc(channelSessions.updatedAt))
  for (const { senderId } of sessions) {
    const latest = await latestPrivateWhatsAppEvent(channel.id, senderId)
    if (!latest || await currentEventOwner({ eventId: latest.id, channelId: channel.id, orgId: scope.orgId,
      provider: 'whatsapp', namespace, externalUserId: senderId, alternateSenderId: latest.alternate ?? undefined }) !== scope.endUserId) continue
    const inWindow = !scope.recurrence && withinWhatsAppWindow(latest.timestamp, scope.dueAt ?? new Date())
    if (!inWindow && !credential.reminderTemplateName) continue
    return { phoneNumberId: channel.externalId, credential, chatId: senderId,
      senderKind: /^[A-Z]{2}\./.test(senderId) ? 'bsuid' as const : 'phone' as const, template: !inWindow }
  }
  return null
}

export async function sendPrivateWhatsAppReminder(destination: NonNullable<Awaited<ReturnType<typeof privateWhatsAppDestination>>>, message: string) {
  for (const part of splitWhatsAppText(message)) await sendWhatsAppMessage(destination.phoneNumberId, destination.credential,
    { chatId: destination.chatId, senderKind: destination.senderKind, visibility: 'private' }, part, destination.template)
}

let recoveryTimer: NodeJS.Timeout | undefined
let recoveryWork: Promise<void> | undefined
let recoveryCursor: { id: string; createdAt: Date } | null = null
let stopping = true
export async function recoverWhatsAppEvents(whileRunning = false): Promise<void> {
  const rows = await db.select({ id: channelEvents.id, createdAt: channelEvents.createdAt }).from(channelEvents)
    .innerJoin(agentChannels, eq(agentChannels.id, channelEvents.channelId))
    .where(and(eq(agentChannels.provider, 'whatsapp'), eq(agentChannels.status, 'active'), ne(channelEvents.status, 'processed'),
      recoveryCursor ? or(gt(channelEvents.createdAt, recoveryCursor.createdAt), and(eq(channelEvents.createdAt, recoveryCursor.createdAt), gt(channelEvents.id, recoveryCursor.id))) : undefined))
    .orderBy(asc(channelEvents.createdAt), asc(channelEvents.id)).limit(100)
  recoveryCursor = rows.length === 100 ? rows[rows.length - 1]! : null
  const { enqueueChannelEvent } = await import('../lib/queue')
  for (const event of rows) { if (whileRunning && stopping) return; await enqueueChannelEvent({ eventId: event.id }) }
}
export function startWhatsAppRecovery(): void {
  if (recoveryTimer) return
  stopping = false
  const tick = () => {
    if (stopping || recoveryWork) return
    recoveryWork = recoverWhatsAppEvents(true).catch(error => logError('whatsapp.recovery_failed', error))
      .finally(() => { recoveryWork = undefined })
  }
  recoveryTimer = setInterval(tick, 30_000)
  recoveryTimer.unref()
  tick()
}
export async function stopWhatsAppRecovery(): Promise<void> {
  stopping = true
  if (recoveryTimer) clearInterval(recoveryTimer)
  recoveryTimer = undefined
  await recoveryWork
  recoveryCursor = null
}
