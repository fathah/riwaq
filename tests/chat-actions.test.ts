import { beforeAll, afterAll, beforeEach, it, expect, vi } from 'vitest'
import { eq } from 'drizzle-orm'
const mock = vi.hoisted(() => ({ complete: vi.fn(), streamText: vi.fn(), processLearn: vi.fn() }))
vi.mock('../src/lib/embeddings', () => ({ EMBEDDING_DIM: 8, embed: async (s: string[]) => s.map(() => [1,0,0,0,0,0,0,0]), embedOne: async () => [1,0,0,0,0,0,0,0] }))
vi.mock('../src/lib/llm', async original => ({ ...await original<typeof import('../src/lib/llm')>(), complete: mock.complete, streamText: mock.streamText }))
vi.mock('../src/services/learn', () => ({ processLearn: mock.processLearn }))
const { app } = await import('../src/index')
const { migrate } = await import('../src/db/migrate')
const { db, sql } = await import('../src/db/client')
const { agents, messages, reminders, memories, organizations, endUsers } = await import('../src/db/schema')
const { prepareChatTurn, runPrepared, streamPrepared } = await import('../src/services/chat')
const { processPendingLearningJob } = await import('../src/services/learning-jobs')
const { executeTool } = await import('../src/services/tools')
const { claimToolRequest, saveToolRound } = await import('../src/services/tool-journal')
const { createMemory, forgetUserMemories } = await import('../src/services/memory')

async function api(method: string, path: string, key: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }))
  return { status: res.status, data: await res.json() as any }
}
async function setup(name: string) {
  const { data: org } = await api('POST', '/organizations', 'test-admin-token', { name })
  const { data: a } = await api('POST', '/agents', org.apiKey, { name })
  const [agent] = await db.select().from(agents).where(eq(agents.id, a.agent.id))
  await db.update(organizations).set({ webhookUrl: 'https://example.org/hook', webhookSecret: 'test', webhookSecretEncrypted: false }).where(eq(organizations.id, org.id))
  return { agent: agent!, key: org.apiKey as string }
}
const answer = (text = 'Done.') => ({ text, inputTokens: 20, outputTokens: 5, finishReason: 'stop' as const })
beforeAll(() => migrate())
afterAll(() => sql.end({ timeout: 5 }))
beforeEach(() => { vi.clearAllMocks(); mock.complete.mockReset(); mock.streamText.mockReset(); mock.processLearn.mockReset(); mock.processLearn.mockResolvedValue(undefined) })

it('returns the persisted assistant ID and atomically stages completed learning for feedback', async () => {
  const a = await setup('chat-contract')
  mock.complete.mockResolvedValue(answer('The policy is 30 days.'))
  const result = await api('POST', `/agents/${a.agent.id}/chat`, a.key, { message: 'What is the policy?', endUserId: 'alice', timezone: 'Asia/Kolkata' })
  expect(result.status).toBe(200)
  expect(result.data.messageId).toMatch(/^[a-f0-9-]{36}$/)
  const [stored] = await db.select().from(messages).where(eq(messages.id, result.data.messageId))
  expect(stored).toMatchObject({ content: 'The policy is 30 days.', completed: true })
  expect(stored!.replyToMessageId).toBeTruthy()
  const jobs = await sql`SELECT * FROM learning_jobs WHERE message_id = ${stored!.id}`
  expect(jobs).toHaveLength(1)
  expect(jobs[0]!.payload).toMatchObject({ timezone: 'Asia/Kolkata', memoryRevision: 0 })
  const feedback = await api('POST', `/messages/${stored!.id}/feedback`, a.key, { rating: 'up' })
  expect(feedback.status).toBe(200)
})

