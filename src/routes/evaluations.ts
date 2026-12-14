import { Hono } from 'hono'
import { z } from 'zod'
import { getAgentInOrg } from '../db/guards'
import { pageParams } from '../lib/pagination'
import { isUuid } from '../lib/uuid'
import { orgAuth } from '../middleware/auth'
import {
  createEvaluationSet,
  evaluationSetInput,
  getEvaluationSet,
  listEvaluationRuns,
  listEvaluationSets,
  runEvaluation,
} from '../services/evaluations'
import type { AppEnv } from '../types'

export const evaluationsRoute = new Hono<AppEnv>()
const sets = '/agents/:id/evaluations/sets'
const runs = '/agents/:id/evaluations/sets/:setId/runs'
const confirmation = z.object({ confirmUsage: z.literal(true) }).strict()

evaluationsRoute.use('/agents/:id/evaluations/*', orgAuth)

evaluationsRoute.get(sets, async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  return c.json(
    await listEvaluationSets(
      agent.id,
      pageParams((name) => c.req.query(name)),
    ),
  )
})

evaluationsRoute.post(sets, async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const input = evaluationSetInput.safeParse(await c.req.json().catch(() => null))
  if (!input.success) return c.json({ error: input.error.flatten() }, 400)
  return c.json(await createEvaluationSet(agent.id, input.data), 201)
})

evaluationsRoute.get(runs, async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  const setId = c.req.param('setId')
  if (!agent || !isUuid(setId) || !(await getEvaluationSet(agent.id, setId)))
    return c.json({ error: 'evaluation set not found' }, 404)
  return c.json(
    await listEvaluationRuns(
      setId,
      pageParams((name) => c.req.query(name)),
    ),
  )
})

evaluationsRoute.post(runs, async (c) => {
  const agent = await getAgentInOrg(c.req.param('id'), c.get('orgId'))
  const setId = c.req.param('setId')
  const set = agent && isUuid(setId) ? await getEvaluationSet(agent.id, setId) : undefined
  if (!agent || !set) return c.json({ error: 'evaluation set not found' }, 404)
  if (agent.disabledCapabilities.includes('search_knowledge'))
    return c.json({ error: 'Enable Search knowledge for this agent before running an evaluation.' }, 403)
  if (!confirmation.safeParse(await c.req.json().catch(() => null)).success)
    return c.json({ error: 'Set confirmUsage to true to authorize usage for this run.' }, 400)
  return c.json(await runEvaluation(agent, set, c.req.raw.signal), 201)
})
