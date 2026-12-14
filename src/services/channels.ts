import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { agentChannels, agents, channelEvents, channelSessions, conversations } from '../db/schema'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../lib/crypto'
import { env } from '../env'
import { checkRateLimit } from '../lib/rate-limit'
import {
  deleteTelegramWebhook,
  getTelegramBot,
  renderTelegramMarkdown,
  sendTelegramMessage,
  startTelegramTyping,
  telegramUpdateSchema,
  type TelegramUpdate,
} from '../lib/telegram'
import { prepareChatTurn, runPrepared } from './chat'
import { currentEventOwner, resolvePlatformIdentity } from './users'

export class ChannelError extends Error {
  constructor(message: string, public status = 400) {
    super(message)
  }
}

export type PublicChannel = {
  id: string
  agentId: string
  provider: string
  displayName: string
  externalUsername: string | null
  status: string
  lastError: string | null
  lastReceivedAt: Date | null
  createdAt: Date
}

const publicSelection = {
  id: agentChannels.id,
  agentId: agentChannels.agentId,
  provider: agentChannels.provider,
  displayName: agentChannels.displayName,
  externalUsername: agentChannels.externalUsername,
  status: agentChannels.status,
  lastError: agentChannels.lastError,
  lastReceivedAt: agentChannels.lastReceivedAt,
  createdAt: agentChannels.createdAt,
}

export async function listChannels(orgId: string, agentId?: string): Promise<PublicChannel[]> {
  return db
    .select(publicSelection)
    .from(agentChannels)
    .where(agentId ? and(eq(agentChannels.orgId, orgId), eq(agentChannels.agentId, agentId)) : eq(agentChannels.orgId, orgId))
    .orderBy(agentChannels.createdAt)
}

export async function connectTelegramChannel(input: {
  orgId: string
  agentId: string
  token: string
}): Promise<PublicChannel> {
  const token = input.token.trim()
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new ChannelError('Enter only the raw Telegram bot token from BotFather')
  }

  const [existing] = await db
    .select({ id: agentChannels.id })
    .from(agentChannels)
    .where(and(eq(agentChannels.agentId, input.agentId), eq(agentChannels.provider, 'telegram')))
    .limit(1)
  if (existing) throw new ChannelError('This agent already has a Telegram bot. Disconnect it before adding another.', 409)

  let bot
  try {
    bot = await getTelegramBot(token)
  } catch {
    throw new ChannelError('Telegram rejected this bot token. Copy only the raw token from BotFather.')
  }
  const channelId = randomUUID()
  const credentialEncrypted = encryptionEnabled()

  try {
    await db.insert(agentChannels).values({
      id: channelId,
      orgId: input.orgId,
      agentId: input.agentId,
      provider: 'telegram',
      displayName: bot.first_name,
      externalId: String(bot.id),
      externalUsername: bot.username ?? null,
      credential: encryptSecret(token),
      credentialEncrypted,
      status: 'connecting',
    })
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new ChannelError('This Telegram bot is already connected to a Riwaq agent', 409)
    }
    throw error
  }

  try {
    // getUpdates and webhooks are mutually exclusive. Clear a webhook left by
    // an older Riwaq release before the local polling supervisor claims the bot.
    await deleteTelegramWebhook(token)
  } catch (error) {
    await db.delete(agentChannels).where(eq(agentChannels.id, channelId)).catch(() => {})
    throw new ChannelError(error instanceof Error ? error.message : 'Telegram polling setup failed', 502)
  }

  const [connected] = await db
    .update(agentChannels)
    .set({ status: 'active', lastError: null, updatedAt: new Date() })
    .where(eq(agentChannels.id, channelId))
    .returning(publicSelection)
  // A running server can pick up the new channel immediately. The dynamic
  // import avoids a channels ↔ polling module initialization cycle.
  void import('./telegram-polling').then(({ reconcileTelegramPollers }) => reconcileTelegramPollers()).catch(() => {})
  return connected!
}