it('executes a real scoped reminder tool, includes its result in the next model round, and meters every round', async () => {
  const a = await setup('chat-tool')
  const dueAt = new Date(Date.now() + 86400000).toISOString()
  mock.complete.mockResolvedValueOnce({ ...answer(''), finishReason: 'tool_use', toolCalls: [{ id: 'call1', name: 'create_reminder', arguments: JSON.stringify({ title: 'Team call', message: 'Join the team call', dueAt, timezone: 'Asia/Kolkata' }) }] }).mockResolvedValueOnce(answer('Your reminder is scheduled.'))
  const prepared = await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Remind me tomorrow', timezone: 'Asia/Kolkata' })
  const result = await runPrepared(prepared)
  expect(result.actions).toEqual([{ name: 'create_reminder', status: 'ok', summary: 'Scheduled: Team call' }])
  expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 10 })
  const rows = await db.select().from(reminders).where(eq(reminders.agentId, a.agent.id))
  expect(rows).toHaveLength(1)
  expect(rows[0]!.endUserId).toBe('alice')
  const nextMessages = mock.complete.mock.calls[1]![0].messages
  expect(nextMessages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'call1' })
  expect(JSON.parse(nextMessages.at(-1).content)).toMatchObject({ ok: true })
  const jobs = await sql`SELECT payload FROM learning_jobs WHERE message_id = ${result.messageId}`
  expect(jobs[0]!.payload.skipReminderExtraction).toBe(true)
})

it('replays saved successful actions after a retry without recreating a reminder with new model arguments', async () => {
  const a = await setup('chat-replay')
  const input = { agent: a.agent, endUserId: 'alice', message: 'Remind me of the call', timezone: 'UTC', requestKey: 'channel:fixed-event' }
  mock.complete.mockResolvedValueOnce({ ...answer(''), finishReason: 'tool_use', toolCalls: [{ id: 'call1', name: 'create_reminder', arguments: JSON.stringify({ title: 'Call', message: 'Call', dueAt: new Date(Date.now() + 86400000).toISOString(), timezone: 'UTC' }) }] }).mockRejectedValueOnce(new Error('provider unavailable'))
  await expect(runPrepared(await prepareChatTurn(input))).rejects.toThrow('provider unavailable')
  mock.complete.mockResolvedValueOnce(answer('Your existing reminder is scheduled.'))
  const result = await runPrepared(await prepareChatTurn(input))
  const rows = await db.select().from(reminders).where(eq(reminders.agentId, a.agent.id))
  expect(rows).toHaveLength(1)
  expect(result.actions[0]!.status).toBe('ok')
  expect(mock.complete.mock.calls[2]![0].messages.some((m: any) => m.role === 'tool')).toBe(true)
})

it('keeps partial streaming usage, marks the answer incomplete, and does not learn from it', async () => {
  const a = await setup('chat-cancel')
  mock.streamText.mockImplementation(() => ({ tokens: (async function* () { yield 'Partial'; yield ' answer' })(), done: Promise.resolve({ inputTokens: 20, outputTokens: 6, finishReason: 'stop' }), snapshot: () => ({ inputTokens: 20, outputTokens: 3, usageEstimated: true }), cancel: vi.fn() }))
  const prepared = await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'hello' })
  const stream = streamPrepared(prepared)
  await stream.next()
  expect((await stream.next()).value).toMatchObject({ type: 'token', text: 'Partial' })
  await stream.return(undefined)
  const [stored] = await db.select().from(messages).where(eq(messages.id, prepared.messageId))
  expect(stored).toMatchObject({ content: 'Partial', tokens: 23, completed: false, usageEstimated: true })
  expect(await sql`SELECT * FROM learning_jobs WHERE message_id = ${prepared.messageId}`).toHaveLength(0)
})

