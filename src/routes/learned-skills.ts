import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppEnv } from '../types'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import { pageParams } from '../lib/pagination'
import { forgetSkill, learnedSkills } from '../services/learned-skills'

export const learnedSkillsRoute = new Hono<AppEnv>()
learnedSkillsRoute.use('*', orgAuth)

async function owner(c: Context<AppEnv>) {
  const agent = await getAgentInOrg(c.req.param('id') ?? '', c.get('orgId'))
  if (!agent) return c.json({ error: 'agent not found' }, 404)
  const signed = c.get('endUserId')
  const requested = c.req.query('endUserId')
  if (signed && requested !== undefined && signed !== requested)
    return c.json({ error: 'customer scope mismatch' }, 403)
  const endUserId = signed ?? requested
  if (!endUserId?.trim() || endUserId.length > 500) return c.json({ error: 'endUserId is required' }, 400)
  return { agentId: agent.id, endUserId }
}

learnedSkillsRoute.get('/agents/:id/learned-skills', async (c) => {
  const scope = await owner(c)
  if (scope instanceof Response) return scope
  const { limit, offset } = pageParams((name) => c.req.query(name))
  return c.json(await learnedSkills(scope, limit, offset))
})

learnedSkillsRoute.delete('/agents/:id/learned-skills/:skillId', async (c) => {
  const scope = await owner(c)
  if (scope instanceof Response) return scope
  const id = c.req.param('skillId')
  if (!/^[0-9a-f]{64}$/.test(id) || !(await forgetSkill(scope, id)))
    return c.json({ error: 'skill not found' }, 404)
  return c.json({ ok: true })
})
