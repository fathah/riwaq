import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq, isNotNull, isNull, or } from 'drizzle-orm'
import { db } from '../db/client'
import { knowledgeBases, agentKnowledgeBases } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg, getKbInOrg } from '../db/guards'
import { pageParams } from '../lib/pagination'
import type { AppEnv } from '../types'
import { assertKnowledgeAccess, knowledgeCustomer } from '../lib/knowledge-access'
import { ensureEndUser } from '../services/users'

// Org is implicit from the API key, so KB endpoints don't repeat /organizations/:id.
export const knowledgeBasesRoute = new Hono<AppEnv>()
knowledgeBasesRoute.use('*', orgAuth)

const createSchema = z.object({ name: z.string().trim().min(1).max(300) }).strict()
const customerSchema = z.object({ name: z.string().trim().min(1).max(300), endUserId: z.string().trim().min(1).max(500).optional() }).strict()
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
  const rows = await db
    .select()
    .from(knowledgeBases)
    .where(and(eq(knowledgeBases.orgId, orgId), customer === undefined ? undefined : eq(knowledgeBases.endUserId, customer)))
    .orderBy(desc(knowledgeBases.createdAt))
    .limit(limit)
    .offset(offset)
  return c.json(rows)
})

// Agent knowledge, plus customer collections limited by the caller's identity.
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
          and(isNull(knowledgeBases.endUserId), or(eq(knowledgeBases.isDefault, false), eq(knowledgeBases.agentId, agent.id))),
          and(eq(knowledgeBases.agentId, agent.id), customer === undefined ? isNotNull(knowledgeBases.endUserId) : eq(knowledgeBases.endUserId, customer)),
        ),
      ),
    )
  return c.json(rows)
})

// Customer content is never an organization-wide shared KB or an agent default.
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
  return c.json(await db.select().from(knowledgeBases)
    .where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.agentId, agent.id), isNotNull(knowledgeBases.endUserId),
      endUserId === undefined ? undefined : eq(knowledgeBases.endUserId, endUserId)))
    .orderBy(desc(knowledgeBases.createdAt), desc(knowledgeBases.id)).limit(limit).offset(offset))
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