it('does not execute tools after the caller aborts', async () => {
  const a = await setup('chat-abort-before-action')
  const controller = new AbortController()
  mock.complete.mockImplementationOnce(async () => {
    controller.abort()
    return { ...answer(''), finishReason: 'tool_use', toolCalls: [{ id: 'call1', name: 'remember_fact', arguments: '{"fact":"User likes blue"}' }] }
  })
  await expect(runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Remember blue' }), { signal: controller.signal })).rejects.toThrow('cancelled')
  expect(await db.select().from(memories).where(eq(memories.agentId, a.agent.id))).toHaveLength(0)
  expect(await sql`SELECT * FROM agent_tool_runs WHERE agent_id = ${a.agent.id}`).toHaveLength(0)
})

it('only lets the current unexpired request owner save a model round for replay', async () => {
  const { agent } = await setup('chat-round-ownership')
  const ctx = { agentId: agent.id, orgId: agent.orgId, endUserId: 'alice', sourceTurnId: 'turn', requestKey: 'http:retry', timezone: 'UTC' }
  const save = (token: string, id: string) => saveToolRound(ctx, 0, 0, '', [{ id, name: 'current_time', arguments: '{}' }], token)
  const first = await claimToolRequest(ctx)
  try {
    await sql`UPDATE agent_tool_requests SET lease_until = now() - interval '1 second' WHERE lease_token = ${first.token}`
    await expect(save(first.token, 'expired')).rejects.toThrow('Request lease lost')
    const retry = await claimToolRequest(ctx)
    try {
      await expect(save(first.token, 'stale')).rejects.toThrow('Request lease lost')
      await first.release()
      expect(await save(retry.token, 'current')).toMatchObject([{ call_id: 'current' }])
    } finally {
      await retry.release()
    }
  } finally {
    await first.release()
  }
})

it('enforces tool ownership and validation instead of trusting model-provided IDs or dates', async () => {
  const a = await setup('tool-authority')
  const other = await createMemory({ agentId: a.agent.id, endUserId: 'bob', fact: 'Bob private' })
  const ctx = { agentId: a.agent.id, orgId: a.agent.orgId, endUserId: 'alice', sourceTurnId: '00000000-0000-0000-0000-000000000001', requestKey: 'test', timezone: 'UTC' }
  const unauthorized = await executeTool(ctx, { id: 'x', name: 'forget_memory', arguments: JSON.stringify({ memoryId: other.id }) })
  expect(unauthorized.action.status).toBe('error')
  expect(await db.select().from(memories).where(eq(memories.id, other.id))).toHaveLength(1)
  const missingTime = await executeTool(ctx, { id: 'y', name: 'create_reminder', arguments: '{"title":"Call","message":"Call","dueAt":"2099-01-01","timezone":"UTC"}' })
  expect(missingTime.action.status).toBe('error')
  const forgedScope = await executeTool(ctx, { id: 'z', name: 'remember_fact', arguments: '{"fact":"test","endUserId":"bob"}' })
  expect(forgedScope.action.status).toBe('error')
})

it('keeps private memories, reminders, and timezone out of group turns even if the model requests them', async () => {
  const a = await setup('group-personal-state')
  await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Private hello', timezone: 'Asia/Dubai' })
  const privateFact = 'Private-only sentinel: Alice has a confidential medical appointment'
  await createMemory({ agentId: a.agent.id, endUserId: 'alice', fact: privateFact })
  const prepared = await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'What do you remember about me?',
    timezone: 'Europe/London', visibility: 'group', requestKey: 'public-event' })
  expect(prepared.system).not.toContain(privateFact)
  expect(prepared.system).not.toContain('Asia/Dubai')
  expect(prepared.toolContext).toMatchObject({ timezone: 'UTC', visibility: 'group', requestKey: 'group:public-event' })
  const [user] = await db.select().from(endUsers).where(eq(endUsers.orgId, a.agent.orgId))
  expect(user!.timezone).toBe('Asia/Dubai')
  mock.complete.mockResolvedValueOnce({ ...answer(''), finishReason: 'tool_use', toolCalls: [
    { id: 'private-read', name: 'list_memories', arguments: '{}' },
    { id: 'private-reminders', name: 'list_reminders', arguments: '{}' },
    { id: 'private-write', name: 'remember_fact', arguments: '{"fact":"Group statement"}' },
  ] }).mockResolvedValueOnce(answer('Please continue in a private chat for personal information.'))
  await expect(runPrepared(prepared)).rejects.toThrow('Agent requested an unavailable tool')
  expect(mock.complete.mock.calls[0]![0].tools.map((tool: any) => tool.name)).toEqual(['current_time', 'search_knowledge'])
  expect(await sql`SELECT * FROM agent_tool_runs WHERE agent_id = ${a.agent.id}`).toHaveLength(0)
  const forbidden = await executeTool(prepared.toolContext!, { id: 'direct', name: 'list_memories', arguments: '{}' })
  expect(forbidden.action.status).toBe('error')
  const result = await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'What do you remember about me?',
    visibility: 'group', requestKey: 'public-event' }))
  expect(JSON.stringify(mock.complete.mock.calls[1]![0].messages)).not.toContain(privateFact)
  expect(await db.select().from(memories).where(eq(memories.agentId, a.agent.id))).toHaveLength(1)
  const [job] = await sql`SELECT payload FROM learning_jobs WHERE message_id = ${result.messageId}`
  expect(job!.payload).toMatchObject({ skipMemoryExtraction: true, skipReminderExtraction: true, timezone: 'UTC' })
  expect(job!.payload.memoryRevision).toBeUndefined()
})

