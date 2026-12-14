import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, agentKnowledgeBases, knowledgeBases } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { resolveLlmConfig } from '../services/llm-config'
import type { AppEnv } from '../types'
import { pageParams } from '../lib/pagination'
import { BASIC_TOOLS } from '../services/tools'
import { env } from '../env'

export const agentsRoute = new Hono<AppEnv>()
agentsRoute.use('*', orgAuth)

function capabilities(disabled: string[], includeDisabled: boolean) {
  const tools = BASIC_TOOLS.map(({ name, description }) => ({
    name, description, enabled: env.AGENT_TOOLS_ENABLED && !disabled.includes(name),
  }))
  return { enabled: env.AGENT_TOOLS_ENABLED, tools: includeDisabled ? tools : tools.filter(tool => tool.enabled) }
}

agentsRoute.get('/agents/:id/capabilities', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  return c.json(capabilities(agent.disabledCapabilities, c.req.query('includeDisabled') === 'true'))
})

const capabilityChange = z.object({
  name: z.string().refine(name => BASIC_TOOLS.some(tool => tool.name === name)),
  enabled: z.boolean(),
}).strict()

agentsRoute.patch('/agents/:id/capabilities', async c => {
  const orgId = c.get('orgId')
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  if (!env.AGENT_TOOLS_ENABLED) return c.json({ error: 'Agent tools are disabled on this server' }, 403)
  const parsed = capabilityChange.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Provide a built-in capability name and a boolean enabled flag' }, 400)
  const { name, enabled } = parsed.data
  // Update one switch atomically. Concurrent edits to other switches survive.
  const remaining = sql`array_remove(${agents.disabledCapabilities}, ${name}::text)`
  const [updated] = await db.update(agents)
    .set({ disabledCapabilities: enabled ? remaining : sql`array_append(${remaining}, ${name}::text)` })
    .where(and(eq(agents.id, agent.id), eq(agents.orgId, orgId)))
    .returning({ disabled: agents.disabledCapabilities })
  if (!updated) return c.json({ error: 'agent not found' }, 404)
  return c.json(capabilities(updated.disabled, true))
})

const createSchema = z.object({
  name: z.string().min(1).max(200),
  systemPrompt: z.string().max(20_000).optional(),
  provider: z.enum(['anthropic', 'openai']).optional(),
  model: z.string().max(200).optional(),
})

const updateSchema = z.object({
  systemPrompt: z.string().max(20_000),
})

// List the current organization's agents for first-party management surfaces.
agentsRoute.get('/agents', async (c) => {
  const orgId = c.get('orgId')
  const search = c.req.query('search')?.trim()
  if (search && (search.length > 200 || search.includes('\0'))) return c.json({error: 'Invalid agent search'}, 400)
  const { limit, offset } = pageParams((name) => c.req.query(name))
  const rows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.orgId, orgId), search
      ? sql`(strpos(lower(${agents.name}), lower(${search})) > 0 OR ${agents.id}::text = lower(${search}))`
      : undefined))
    .orderBy(desc(agents.createdAt), desc(agents.id))
    .limit(limit)
    .offset(offset)
  return c.json(rows)
})

// Create an agent + its private (default) KB + the link, atomically.
agentsRoute.post('/agents', async (c) => {
  const orgId = c.get('orgId')
  const parsed = createSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  // provider/model are optional per-agent OVERRIDES — left unset, the agent inherits
  // the org's LLM config, which itself falls back to the .env defaults.
  const result = await db.transaction(async (tx) => {
    const [agent] = await tx
      .insert(agents)
      .values({
        orgId,
        name: parsed.data.name,
        ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
        ...(parsed.data.systemPrompt !== undefined ? { systemPrompt: parsed.data.systemPrompt } : {}),
      })
      .returning()

    const [kb] = await tx
      .insert(knowledgeBases)
      .values({ orgId, name: `${parsed.data.name} (private)`, isDefault: true, agentId: agent!.id })
      .returning()

    await tx
      .insert(agentKnowledgeBases)
      .values({ agentId: agent!.id, knowledgeBaseId: kb!.id, orgId })
    return { agent: agent!, privateKbId: kb!.id }
  })

  return c.json(result, 201)
})

// Agent details + the KBs it can read.
agentsRoute.get('/agents/:id', async (c) => {
  const orgId = c.get('orgId')
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  // Shared collections are available without a legacy agent link. A general
  // agent overview has no individual customer context.
  const kbs = await db
    .select({ id: knowledgeBases.id, name: knowledgeBases.name, isDefault: knowledgeBases.isDefault })
    .from(knowledgeBases)
    .where(and(eq(knowledgeBases.orgId, orgId), isNull(knowledgeBases.endUserId),
      or(eq(knowledgeBases.isDefault, false), eq(knowledgeBases.agentId, agent.id))))
    .orderBy(desc(knowledgeBases.isDefault), desc(knowledgeBases.createdAt))

  // Show the effective LLM config (after agent → org → .env resolution), minus the key.
  const resolved = await resolveLlmConfig(orgId, { provider: agent.provider, model: agent.model })
  const effectiveLlm = {
    provider: resolved.provider,
    model: resolved.model,
    ...(resolved.baseURL ? { baseURL: resolved.baseURL } : {}),
  }

  return c.json({ ...agent, knowledgeBases: kbs, effectiveLlm })
})

// Update operator-owned instructions without touching conversations or channel
// connections. An empty string intentionally restores the base Riwaq prompt.
agentsRoute.patch('/agents/:id', async (c) => {
  const orgId = c.get('orgId')
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  const parsed = updateSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  const [updated] = await db
    .update(agents)
    .set({ systemPrompt: parsed.data.systemPrompt.trim() })
    .where(eq(agents.id, agent.id))
    .returning()
  return c.json(updated!)
})