export async function disconnectChannel(input: { orgId: string; agentId: string; channelId: string }) {
  const [channel] = await db
    .select()
    .from(agentChannels)
    .where(and(
      eq(agentChannels.id, input.channelId),
      eq(agentChannels.orgId, input.orgId),
      eq(agentChannels.agentId, input.agentId),
    ))
    .limit(1)
  if (!channel) throw new ChannelError('Channel not found', 404)

  if (channel.provider === 'telegram') {
    await import('./telegram-polling')
      .then(({ stopTelegramChannelPolling }) => stopTelegramChannelPolling(channel.id))
      .catch(() => {})
  }
  await db.delete(agentChannels).where(eq(agentChannels.id, channel.id))
  void import('./telegram-polling').then(({ reconcileTelegramPollers }) => reconcileTelegramPollers()).catch(() => {})
  return { ok: true as const }
}

/** Idempotently persist an update fetched by the trusted polling supervisor. */
export async function recordTelegramUpdate(
  channelId: string,
  body: unknown,
): Promise<{ eventId: string; shouldEnqueue: boolean }> {
  const [channel] = await db
    .select({ id: agentChannels.id, orgId: agentChannels.orgId })
    .from(agentChannels)
    .where(and(eq(agentChannels.id, channelId), eq(agentChannels.provider, 'telegram'), eq(agentChannels.status, 'active')))
    .limit(1)
  if (!channel) throw new ChannelError('Telegram channel not found', 404)

  const parsed = telegramUpdateSchema.safeParse(body)
  if (!parsed.success) throw new ChannelError('Invalid Telegram update')
  const event = await db.transaction(async tx => {
    const [inserted] = await tx.insert(channelEvents)
      .values({ channelId, providerEventId: String(parsed.data.update_id), payload: parsed.data })
      .onConflictDoNothing({ target: [channelEvents.channelId, channelEvents.providerEventId] })
      .returning({ id: channelEvents.id })
    const sender = telegramIdentity(parsed.data)
    if (inserted && sender) {
      const identity = await resolvePlatformIdentity(tx, {
        orgId: channel.orgId, provider: 'telegram', externalUserId: sender.externalUserId,
        fallbackUserId: sender.fallbackEndUserId, displayName: sender.displayName,
      })
      await tx.update(channelEvents).set({ senderIdentityId: identity.id }).where(eq(channelEvents.id, inserted.id))
    }
    await tx.update(agentChannels).set({ lastReceivedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentChannels.id, channelId))
    return inserted
  })
  if (event) return { eventId: event.id, shouldEnqueue: true }

  // If queueing failed after the first insert, a repeated poll must recover the
  // existing pending/error event instead of acknowledging it without a job.
  const [existing] = await db
    .select({ id: channelEvents.id, status: channelEvents.status })
    .from(channelEvents)
    .where(and(eq(channelEvents.channelId, channelId), eq(channelEvents.providerEventId, String(parsed.data.update_id))))
    .limit(1)
  if (!existing) throw new Error('channel event disappeared after conflict')
  return { eventId: existing.id, shouldEnqueue: existing.status === 'pending' || existing.status === 'error' }
}

