import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../db/client'
import {
  agents,
  agentChannels,
  channelEvents,
  conversations,
  endUserIdentities,
  endUsers,
  memories,
  reminders,
  knowledgeBases,
} from '../db/schema'
import { scheduledWorkflows } from '../db/schedules-schema'
import { apiToolRuns } from '../db/api-tools-schema'

export class UserIdentityConflict extends Error {
  status = 409
  constructor(public currentUserId: string) {
    super(`platform identity is already connected to user '${currentUserId}'`)
  }
}

export class UserMergeConflict extends Error {
  status = 409
  constructor(message: string) { super(message) }
}

export type PublicEndUser = {
  id: string
  displayName: string | null
  identityCount: number
  memoryCount: number
  createdAt: Date
  updatedAt: Date
}

export type PublicUserIdentity = {
  id: string
  provider: string
  namespace: string
  externalUserId: string
  createdAt: Date
}

export async function ensureEndUser(orgId: string, id: string, displayName?: string | null): Promise<void> {
  await db
    .insert(endUsers)
    .values({ orgId, id, displayName: displayName?.trim() || null })
    .onConflictDoNothing({ target: [endUsers.orgId, endUsers.id] })
  if (displayName?.trim()) {
    await db
      .update(endUsers)
      .set({ displayName: displayName.trim(), updatedAt: new Date() })
      .where(and(eq(endUsers.orgId, orgId), eq(endUsers.id, id), isNull(endUsers.displayName)))
  }
}

export async function listEndUsers(orgId: string, limit: number, offset: number, search?: string): Promise<PublicEndUser[]> {
  const rows = await db
    .select({
      id: endUsers.id,
      displayName: endUsers.displayName,
      identityCount: sql<number>`(
        SELECT count(*)::int FROM end_user_identities identity
        WHERE identity.org_id = "end_users"."org_id" AND identity.end_user_id = "end_users"."id"
      )`,
      memoryCount: sql<number>`(
        SELECT count(*)::int FROM memories memory
        WHERE memory.org_id = "end_users"."org_id" AND memory.end_user_id = "end_users"."id"
      )`,
      createdAt: endUsers.createdAt,
      updatedAt: endUsers.updatedAt,
    })
    .from(endUsers)
    .where(and(eq(endUsers.orgId, orgId), search
      ? sql`(strpos(lower(${endUsers.id}), lower(${search})) > 0 OR strpos(lower(${endUsers.displayName}), lower(${search})) > 0)`
      : undefined))
    .orderBy(...(search ? [desc(eq(endUsers.id, search))] : []), desc(endUsers.updatedAt), endUsers.id)
    .limit(limit)
    .offset(offset)
  return rows.map((row) => ({ ...row, identityCount: Number(row.identityCount), memoryCount: Number(row.memoryCount) }))
}

export async function getEndUser(orgId: string, id: string): Promise<PublicEndUser | null> {
  const users = await db
    .select({
      id: endUsers.id,
      displayName: endUsers.displayName,
      identityCount: sql<number>`(
        SELECT count(*)::int FROM end_user_identities identity
        WHERE identity.org_id = "end_users"."org_id" AND identity.end_user_id = "end_users"."id"
      )`,
      memoryCount: sql<number>`(
        SELECT count(*)::int FROM memories memory
        WHERE memory.org_id = "end_users"."org_id" AND memory.end_user_id = "end_users"."id"
      )`,
      createdAt: endUsers.createdAt,
      updatedAt: endUsers.updatedAt,
    })
    .from(endUsers)
    .where(and(eq(endUsers.orgId, orgId), eq(endUsers.id, id)))
    .limit(1)
  const user = users[0]
  return user ? { ...user, identityCount: Number(user.identityCount), memoryCount: Number(user.memoryCount) } : null
}

export function listUserIdentities(orgId: string, endUserId: string): Promise<PublicUserIdentity[]> {
  return db
    .select({
      id: endUserIdentities.id,
      provider: endUserIdentities.provider,
      namespace: endUserIdentities.namespace,
      externalUserId: endUserIdentities.externalUserId,
      createdAt: endUserIdentities.createdAt,
    })
    .from(endUserIdentities)
    .where(and(eq(endUserIdentities.orgId, orgId), eq(endUserIdentities.endUserId, endUserId)))
    .orderBy(endUserIdentities.provider, endUserIdentities.namespace, endUserIdentities.externalUserId)
}

