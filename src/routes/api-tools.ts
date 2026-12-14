import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../types'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { isUuid } from '../lib/uuid'
import { pageParams } from '../lib/pagination'
import { ApiToolInputError, createApiTool, listApiTools, deleteApiTool, setApiToolEnabled, listIntegrationSecrets, upsertIntegrationSecret, listApiToolRuns, resolveApiToolRun } from '../services/api-tools'

export const apiToolsRoute = new Hono<AppEnv>()
apiToolsRoute.use('*', orgAuth)
const secretSchema = z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/), value: z.string().min(1).max(4000) }).strict()
const toolSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/), description: z.string().trim().min(1).max(1000),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), url: z.string().min(1).max(2000), parameters: z.unknown(),
  secretId: z.string().uuid().nullable().optional(), authHeader: z.string().min(1).max(100).optional(), authScheme: z.enum(['bearer', 'raw']).optional(),
  allowScheduled: z.boolean().optional(), enabled: z.boolean().optional(), idempotencyHeader: z.string().min(1).max(100).optional(),
  dataScope: z.enum(['customer', 'public']).optional(),
}).strict()

apiToolsRoute.onError((error, c) => {
  if (error instanceof ApiToolInputError) return c.json({ error: error.message }, 400)
  throw error
})

apiToolsRoute.get('/integration-secrets', async c => c.json(await listIntegrationSecrets(c.get('orgId'))))
apiToolsRoute.post('/integration-secrets', async c => {
  const parsed = secretSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  return c.json(await upsertIntegrationSecret(c.get('orgId'), parsed.data), 201)
})

apiToolsRoute.get('/agents/:id/api-tools', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  return c.json(await listApiTools(agent.orgId, agent.id))
})
apiToolsRoute.post('/agents/:id/api-tools', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const parsed = toolSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  return c.json(await createApiTool(agent.orgId, agent.id, parsed.data), 201)
})
apiToolsRoute.patch('/agents/:id/api-tools/:toolId', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  if (!isUuid(c.req.param('toolId'))) return c.json({ error: 'tool not found' }, 404)
  const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const tool = await setApiToolEnabled(agent.orgId, agent.id, c.req.param('toolId'), parsed.data.enabled)
  if (!tool) return c.json({ error: 'tool not found' }, 404)
  return c.json(tool)
})
apiToolsRoute.delete('/agents/:id/api-tools/:toolId', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('toolId')
  if (!isUuid(id) || !await deleteApiTool(agent.orgId, agent.id, id)) return c.json({ error: 'tool not found' }, 404)
  return c.json({ ok: true })
})

apiToolsRoute.get('/agents/:id/api-tool-runs', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const endUserId = c.req.query('endUserId')
  if (endUserId !== undefined && (!endUserId || endUserId.length > 500)) return c.json({ error: 'Invalid customer identity' }, 400)
  const { limit, offset } = pageParams(name => c.req.query(name))
  return c.json(await listApiToolRuns({ orgId: agent.orgId, agentId: agent.id, endUserId }, limit, offset))
})
apiToolsRoute.post('/agents/:id/api-tool-runs/:runId/resolve', async c => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const id = c.req.param('runId')
  if (!isUuid(id)) return c.json({ error: 'run not found' }, 404)
  const parsed = z.object({ resolution: z.enum(['succeeded', 'failed']), summary: z.string().trim().min(1).max(500), confirmedExternalOutcome: z.literal(true) }).strict()
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const resolved = await resolveApiToolRun({ orgId: agent.orgId, agentId: agent.id }, id, parsed.data)
  if (!resolved) return c.json({ error: 'Run is not uncertain or its execution lease is active' }, 409)
  return c.json(resolved)
})
