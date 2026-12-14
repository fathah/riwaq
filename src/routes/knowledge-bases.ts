import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq, isNotNull, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { knowledgeBases, agentKnowledgeBases, endUsers } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg, getKbInOrg } from '../db/guards'
import { pageParams } from '../lib/pagination'
import { isUuid } from '../lib/uuid'
import type { AppEnv } from '../types'
import { assertKnowledgeAccess, businessKnowledge, knowledgeCustomer } from '../lib/knowledge-access'
import { ensureEndUser } from '../services/users'

// Org is implicit from the API key, so KB endpoints don't repeat /organizations/:id.
export const knowledgeBasesRoute = new Hono<AppEnv>()
knowledgeBasesRoute.use('*', orgAuth)

const createSchema = z.object({ name: z.string().trim().min(1).max(300).refine(value => !value.includes('\0')) }).strict()
const customerSchema = createSchema.extend({ endUserId: z.string().trim().min(1).max(500).optional() })
const linkSchema = z.object({ knowledgeBaseId: z.string().uuid() })

// Create a shared KB. Shared knowledge is immediately readable by every agent in
// the organization; private agent KBs remain isolated to their owner.
knowledgeBasesRoute.post('/knowledge-bases', async (c) => {
  const orgId = c.get('orgId')
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required' }, 403)
  const parsed = createSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  const [kb] = await db
    .insert(knowledgeBases)
    .values({ orgId, name: parsed.data.name, isDefault: false })
    .returning()
  return c.json(kb!, 201)
})

// Operators see organization KBs; signed customers see their own collections.
knowledgeBasesRoute.get('/knowledge-bases', async (c) => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const { limit, offset } = pageParams((n) => c.req.query(n))
  const search = c.req.query('search')?.trim()
  if (search && (search.length > 300 || search.includes('\0'))) return c.json({ error: 'invalid search' }, 400)
  const rows = await db
    .select()
    .from(knowledgeBases)
    .where(and(
      eq(knowledgeBases.orgId, orgId),
      customer === undefined ? undefined : eq(knowledgeBases.endUserId, customer),
      search ? or(
        sql`strpos(lower(${knowledgeBases.name}), lower(${search})) > 0`,
        isUuid(search) ? eq(knowledgeBases.id, search) : undefined,
      ) : undefined,
    ))
    .orderBy(desc(knowledgeBases.createdAt), desc(knowledgeBases.id))
    .limit(limit)
    .offset(offset)
  return c.json(rows)
})

// Resolve a dashboard deep link independently of the current list page.
knowledgeBasesRoute.get('/knowledge-bases/:kbId', async (c) => {
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required' }, 403)
  const kb = await getKbInOrg(c.req.param('kbId'), c.get('orgId'))
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  return c.json(kb)
})

// Business overview. Only include personal collections for an authenticated
// customer. Operators have a separate paginated customer directory below.
knowledgeBasesRoute.get('/agents/:id/knowledge-bases', async (c) => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const rows = await db
    .select({
      id: knowledgeBases.id,
      name: knowledgeBases.name,
      isDefault: knowledgeBases.isDefault,
      agentId: knowledgeBases.agentId,
      endUserId: knowledgeBases.endUserId,
    })
    .from(knowledgeBases)
    .where(
      and(
        eq(knowledgeBases.orgId, orgId),
        or(
          businessKnowledge(agent.id),
          customer === undefined ? undefined : eq(knowledgeBases.endUserId, customer),
        ),
      ),
    )
    .orderBy(desc(knowledgeBases.isDefault), desc(knowledgeBases.createdAt), desc(knowledgeBases.id))
  return c.json(rows)
})

function customerCollections(orgId: string, endUserId: string | undefined, limit: number, offset: number) {
  return db.select().from(knowledgeBases)
    .where(and(eq(knowledgeBases.orgId, orgId), isNotNull(knowledgeBases.endUserId),
      endUserId === undefined ? undefined : eq(knowledgeBases.endUserId, endUserId)))
    .orderBy(desc(knowledgeBases.createdAt), desc(knowledgeBases.id)).limit(limit).offset(offset)
}

// Operators can attach a receipt or other personal documents before the customer
// chooses an agent. This path requires an existing customer in the selected org.
knowledgeBasesRoute.get('/users/:userId/knowledge-bases', async c => {
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required' }, 403)
  const orgId = c.get('orgId')
  const endUserId = c.req.param('userId')
  const [user] = await db.select({ id: endUsers.id }).from(endUsers)
    .where(and(eq(endUsers.orgId, orgId), eq(endUsers.id, endUserId))).limit(1)
  if (!user) return c.json({ error: 'user not found' }, 404)
  const { limit, offset } = pageParams(name => c.req.query(name))
  return c.json(await customerCollections(orgId, user.id, limit, offset))
})