it('rejects resuming private history from a group even for the same canonical customer', async () => {
  const a = await setup('conversation-visibility')
  const privateTurn = await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'A private account detail' })
  await privateTurn.finalize('Private account answer', 1, 1)
  await expect(prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Repeat it to the group',
    conversationId: privateTurn.conversationId, visibility: 'group' })).rejects.toMatchObject({ status: 403 })
  const groupTurn = await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Group question', visibility: 'group' })
  await expect(prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Private question',
    conversationId: groupTurn.conversationId })).rejects.toMatchObject({ status: 403 })
})

it('does not replay private saved tool results into group context', async () => {
  const a = await setup('group-journal-boundary')
  await sql`INSERT INTO agent_tool_runs (agent_id, end_user_id, request_key, round, position, call_id, name, arguments, result)
    VALUES (${a.agent.id}, 'alice', 'shared-key', 0, 0, 'private-call', 'list_memories', '{}',
      '{"content":"PRIVATE SAVED MEMORY","action":{"name":"list_memories","status":"ok","summary":"Private"}}'::jsonb)`
  mock.complete.mockResolvedValueOnce(answer('Public answer'))
  await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Hello group', visibility: 'group', requestKey: 'shared-key' }))
  expect(JSON.stringify(mock.complete.mock.calls[0]![0].messages)).not.toContain('PRIVATE SAVED MEMORY')
  await sql`INSERT INTO agent_tool_runs (agent_id, end_user_id, request_key, round, position, call_id, name, arguments, result)
    VALUES (${a.agent.id}, 'alice', 'group:invalid-cache', 0, 0, 'private-call', 'list_memories', '{}',
      '{"content":"PRIVATE SAVED MEMORY","action":{"name":"list_memories","status":"ok","summary":"Private"}}'::jsonb)`
  await expect(runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Hello group', visibility: 'group', requestKey: 'invalid-cache' })))
    .rejects.toThrow('Saved action is not available')
  expect(mock.complete).toHaveBeenCalledTimes(1)
})

it('recovers durable learning after a worker restart and completes only once', async () => {
  // Drain prior test jobs deterministically, then process a fresh single job.
  await sql`UPDATE learning_jobs SET completed_at = now()`
  const a = await setup('learn-outbox')
  mock.complete.mockResolvedValue(answer())
  const result = await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'hello' }))
  await sql`UPDATE learning_jobs SET leased_until = now() - interval '1 minute' WHERE message_id = ${result.messageId}`
  await processPendingLearningJob()
  await processPendingLearningJob()
  expect(mock.processLearn).toHaveBeenCalledTimes(1)
  const [job] = await sql`SELECT completed_at FROM learning_jobs WHERE message_id = ${result.messageId}`
  expect(job!.completed_at).not.toBeNull()
})

it('does not run incomplete tool-only streams that end without a valid finish reason', async () => {
  const a = await setup('truncated-tool')
  mock.streamText.mockReturnValueOnce({ tokens: (async function* () {})(), done: Promise.resolve({ inputTokens: 20, outputTokens: 5, completed: false, finishReason: 'other', toolCalls: [{ id: 'bad', name: 'remember_fact', arguments: '{"fact":"User likes blue"}' }] }) })
  const stream = streamPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'Remember blue' }))
  await stream.next()
  await expect(stream.next()).rejects.toThrow('Incomplete tool request')
  expect(await db.select().from(memories).where(eq(memories.agentId, a.agent.id))).toHaveLength(0)
  expect(await sql`SELECT * FROM agent_tool_runs WHERE agent_id = ${a.agent.id}`).toHaveLength(0)
})