export async function conversationForChannel(input: {
  channelId: string
  agentId: string
  externalChatId: string
  externalUserId: string
  endUserId: string
  visibility?: 'private' | 'group'
  mode?: 'turn' | 'open' | 'reset'
}): Promise<string> {
  return db.transaction(async (tx) => {
    const [channel] = await tx.select({ id: agentChannels.id }).from(agentChannels)
      .where(and(eq(agentChannels.id, input.channelId), eq(agentChannels.agentId, input.agentId)))
      .limit(1).for('key share')
    if (!channel) throw new ChannelError('Channel not found for this agent', 404)
    const now = new Date()
    const visibility = input.visibility ?? 'private'
    const mode = input.mode ?? 'turn'
    const turnCount = mode === 'turn' ? 1 : 0
    const identity = {
      channelId: input.channelId,
      externalChatId: input.externalChatId,
      externalUserId: input.externalUserId,
    }
    const findSession = () => tx
      .select({
        id: channelSessions.id,
        conversationId: channelSessions.conversationId,
        turnCount: channelSessions.turnCount,
        updatedAt: channelSessions.updatedAt,
        agentId: conversations.agentId,
        visibility: conversations.visibility,
        endUserId: conversations.endUserId,
      })
      .from(channelSessions)
      .innerJoin(conversations, eq(conversations.id, channelSessions.conversationId))
      .where(and(
        eq(channelSessions.channelId, identity.channelId),
        eq(channelSessions.externalChatId, identity.externalChatId),
        eq(channelSessions.externalUserId, identity.externalUserId),
      ))
      .limit(1)
      .for('update')
    const createConversation = async () => {
      const [conversation] = await tx.insert(conversations)
        .values({ agentId: input.agentId, endUserId: input.endUserId, visibility })
        .returning({ id: conversations.id })
      return conversation!.id
    }
    let [existing] = await findSession()
    if (!existing) {
      const conversationId = await createConversation()
      const [inserted] = await tx.insert(channelSessions)
        .values({ ...identity, conversationId, turnCount, updatedAt: now })
        .onConflictDoNothing({ target: [channelSessions.channelId, channelSessions.externalChatId, channelSessions.externalUserId] })
        .returning({ id: channelSessions.id })
      if (inserted) return conversationId

      // A concurrent first message created the session. Apply the same reset,
      // visibility and turn-limit rules to the winning row under its lock.
      await tx.delete(conversations).where(eq(conversations.id, conversationId))
      ;[existing] = await findSession()
      if (!existing) throw new Error('failed to establish channel conversation')
    }

    // /new rotates only the conversation. The verified private session is also
    // the delivery destination for reminders, even before the next chat turn.
    const idleCutoff = now.getTime() - env.CHANNEL_SESSION_IDLE_MINUTES * 60_000
    const rotate = mode === 'reset' || existing.agentId !== input.agentId || existing.visibility !== visibility || existing.endUserId !== input.endUserId
      || (mode === 'turn' && (existing.turnCount >= env.CHANNEL_SESSION_MAX_TURNS || existing.updatedAt.getTime() <= idleCutoff))
    if (mode === 'open' && !rotate) return existing.conversationId
    const conversationId = rotate ? await createConversation() : existing.conversationId
    await tx.update(channelSessions)
      .set({ conversationId, turnCount: rotate ? turnCount : existing.turnCount + turnCount, updatedAt: now })
      .where(eq(channelSessions.id, existing.id))
    return conversationId
  })
}

function command(text: string): 'start' | 'help' | 'new' | null {
  const match = text.match(/^\/(start|help|new)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i)
  return (match?.[1]?.toLowerCase() as 'start' | 'help' | 'new' | undefined) ?? null
}

function telegramIdentity(update: TelegramUpdate) {
  const message = update.message
  if (!message?.from || message.from.is_bot) return null
  if (message.chat.type === 'private' && message.chat.id !== message.from.id) return null
  return {
    message,
    externalChatId: String(message.chat.id),
    externalUserId: String(message.from.id),
    fallbackEndUserId: `telegram:${message.from.id}`,
    displayName: [message.from.first_name, message.from.last_name].filter(Boolean).join(' ') || message.from.username || null,
  }
}