export async function listUserMemories(orgId: string, endUserId: string, limit: number, offset: number) {
  return db
    .select({
      id: memories.id,
      agentId: memories.agentId,
      agentName: agents.name,
      endUserId: memories.endUserId,
      fact: memories.fact,
      updatedAt: memories.updatedAt,
    })
    .from(memories)
    .leftJoin(agents, and(eq(agents.id, memories.agentId), eq(agents.orgId, orgId)))
    .where(and(eq(memories.orgId, orgId), eq(memories.endUserId, endUserId)))
    .orderBy(desc(memories.updatedAt), desc(memories.id))
    .limit(limit)
    .offset(offset)
}

export async function updateEndUser(orgId: string, id: string, displayName: string | null): Promise<boolean> {
  const updated = await db
    .update(endUsers)
    .set({ displayName: displayName?.trim() || null, updatedAt: new Date() })
    .where(and(eq(endUsers.orgId, orgId), eq(endUsers.id, id)))
    .returning({ id: endUsers.id })
  return updated.length > 0
}

type UserTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Platform = { orgId: string; provider: string; namespace?: string; externalUserId: string }

function identityScope(input: Platform) {
  return and(
    eq(endUserIdentities.orgId, input.orgId),
    eq(endUserIdentities.provider, input.provider),
    eq(endUserIdentities.namespace, input.namespace || 'default'),
    eq(endUserIdentities.externalUserId, input.externalUserId),
  )
}

