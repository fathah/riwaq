import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from '../db/client'
import type { ToolCall } from '../lib/llm'
import type { Action } from './tools'

export function privateQueryKey(message: string): string {
  return createHash('sha256').update(message.trim().normalize('NFC')).digest('hex')
}

// Learn a composition of local reads. Never store arbitrary arguments, tool
// outputs, identifiers, generated code, credentials, or external integrations.
const empty = z.object({}).strict()
const step = z.discriminatedUnion('name', [
  z.object({ name: z.literal('current_time'), args: empty }),
  z.object({ name: z.literal('list_schedules'), args: empty }),
  z.object({ name: z.literal('list_memories'), args: empty }),
  z.object({
    name: z.literal('list_reminders'),
    args: z
      .object({
        status: z.enum(['scheduled', 'firing', 'completed', 'error', 'cancelled']).optional(),
      })
      .strict(),
  }),
])
const plan = z
  .array(step)
  .min(2)
  .max(4)
  .refine((steps) => new Set(steps.map((s) => s.name)).size === steps.length)
type Steps = z.infer<typeof plan>

export function successfulReadPlan(
  calls: Pick<ToolCall, 'name' | 'arguments'>[],
  actions: Action[],
): Steps | null {
  if (
    calls.length < 2 ||
    calls.length > 4 ||
    calls.length !== actions.length ||
    actions.some((action, i) => action.status !== 'ok' || action.name !== calls[i]?.name)
  )
    return null
  try {
    const parsed = plan.safeParse(calls.map((call) => ({ name: call.name, args: JSON.parse(call.arguments) })))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type Scope = { agentId: string; endUserId: string }
type Skill = { id: string; trigger: string; steps: Steps }

// Derive skills from their source messages. Customer merges, message deletion,
// changed feedback and a later unsuccessful attempt take effect immediately.
// Only a positive vote or two consecutive identical successes qualify.
export async function learnedSkills(
  scope: Scope,
  limit: number,
  offset: number,
  queryKey?: string,
): Promise<Skill[]> {
  const rows = await sql<Skill[]>`
    WITH attempts AS (
      SELECT DISTINCT ON (m.private_query_key, m.reply_to_message_id)
        m.private_query_key AS id, m.reply_to_message_id AS question,
        m.feedback, m.read_plan AS steps, source.created_at
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      JOIN messages source ON source.id = m.reply_to_message_id AND source.conversation_id = c.id AND source.role = 'user'
      WHERE c.agent_id = ${scope.agentId} AND c.end_user_id = ${scope.endUserId}
        AND c.visibility = 'private' AND m.completed AND m.role = 'assistant'
        AND m.private_query_key IS NOT NULL
        ${queryKey ? sql`AND m.private_query_key = ${queryKey}` : sql``}
      ORDER BY m.private_query_key, m.reply_to_message_id, m.created_at DESC, m.id DESC
    ), ranked AS (
      SELECT *, row_number() OVER w AS rank, lead(steps) OVER w AS previous_steps,
        lead(feedback) OVER w AS previous_vote
      FROM attempts WINDOW w AS (PARTITION BY id ORDER BY created_at DESC, question DESC)
    )
    SELECT r.id, q.content AS trigger, r.steps FROM ranked r
    JOIN messages q ON q.id = r.question AND q.role = 'user'
    WHERE rank = 1 AND r.steps IS NOT NULL AND r.feedback IS DISTINCT FROM 'down'
      AND (r.feedback = 'up' OR (r.steps = previous_steps AND previous_vote IS DISTINCT FROM 'down'))
    ORDER BY r.created_at DESC, r.id LIMIT ${limit} OFFSET ${offset}`
  // Revalidate stored steps at execution, including historical rows from any
  // previous version. Arbitrary tool names and arguments never reach the planner.
  return rows.flatMap((row) => {
    const parsed = plan.safeParse(row.steps)
    return parsed.success && privateQueryKey(row.trigger) === row.id ? [{ ...row, steps: parsed.data }] : []
  })
}

export async function learnedCalls(scope: Scope, queryKey: string): Promise<ToolCall[]> {
  const [match] = await learnedSkills(scope, 1, 0, queryKey)
  return match?.steps.map((s) => ({ id: randomUUID(), name: s.name, arguments: JSON.stringify(s.args) })) ?? []
}

export async function forgetSkill(scope: Scope, id: string): Promise<boolean> {
  const result = await sql`
    UPDATE messages m SET read_plan = NULL FROM conversations c
    WHERE m.conversation_id = c.id AND c.visibility = 'private'
      AND c.agent_id = ${scope.agentId} AND c.end_user_id = ${scope.endUserId}
      AND m.private_query_key = ${id} AND m.read_plan IS NOT NULL`
  return result.count > 0
}