knowledgeBasesRoute.post('/users/:userId/knowledge-bases', async c => {
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required' }, 403)
  const orgId = c.get('orgId')
  const endUserId = c.req.param('userId')
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const kb = await db.transaction(async tx => {
    const [user] = await tx.select({ id: endUsers.id }).from(endUsers)
      .where(and(eq(endUsers.orgId, orgId), eq(endUsers.id, endUserId))).limit(1).for('key share')
    if (!user) return null
    const [created] = await tx.insert(knowledgeBases)
      .values({ orgId, name: parsed.data.name, endUserId: user.id, isDefault: false }).returning()
    return created
  })
  if (!kb) return c.json({ error: 'user not found' }, 404)
  return c.json(kb, 201)
})

// Record the originating agent, but ownership is the organization and customer.
knowledgeBasesRoute.post('/agents/:id/customer-knowledge-bases', async c => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const parsed = customerSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  if (customer !== undefined && parsed.data.endUserId !== undefined && parsed.data.endUserId !== customer)
    return c.json({ error: 'endUserId must match the authenticated customer' }, 403)
  const endUserId = customer ?? parsed.data.endUserId
  if (!endUserId) return c.json({ error: 'endUserId is required for operator uploads' }, 400)
  await ensureEndUser(orgId, endUserId)
  const [kb] = await db.insert(knowledgeBases).values({ orgId, agentId: agent.id, endUserId,
    name: parsed.data.name, isDefault: false }).returning()
  return c.json(kb!, 201)
})

knowledgeBasesRoute.get('/agents/:id/customer-knowledge-bases', async c => {
  const orgId = c.get('orgId')
  const customer = knowledgeCustomer(c)
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const requested = c.req.query('endUserId')
  if (customer !== undefined && requested !== undefined && requested !== customer)
    return c.json({ error: 'endUserId must match the authenticated customer' }, 403)
  const endUserId = customer ?? requested
  const { limit, offset } = pageParams(name => c.req.query(name))
  return c.json(await customerCollections(orgId, endUserId, limit, offset))
})

knowledgeBasesRoute.delete('/knowledge-bases/:kbId', async c => {
  const customer = knowledgeCustomer(c)
  const kb = await getKbInOrg(c.req.param('kbId'), c.get('orgId'))
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  assertKnowledgeAccess(kb, customer, true)
  if (kb.endUserId === null) return c.json({ error: 'only customer knowledge bases can be removed through this route' }, 400)
  const deleted = await db.delete(knowledgeBases).where(and(eq(knowledgeBases.id, kb.id), eq(knowledgeBases.orgId, c.get('orgId')),
    isNotNull(knowledgeBases.endUserId), customer === undefined ? undefined : eq(knowledgeBases.endUserId, customer)))
    .returning({ id: knowledgeBases.id })
  if (!deleted.length) return c.json({ error: 'knowledge base not found' }, 404)
  return c.json({ ok: true })
})

// Legacy association endpoint retained for API compatibility. Shared KB access is
// organization-wide now, so this row is metadata only; both records must still
// belong to the caller's org and private KB isolation remains enforced.
knowledgeBasesRoute.post('/agents/:id/knowledge-bases', async (c) => {
  const orgId = c.get('orgId')
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const parsed = linkSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  const kb = await getKbInOrg(parsed.data.knowledgeBaseId, orgId)
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  // Private KBs belong to exactly one agent and are never shareable — linking one
  // to another agent would leak that agent's private documents. Only shared KBs link.
  if (kb.isDefault || kb.endUserId !== null) return c.json({ error: 'cannot link a private KB to another agent' }, 400)

  await db
    .insert(agentKnowledgeBases)
    .values({ agentId: agent.id, knowledgeBaseId: kb.id, orgId })
    .onConflictDoNothing()
  return c.json({ ok: true, agentId: agent.id, knowledgeBaseId: kb.id }, 201)
})

// Remove a legacy shared-KB association. This does not revoke organization-wide
// shared knowledge access. Refuse to unlink the agent's private KB this way.
knowledgeBasesRoute.delete('/agents/:id/knowledge-bases/:kbId', async (c) => {
  const orgId = c.get('orgId')
  if (knowledgeCustomer(c) !== undefined) return c.json({ error: 'organization operator access required' }, 403)
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const kb = await getKbInOrg(c.req.param('kbId'), orgId)
  if (!kb) return c.json({ error: 'knowledge base not found' }, 404)
  if (kb.isDefault || kb.endUserId !== null) return c.json({ error: 'cannot unlink an agent\'s private KB' }, 400)

  await db
    .delete(agentKnowledgeBases)
    .where(
      and(
        eq(agentKnowledgeBases.agentId, agent.id),
        eq(agentKnowledgeBases.knowledgeBaseId, kb.id),
      ),
    )
  return c.json({ ok: true })
})
