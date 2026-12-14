import { sql } from '../db/client'
import { randomUUID } from 'node:crypto'
import type { ToolCall } from '../lib/llm'
import { executeTool, type ToolContext } from './tools'

type ExecutionResult = Awaited<ReturnType<typeof executeTool>>
type Row = { round: number; position: number; call_id: string; name: string; arguments: string; assistant_text: string; memory_revision: number | null; result: ExecutionResult | null }

export async function claimToolRequest(ctx: Pick<ToolContext, 'agentId' | 'endUserId' | 'requestKey' | 'requestFingerprint'>) {
  const token = randomUUID()
  const claimed = await sql<{ source_turn_id: string | null }[]>`INSERT INTO agent_tool_requests (agent_id, end_user_id, request_key, lease_token, lease_until, request_fingerprint)
    VALUES (${ctx.agentId}, ${ctx.endUserId}, ${ctx.requestKey}, ${token}, now() + interval '3 minutes', ${ctx.requestFingerprint??null})
    ON CONFLICT (agent_id, end_user_id, request_key) DO UPDATE SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until,
      request_fingerprint = coalesce(agent_tool_requests.request_fingerprint, EXCLUDED.request_fingerprint)
    WHERE (agent_tool_requests.lease_until IS NULL OR agent_tool_requests.lease_until < now())
      AND (EXCLUDED.request_fingerprint IS NULL OR agent_tool_requests.request_fingerprint IS NULL OR agent_tool_requests.request_fingerprint = EXCLUDED.request_fingerprint)
    RETURNING source_turn_id`
  if (!claimed.length) throw Object.assign(new Error('This request is already being processed or its idempotency key was reused with different content'),{status:409})
  let lost = false
  const renew = async () => {
    const updated = await sql`UPDATE agent_tool_requests SET lease_until = now() + interval '3 minutes' WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey} AND lease_token = ${token} AND lease_until > now() RETURNING lease_token`
    if (!updated.length) lost = true
  }
  const timer = setInterval(() => { void renew().catch(() => { lost = true }) }, 30_000)
  timer.unref()
  return {
    token,
    sourceTurnId: claimed[0]!.source_turn_id ?? undefined,
    assert: async () => { if (lost) throw new Error('Request lease lost'); await renew(); if (lost) throw new Error('Request lease lost') },
    release: async () => {
      clearInterval(timer)
      await sql`UPDATE agent_tool_requests SET lease_token = NULL, lease_until = NULL WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey} AND lease_token = ${token}`
    },
  }
}

export async function loadToolJournal(ctx: ToolContext): Promise<Row[]> {
  return sql<Row[]>`SELECT round, position, call_id, name, arguments, assistant_text, memory_revision, result FROM agent_tool_runs WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey} ORDER BY position`
}

export async function saveToolRound(ctx: ToolContext, round: number, position: number, text: string, calls: ToolCall[], leaseToken: string): Promise<Row[]> {
  await sql.begin(async tx => {
    // A model response can arrive after a retry has taken over. Hold the claim
    // through all inserts so a stale worker cannot seed that retry's journal.
    const [owned] = await tx`SELECT 1 FROM agent_tool_requests
      WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey}
        AND lease_token = ${leaseToken} AND lease_until > clock_timestamp() FOR UPDATE`
    if (!owned) throw new Error('Request lease lost')
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!
      await tx`INSERT INTO agent_tool_runs (agent_id, end_user_id, request_key, round, position, call_id, name, arguments, assistant_text, memory_revision) VALUES (${ctx.agentId}, ${ctx.endUserId}, ${ctx.requestKey}, ${round}, ${position + i}, ${call.id}, ${call.name}, ${call.arguments}, ${text}, ${ctx.memoryRevision ?? null}) ON CONFLICT DO NOTHING`
    }
  })
  return (await loadToolJournal(ctx)).filter(r => r.round === round)
}

export async function runJournaledTool(ctx: ToolContext, row: Row): Promise<ExecutionResult> {
  // Reload a prior call's revision advancement; the caller may hold a snapshot
  // taken before an earlier operation in this same round completed.
  const [fresh] = await sql<Row[]>`SELECT memory_revision FROM agent_tool_runs WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey} AND position = ${row.position}`
  // A failed scheduled read has no effect to duplicate. Let a later attempt
  // re-run it instead of permanently poisoning the workflow's action history.
  let refreshFailure = ctx.execution === 'scheduled' && row.result?.action.status === 'error'
    && ['current_time', 'search_knowledge', 'list_memories', 'list_reminders'].includes(row.name)
  if (row.name.startsWith('api_') && row.result?.action.status === 'error') {
    try {
      const value = JSON.parse(row.result.content)
      refreshFailure = value?.ok === false && value?.confirmationRequired !== true
    } catch { /* Preserve malformed historical results rather than authorizing a new effect. */ }
  }
  // API failures are backed by their own durable effect ledger. Resume that
  // exact operation key after a timeout or operator reconciliation; permanent
  // outer caching would otherwise hide the resolved outcome forever.
  const result = row.result && !refreshFailure ? row.result : await executeTool({ ...ctx, memoryRevision: fresh?.memory_revision ?? row.memory_revision ?? ctx.memoryRevision, operationKey: `${ctx.requestKey}:${row.position}` }, { id: row.call_id, name: row.name, arguments: row.arguments })
  await sql`UPDATE agent_tool_runs SET result = ${JSON.stringify(result)}::jsonb WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey} AND position = ${row.position}
    AND (result IS NULL OR (${refreshFailure} AND result->'action'->>'status' = 'error'))`
  if (result.memoryRevision !== undefined) {
    await sql`UPDATE agent_tool_runs SET memory_revision = ${result.memoryRevision} WHERE agent_id = ${ctx.agentId} AND end_user_id = ${ctx.endUserId} AND request_key = ${ctx.requestKey} AND round = ${row.round} AND position > ${row.position} AND result IS NULL AND memory_revision = ${fresh?.memory_revision ?? row.memory_revision ?? ctx.memoryRevision ?? -1}`
    ctx.memoryRevision = result.memoryRevision
  }
  return result
}
