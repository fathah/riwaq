import { Hono } from 'hono'
import { and, count, desc, eq, gte, lte, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, conversations, messages, topics } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { getAgentInOrg } from '../db/guards'
import type { AppEnv } from '../types'

export const analyticsRoute = new Hono<AppEnv>()
analyticsRoute.use('*', orgAuth)

// Only daily totals leave the database. UTC day boundaries are independent of
// the timezone configured on the database or the dashboard server.
analyticsRoute.get('/organizations/activity', async c => {
  const now = new Date()
  const first = new Date(now)
  first.setUTCHours(0, 0, 0, 0)
  first.setUTCDate(first.getUTCDate() - 29)
  const day = sql<string>`to_char(${messages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`
  const totals = await db.select({
    day, replies: count(), tokens: sql`sum(${messages.tokens})`.mapWith(Number),
  }).from(agents)
    .innerJoin(conversations, eq(conversations.agentId, agents.id))
    .innerJoin(messages, eq(messages.conversationId, conversations.id))
    .where(and(
      eq(agents.orgId, c.get('orgId')), eq(messages.role, 'assistant'), eq(messages.completed, true),
      gte(messages.createdAt, first), lte(messages.createdAt, now),
    )).groupBy(day)
  const byDay = new Map(totals.map(row => [row.day, row]))
  c.header('Cache-Control', 'no-store')
  return c.json(Array.from({ length: 30 }, (_, i) => {
    const date = new Date(first.getTime() + i * 86_400_000).toISOString().slice(0, 10)
    return byDay.get(date) ?? { day: date, replies: 0, tokens: 0 }
  }))
})

// Per-agent "most asked", straight from the auto-formed topic clusters.
analyticsRoute.get('/agents/:id/analytics/top-questions', async (c) => {
  const orgId = c.get('orgId')
  const agent = await getAgentInOrg(c.req.param('id'), orgId)
  if (!agent) return c.json({ error: 'agent not found' }, 404)

  // Clamp to [1,100]; a negative/NaN limit would otherwise reach `LIMIT -5` → 500.
  const requested = Number(c.req.query('limit'))
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 100) : 20
  const rows = await db
    .select({ label: topics.label, count: topics.count, lastSeen: topics.lastSeen })
    .from(topics)
    .where(eq(topics.agentId, agent.id))
    .orderBy(desc(topics.count), desc(topics.lastSeen))
    .limit(limit)

  return c.json(rows)
})