async function lockIdentity(tx: UserTransaction, input: Platform) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${
    `user-identity:${input.orgId}:${input.provider}:${input.namespace || 'default'}:${input.externalUserId}`
  }))`)
}

export async function connectEndUser(input: {
  orgId: string
  userId: string
  displayName?: string | null
  provider?: string
  namespace?: string
  externalUserId?: string
  mergeExisting?: boolean
}): Promise<{ userId: string; identity: PublicUserIdentity | null; mergedFrom: string | null }> {
  return db.transaction(async (tx) => {
    if (input.provider && input.externalUserId)
      await lockIdentity(tx, { ...input, provider: input.provider, externalUserId: input.externalUserId })
    await tx
      .insert(endUsers)
      .values({ orgId: input.orgId, id: input.userId, displayName: input.displayName?.trim() || null })
      .onConflictDoNothing({ target: [endUsers.orgId, endUsers.id] })
    if (input.displayName?.trim()) {
      await tx
        .update(endUsers)
        .set({ displayName: input.displayName.trim(), updatedAt: new Date() })
        .where(and(eq(endUsers.orgId, input.orgId), eq(endUsers.id, input.userId)))
    }

    if (!input.provider || !input.externalUserId) {
      return { userId: input.userId, identity: null, mergedFrom: null }
    }
    const namespace = input.namespace || 'default'
    const [existing] = await tx
      .select({ id: endUserIdentities.id, endUserId: endUserIdentities.endUserId })
      .from(endUserIdentities)
      .where(identityScope({ ...input, provider: input.provider, externalUserId: input.externalUserId }))
      .limit(1)
      .for('update')

    let mergedFrom: string | null = null
    if (existing && existing.endUserId !== input.userId) {
      if (!input.mergeExisting) throw new UserIdentityConflict(existing.endUserId)
      mergedFrom = existing.endUserId
      const runningSchedules = await tx.select({ leasedUntil: scheduledWorkflows.leasedUntil }).from(scheduledWorkflows)
        .where(and(eq(scheduledWorkflows.orgId, input.orgId), inArray(scheduledWorkflows.endUserId, [mergedFrom, input.userId])))
        .orderBy(scheduledWorkflows.id).for('update')
      if (runningSchedules.some(row => row.leasedUntil && row.leasedUntil.getTime() > Date.now()))
        throw new UserMergeConflict('Cannot merge customers while a scheduled workflow is processing; wait for its current run')
      // Serialize against FK-backed task/action creation while moving ownership.
      // An in-flight API effect or conflicting idempotency key needs operator
      // resolution; deleting either journal could otherwise authorize a replay.
      const profiles = await tx.select({ id: endUsers.id, displayName: endUsers.displayName, timezone: endUsers.timezone }).from(endUsers)
        .where(and(eq(endUsers.orgId, input.orgId), inArray(endUsers.id, [mergedFrom, input.userId])))
        .orderBy(endUsers.id).for('update')
      const source = profiles.find(row => row.id === mergedFrom)
      const target = profiles.find(row => row.id === input.userId)
      if (!source || !target) throw new UserMergeConflict('Customer changed during merge. Reload both profiles.')
      // Preserve the canonical profile and fill only missing details from the channel.
      await tx.update(endUsers).set({
        displayName: target.displayName ?? source.displayName,
        timezone: target.timezone ?? source.timezone,
        updatedAt: new Date(),
      }).where(and(eq(endUsers.orgId, input.orgId), eq(endUsers.id, input.userId)))
      const actionRows = await tx.select({ owner: apiToolRuns.endUserId, agentId: apiToolRuns.agentId, key: apiToolRuns.key, status: apiToolRuns.status })
        .from(apiToolRuns).where(and(eq(apiToolRuns.orgId, input.orgId), inArray(apiToolRuns.endUserId, [mergedFrom, input.userId])))
        .for('update')
      if (actionRows.some(row => row.status === 'processing'))
        throw new UserMergeConflict('Cannot merge customers while an external API action is processing; resolve the action first')
      const targetKeys = new Set(actionRows.filter(row => row.owner === input.userId).map(row => JSON.stringify([row.agentId, row.key])))
      if (actionRows.some(row => row.owner === mergedFrom && targetKeys.has(JSON.stringify([row.agentId, row.key]))))
        throw new UserMergeConflict('Cannot merge customers with conflicting external API idempotency keys; review the action journals first')
      // Two customer locks cover every current and future agent. Preserve the
      // original fact timestamps so a merge cannot reorder older preferences.
      for (const userId of [mergedFrom, input.userId].sort()) {
        await tx.execute(sql`
          INSERT INTO customer_memory_state (org_id, end_user_id, revision)
          VALUES (${input.orgId}, ${userId}, 1)
          ON CONFLICT (org_id, end_user_id) DO UPDATE
          SET revision = customer_memory_state.revision + 1, updated_at = now()
        `)
      }
      const orgAgents = tx.select({ id: agents.id }).from(agents).where(eq(agents.orgId, input.orgId))
      await tx.update(conversations).set({ endUserId: input.userId })
        .where(and(eq(conversations.endUserId, mergedFrom), inArray(conversations.agentId, orgAgents)))
      await tx.update(memories).set({ endUserId: input.userId })
        .where(and(eq(memories.orgId, input.orgId), eq(memories.endUserId, mergedFrom)))
      await tx
        .update(knowledgeBases)
        .set({ endUserId: input.userId })
        .where(and(eq(knowledgeBases.orgId, input.orgId), eq(knowledgeBases.endUserId, mergedFrom)))
      await tx.update(scheduledWorkflows).set({ endUserId: input.userId, updatedAt: new Date() })
        .where(and(eq(scheduledWorkflows.orgId, input.orgId), eq(scheduledWorkflows.endUserId, mergedFrom)))
      await tx.update(apiToolRuns).set({ endUserId: input.userId })
        .where(and(eq(apiToolRuns.orgId, input.orgId), eq(apiToolRuns.endUserId, mergedFrom)))
      await tx
        .update(reminders)
        .set({ endUserId: input.userId, updatedAt: new Date() })
        .where(and(eq(reminders.orgId, input.orgId), eq(reminders.endUserId, mergedFrom)))
      await tx.execute(sql`
        INSERT INTO learned_answer_votes (learned_answer_id, end_user_id, created_at, source_message_ids)
        SELECT vote.learned_answer_id, ${input.userId}, vote.created_at, vote.source_message_ids
        FROM learned_answer_votes vote
        JOIN learned_answers answer ON answer.id = vote.learned_answer_id
        WHERE answer.org_id = ${input.orgId} AND vote.end_user_id = ${mergedFrom}
        ON CONFLICT (learned_answer_id, end_user_id) DO UPDATE
        SET source_message_ids = (
          SELECT COALESCE(jsonb_agg(DISTINCT source.value), '[]'::jsonb)
          FROM jsonb_array_elements(learned_answer_votes.source_message_ids || EXCLUDED.source_message_ids) AS source(value)
        )
      `)
      await tx.execute(sql`
        DELETE FROM learned_answer_votes vote
        USING learned_answers answer
        WHERE answer.id = vote.learned_answer_id
          AND answer.org_id = ${input.orgId}
          AND vote.end_user_id = ${mergedFrom}
      `)
      await tx.execute(sql`
        UPDATE learned_answers answer
        SET distinct_user_count = (SELECT count(*) FROM learned_answer_votes vote WHERE vote.learned_answer_id = answer.id),
            updated_at = now()
        WHERE answer.org_id = ${input.orgId}
      `)
      await tx
        .update(endUserIdentities)
        .set({ endUserId: input.userId })
        .where(and(eq(endUserIdentities.orgId, input.orgId), eq(endUserIdentities.endUserId, mergedFrom)))
      await tx
        .delete(endUsers)
        .where(and(eq(endUsers.orgId, input.orgId), eq(endUsers.id, mergedFrom)))
    }

    let identityId = existing?.id
    if (!identityId) {
      const [created] = await tx
        .insert(endUserIdentities)
        .values({
          orgId: input.orgId,
          endUserId: input.userId,
          provider: input.provider,
          namespace,
          externalUserId: input.externalUserId,
        })
        .returning({ id: endUserIdentities.id })
      identityId = created!.id
    }
    const [identity] = await tx
      .select({
        id: endUserIdentities.id,
        provider: endUserIdentities.provider,
        namespace: endUserIdentities.namespace,
        externalUserId: endUserIdentities.externalUserId,
        createdAt: endUserIdentities.createdAt,
      })
      .from(endUserIdentities)
      .where(eq(endUserIdentities.id, identityId))
      .limit(1)
    return { userId: input.userId, identity: identity!, mergedFrom }
  })
}

type PlatformSender = Platform & {
  fallbackUserId: string
  displayName?: string | null
}

/** Only an explicit platform link proves ownership. A business may already use
 * the suggested ID for a different person, or have retired it after a merge. */
export async function resolvePlatformIdentity(tx: UserTransaction, input: PlatformSender) {
  await lockIdentity(tx, input)
  const selection = { id: endUserIdentities.id, endUserId: endUserIdentities.endUserId }
  const [existing] = await tx.select(selection).from(endUserIdentities)
    .where(identityScope(input)).limit(1).for('share')
  if (existing) return existing

  const displayName = input.displayName?.trim() || null
  const inserted = await tx.execute(sql`
    INSERT INTO end_users (org_id, id, display_name)
    SELECT ${input.orgId}::uuid, ${input.fallbackUserId}, ${displayName}
    WHERE NOT EXISTS (SELECT 1 FROM customer_memory_state
      WHERE org_id = ${input.orgId} AND end_user_id = ${input.fallbackUserId})
    ON CONFLICT (org_id, id) DO NOTHING RETURNING id`)
  let endUserId = input.fallbackUserId
  if (!inserted.length) {
    endUserId = `${input.provider}:${randomUUID()}`
    await tx.insert(endUsers).values({ orgId: input.orgId, id: endUserId, displayName })
  }
  const [created] = await tx.insert(endUserIdentities).values({
    orgId: input.orgId, provider: input.provider, namespace: input.namespace || 'default',
    externalUserId: input.externalUserId, endUserId,
  }).returning(selection)
  return created!
}

export async function resolvePlatformUser(input: PlatformSender): Promise<string> {
  return db.transaction(async tx => (await resolvePlatformIdentity(tx, input)).endUserId)
}

/** Queue retries follow an explicitly merged identity, but cannot cross an
 * unlink/relink. Check the provider sender and organization on every send. */
export async function currentEventOwner(input: Platform & { eventId: string; channelId: string; alternateSenderId?: string }) {
  const [row] = await db.select({ user: endUserIdentities.endUserId })
    .from(channelEvents)
    .innerJoin(agentChannels, eq(agentChannels.id, channelEvents.channelId))
    .innerJoin(endUserIdentities, and(identityScope(input),
      sql`(${endUserIdentities.id} = ${channelEvents.senderIdentityId} OR
        (${channelEvents.senderIdentityId} IS NULL AND ${endUserIdentities.createdAt} <= ${channelEvents.createdAt}))`))
    .where(and(eq(channelEvents.id, input.eventId), eq(agentChannels.id, input.channelId),
      input.alternateSenderId ? sql`NOT EXISTS (
        SELECT 1 FROM end_user_identities other
        WHERE other.org_id = ${endUserIdentities.orgId} AND other.provider = ${endUserIdentities.provider}
          AND other.namespace = ${endUserIdentities.namespace}
          AND other.external_user_id = ${input.alternateSenderId}
          AND other.end_user_id <> ${endUserIdentities.endUserId}
      )` : undefined,
      eq(agentChannels.orgId, input.orgId), eq(agentChannels.provider, input.provider), eq(agentChannels.status, 'active')))
    .limit(1)
  return row?.user
}

export async function disconnectUserIdentity(orgId: string, endUserId: string, identityId: string): Promise<boolean> {
  const deleted = await db
    .delete(endUserIdentities)
    .where(and(
      eq(endUserIdentities.id, identityId),
      eq(endUserIdentities.orgId, orgId),
      eq(endUserIdentities.endUserId, endUserId),
    ))
    .returning({ id: endUserIdentities.id })
  return deleted.length > 0
}