export async function processChannelEvent(eventId: string): Promise<void> {
  const [row] = await db
    .select({ event: channelEvents, channel: agentChannels, agent: agents })
    .from(channelEvents)
    .innerJoin(agentChannels, eq(agentChannels.id, channelEvents.channelId))
    .innerJoin(agents, eq(agents.id, agentChannels.agentId))
    .where(eq(channelEvents.id, eventId))
    .limit(1)
  if (!row || row.event.status === 'processed' || row.channel.status !== 'active') return
  if (row.channel.provider === 'whatsapp') {
    const { processWhatsAppEvent } = await import('./whatsapp')
    await processWhatsAppEvent(eventId)
    return
  }
  if (row.channel.provider !== 'telegram') throw new Error(`unsupported channel provider: ${row.channel.provider}`)

  const token = decryptSecret(row.channel.credential, row.channel.credentialEncrypted)
  try {
    await db.update(channelEvents).set({ status: 'processing', lastError: null }).where(eq(channelEvents.id, eventId))
    const update = telegramUpdateSchema.parse(row.event.payload)
    const identity = telegramIdentity(update)
    if (!identity) {
      await markEventProcessed(eventId, row.channel.id)
      return
    }

    const { message, externalChatId, externalUserId } = identity
    const visibility = message.chat.type === 'private' ? 'private' : 'group'
    // Start a clean group context after introducing the privacy boundary. Old
    // group histories may contain answers generated with private memory access.
    const sessionUserId = visibility === 'group' ? `group:${externalUserId}` : externalUserId
    const owner = () => currentEventOwner({ eventId, channelId: row.channel.id, orgId: row.agent.orgId,
      provider: 'telegram', externalUserId })
    const endUserId = await owner()
    if (!endUserId) return skipUnlinkedEvent(eventId)
    let responseText = row.event.responseText
    if (!responseText) {
      const currentCommand = message.text ? command(message.text) : null
      const session = {
        channelId: row.channel.id, agentId: row.agent.id, externalChatId,
        externalUserId: sessionUserId, endUserId, visibility,
      } as const
      if (currentCommand === 'start' || currentCommand === 'help') {
        if (visibility === 'private') await conversationForChannel({ ...session, mode: 'open' })
        responseText = `Hi! I’m ${row.agent.name}, powered by Riwaq. Send me a message and I’ll answer using my connected knowledge. Use /new to start a fresh conversation.`
      } else if (currentCommand === 'new') {
        await conversationForChannel({ ...session, mode: 'reset' })
        responseText = 'Started a new conversation. What would you like to know?'
      } else if (!message.text) {
        responseText = 'I can currently respond to text messages. Support for more message types is coming later.'
      } else {
        // Messaging workers bypass HTTP middleware. Share the same organization
        // budget before creating a session, embedding, or calling the model.
        const rate = await checkRateLimit(`org:${row.agent.orgId}`, env.RATE_LIMIT_PER_ORG, env.RATE_LIMIT_WINDOW_SECONDS)
        if (!rate.allowed) throw new ChannelError(`Organization rate limit exceeded; retry in ${rate.retryAfter}s`, 429)
        const typing = startTelegramTyping(token, {
          chatId: externalChatId,
          messageThreadId: message.message_thread_id,
        })
        try {
          const conversationId = await conversationForChannel(session)
          const prepared = await prepareChatTurn({
            agent: row.agent,
            endUserId,
            message: message.text,
            conversationId,
            requestKey: `channel:${eventId}`,
            visibility,
          })
          responseText = (await runPrepared(prepared)).answer
        } finally {
          await typing.stop()
        }
      }
      await db
        .update(channelEvents)
        .set({ responseText, status: 'responding' })
        .where(eq(channelEvents.id, eventId))
    }

    const [fresh] = await db
      .select({ sentPartCount: channelEvents.sentPartCount })
      .from(channelEvents)
      .where(eq(channelEvents.id, eventId))
      .limit(1)
    const parts = renderTelegramMarkdown(responseText)
    for (let index = fresh?.sentPartCount ?? 0; index < parts.length; index += 1) {
      if (await owner() !== endUserId) return skipUnlinkedEvent(eventId)
      await sendTelegramMessage(token, {
        chatId: externalChatId,
        text: parts[index]!.html,
        parseMode: 'HTML',
        fallbackText: parts[index]!.plainText,
        messageThreadId: message.message_thread_id,
      })
      await db.update(channelEvents).set({ sentPartCount: index + 1 }).where(eq(channelEvents.id, eventId))
    }
    await markEventProcessed(eventId, row.channel.id)
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : 'Channel event failed'
    await Promise.all([
      db.update(channelEvents).set({ status: 'error', lastError: message }).where(eq(channelEvents.id, eventId)),
      db.update(agentChannels).set({ status: 'active', lastError: message, updatedAt: new Date() }).where(eq(agentChannels.id, row.channel.id)),
    ]).catch(() => {})
    throw error
  }
}

async function skipUnlinkedEvent(eventId: string) {
  await db.update(channelEvents)
    .set({ status: 'processed', processedAt: new Date(), lastError: 'Delivery skipped because the original sender link is unavailable.' })
    .where(eq(channelEvents.id, eventId))
}

async function markEventProcessed(eventId: string, channelId: string) {
  await Promise.all([
    db.update(channelEvents).set({ status: 'processed', processedAt: new Date(), lastError: null }).where(eq(channelEvents.id, eventId)),
    db.update(agentChannels).set({ status: 'active', lastError: null, updatedAt: new Date() }).where(eq(agentChannels.id, channelId)),
  ])
}