it('does not restore a forgotten memory after a crash between mutation and outer journal persistence', async () => {
  const a = await setup('memory-journal-window')
  const input = { agent: a.agent, endUserId: 'alice', message: 'Remember Paris', requestKey: 'fixed-memory-event' }
  mock.complete.mockResolvedValueOnce({ ...answer(''), finishReason: 'tool_use', toolCalls: [{ id: 'call1', name: 'remember_fact', arguments: '{"fact":"User lives in Paris"}' }] }).mockRejectedValueOnce(new Error('provider unavailable'))
  await expect(runPrepared(await prepareChatTurn(input))).rejects.toThrow('provider unavailable')
  await sql`UPDATE agent_tool_runs SET result = NULL WHERE agent_id = ${a.agent.id}`
  await forgetUserMemories(a.agent.id, 'alice')
  mock.complete.mockResolvedValueOnce(answer('The earlier action was already handled.'))
  await runPrepared(await prepareChatTurn(input))
  expect(await db.select().from(memories).where(eq(memories.agentId, a.agent.id))).toHaveLength(0)
})

it('exposes failed background jobs and lets only their operator retry them', async () => {
  const a = await setup('learning-retry-api')
  mock.complete.mockResolvedValue(answer())
  const result = await runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: 'alice', message: 'hello' }))
  await sql`UPDATE learning_jobs SET attempts = 5 WHERE message_id = ${result.messageId}`
  const list = await api('GET', `/agents/${a.agent.id}/learning-jobs`, a.key)
  expect(list.data[0]).toMatchObject({ messageId: result.messageId, status: 'error' })
  expect(JSON.stringify(list.data)).not.toContain('userMessage')
  const other = await setup('learning-retry-other')
  expect((await api('POST', `/agents/${a.agent.id}/learning-jobs/${result.messageId}/retry`, other.key)).status).toBe(404)
  expect((await api('POST', `/agents/${a.agent.id}/learning-jobs/${result.messageId}/retry`, a.key)).status).toBe(202)
})

it('rejects every revoked built-in at execution, including previously prepared and scheduled calls', async () => {
  const { agent, key } = await setup('capability-execution')
  const path = `/agents/${agent.id}/capabilities`
  const { toolsForContext, BASIC_TOOLS } = await import('../src/services/tools')
  const turn = await prepareChatTurn({ agent, endUserId: 'alice', message: 'What time is it?' })
  const context = turn.toolContext!
  for (const { name } of BASIC_TOOLS) {
    expect((await api('PATCH', path, key, { name, enabled: false })).status).toBe(200)
    const result = await executeTool(context, { id: name, name, arguments: '{}' })
    expect(result.action).toMatchObject({ name, status: 'error', summary: 'Unknown or disabled tool' })
  }
  expect(await toolsForContext(context)).toEqual([])
  expect(await toolsForContext({ ...context, execution: 'scheduled' })).toEqual([])
  expect(await toolsForContext({ ...context, visibility: 'group' })).toEqual([])
  mock.complete.mockResolvedValueOnce({ ...answer(''), finishReason: 'tool_use',
    toolCalls: [{ id: 'forged', name: 'remember_fact', arguments: '{"fact":"Private"}' }] })
  await expect(runPrepared(turn)).rejects.toThrow('unavailable tool')
  expect(mock.complete.mock.calls[0]![0].tools).toEqual([])
  expect(await db.select().from(memories).where(eq(memories.orgId, agent.orgId))).toHaveLength(0)
  await api('PATCH', path, key, { name: 'current_time', enabled: true })
  expect((await executeTool(context, { id: 'time', name: 'current_time', arguments: '{}' })).action.status).toBe('ok')
})

it('does not replay a disabled learned step or reuse a revoked journal result', async () => {
  const { agent, key } = await setup('capability-replay')
  const input = { agent, endUserId: 'alice', message: 'List reminders and time', requestKey: 'retry' }
  const step = { id: 'time', name: 'current_time', arguments: '{}' }
  mock.complete.mockResolvedValueOnce({ ...answer(''), finishReason: 'tool_use', toolCalls: [step] })
    .mockRejectedValueOnce(new Error('interrupted'))
  await expect(runPrepared(await prepareChatTurn(input))).rejects.toThrow('interrupted')
  await api('PATCH', `/agents/${agent.id}/capabilities`, key, { name: step.name, enabled: false })
  await expect(runPrepared(await prepareChatTurn(input))).rejects.toMatchObject({ status: 403 })
  const fresh = await prepareChatTurn({ ...input, requestKey: 'fresh' })
  fresh.learnedCalls = [step, { ...step, id: 'reminders', name: 'list_reminders' }]
  mock.complete.mockResolvedValueOnce(answer('Unavailable'))
  expect((await runPrepared(fresh)).actions).toEqual([])
})
