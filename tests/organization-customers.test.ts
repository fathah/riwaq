import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createScenarioDatabase } from './helpers/scenario-db'

const provider = vi.hoisted(() => ({ complete: vi.fn() }))
vi.mock('../src/lib/llm', async (original) => ({
  ...(await original<typeof import('../src/lib/llm')>()),
  complete: provider.complete,
}))
vi.mock('../src/lib/embeddings', () => {
  // Equal scores for every document make an unscoped query observable.
  const vector = () => [1, 0, 0, 0, 0, 0, 0, 0]
  return {
    EMBEDDING_DIM: 8,
    embedOne: async () => vector(),
    embed: async (texts: string[]) => texts.map(vector),
  }
})
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
const database = await createScenarioDatabase()
const { app } = await import('../src/index')
const { db, sql } = await import('../src/db/client')
const { agents, memories } = await import('../src/db/schema')
const { env } = await import('../src/env')
const { prepareChatTurn, runChatTurn } = await import('../src/services/chat')
const { getMemoryRevision, recallMemories } = await import('../src/services/memory')
const { executeTool } = await import('../src/services/tools')
const { processPendingLearningJob } = await import('../src/services/learning-jobs')
const { createAndIngest } = await import('../src/routes/documents')
const { processPendingIngestionJob } = await import('../src/services/ingestion-jobs')
const { resolveLlmConfig } = await import('../src/services/llm-config')
const original = { routing: env.AGENT_ROUTING_ENABLED, key: env.OPENAI_API_KEY }
const customer = 'cust-7'
const completion = (text: string) => ({ text, finishReason: 'stop', inputTokens: 5, outputTokens: 2 })
const orgs: string[] = []
async function api(key: string, method: string, path: string, body?: unknown, status = 200) {
  const response = await app.request(path, {
    method,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = (await response.json()) as any
  expect(response.status, method + ' ' + path).toBe(status)
  return data
}
async function company(name: string) {
  const org = await api('test-admin-token', 'POST', '/organizations', { name }, 201)
  orgs.push(org.id)
  const key: string = org.apiKey
  const call = (method: string, path: string, body?: unknown, status = 200) =>
    api(key, method, path, body, status)
  await call('POST', '/users/connect', { userId: customer, displayName: name + ' shopper' })
  const token = (await call('POST', '/users/' + customer + '/token', {}, 201)).token
  async function agent(name: string) {
    return call('POST', '/agents', { name, systemPrompt: 'Role ' + name }, 201)
  }
  async function seed(id: string, text: string) {
    const doc = await createAndIngest(org.id, id, 'policy', 'text', text, async () => {})
    await processPendingIngestionJob(doc.id)
  }
  return { id: org.id, call, agent, token, seed }
}
beforeEach(() => {
  env.AGENT_ROUTING_ENABLED = true
  provider.complete.mockReset().mockResolvedValue(completion('{"route":"knowledge","query":"phone"}'))
})
afterEach(async () => {
  env.AGENT_ROUTING_ENABLED = original.routing
  env.OPENAI_API_KEY = original.key
  for (const id of orgs.splice(0)) await sql`DELETE FROM organizations WHERE id=${id}`
})
afterAll(async () => {
  try {
    await sql.end({ timeout: 5 })
  } finally {
    await database.dispose()
  }
})

it('combines shared policy, the current SOP and one customer across agents without copying chats', async () => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(company))
  const support = await a!.agent('Support'),
    sales = await a!.agent('Sales'),
    returns = await a!.agent('Returns')
  const shared = await a!.call('POST', '/knowledge-bases', { name: 'Shop' }, 201)
  const own = await a!.call('POST', '/users/' + customer + '/knowledge-bases', { name: 'Orders' }, 201)
  await a!.seed(shared.id, 'Company A delivery rules')
  await a!.seed(own.id, 'Personal invoice INV-777')
  await a!.seed(support.privateKbId, 'Support playbook')
  await a!.seed(sales.privateKbId, 'Sales playbook')
  await a!.seed(returns.privateKbId, 'Returns playbook')
  provider.complete
    .mockResolvedValueOnce(completion('{"route":"action","query":"check purchase","customerFact":true}'))
    .mockResolvedValueOnce(completion('Private transcript from support'))
    .mockResolvedValueOnce(completion('Delivery policy'))
    .mockResolvedValueOnce(completion('["Customer ordered a mobile phone."]'))
  const first = await api(a!.token, 'POST', '/agents/' + support.agent.id + '/chat', {
    endUserId: 'bob',
    message: 'I ordered a mobile phone. What is your delivery policy for it?',
  })
  // Even an action classification must supply the policy for a mixed turn.
  expect(first.citations.map((row: { knowledgeBaseId: string }) => row.knowledgeBaseId)).toContain(shared.id)
  await processPendingLearningJob()
  const followUp = { message: 'What is the policy on the phone I ordered?', endUserId: customer }
  for (const current of [sales, returns]) {
    const turn = await prepareChatTurn({ ...followUp, agent: current.agent })
    expect(turn.system).toContain('Customer ordered a mobile phone.')
    expect(turn.system).toContain('Customer display name: A shopper')
    expect(turn.system).toContain('Company A delivery rules')
    expect(turn.system).toContain('Personal invoice INV-777')
    expect(turn.system).toContain(current.agent.name + ' playbook')
    expect(turn.system).not.toContain('Support playbook')
    expect(turn.system).not.toContain(current === sales ? 'Returns playbook' : 'Sales playbook')
    expect(turn.llmMessages).toEqual([{ role: 'user', content: followUp.message }])
    await expect(
      prepareChatTurn({ ...followUp, agent: current.agent, conversationId: first.conversationId }),
    ).rejects.toMatchObject({ status: 404 })
  }
  for (const org of [b!, c!]) {
    const other = await org.agent('Sales')
    const turn = await prepareChatTurn({ ...followUp, agent: other.agent })
    expect(turn.system).not.toMatch(/mobile phone|A shopper|INV-777|Company A|playbook/)
    await api(org.token, 'POST', '/agents/' + sales.agent.id + '/chat', { message: 'hi' }, 404)
    await org.call('GET', '/knowledge-bases/' + own.id + '/documents', undefined, 404)
    expect(await org.call('GET', '/users/' + customer + '/memories')).toEqual([])
  }
  for (const overrides of [{ endUserId: 'bob' }, { visibility: 'group' as const }]) {
    const turn = await prepareChatTurn({ ...followUp, agent: sales.agent, ...overrides })
    expect(turn.system).not.toMatch(/mobile phone|A shopper|INV-777/)
    expect(turn.system).toContain('Company A delivery rules')
    expect(turn.system).toContain('Sales playbook')
  }
  provider.complete.mockResolvedValueOnce(completion('{"route":"conversation","query":"followup"}'))
  const casual = await prepareChatTurn({
    agent: returns.agent,
    endUserId: customer,
    message: 'What did I mention earlier?',
  })
  expect(casual.system).toContain('Customer ordered a mobile phone.')
})

it('finds a paraphrased preference for an edit without including other customers or creating a duplicate', async () => {
  const a = await company('Shop')
  const b = await company('Another shop')
  const { agent } = await a.agent('Returns')
  const path = '/users/' + customer + '/memories'
  const saved = await a.call('POST', path, { fact: 'Prefers deliveries after 6 pm' }, 201)
  await b.call('POST', path, { fact: 'Delivery preference for another business' }, 201)
  await a.call('POST', '/users/connect', { userId: 'bob' })
  await a.call('POST', '/users/bob/memories', { fact: 'Delivery preference for Bob' }, 201)
  const turn = await prepareChatTurn({ agent, endUserId: customer, message: 'Correct my saved delivery preference.' })
  const listed = await executeTool(turn.toolContext!, {
    id: 'delivery', name: 'list_memories', arguments: '{"query":"delivery preference"}',
  })
  expect(JSON.parse(listed.content).result).toEqual([{ id: saved.id, fact: saved.fact }])
  const edit = await executeTool(turn.toolContext!, {
    id: 'update', name: 'remember_fact', arguments: '{"fact":"Prefers morning deliveries"}',
  })
  expect(edit.action.status).toBe('error')
  expect(await a.call('GET', path)).toMatchObject([{ id: saved.id, fact: saved.fact }])
})

it('handles profile creation before agents, edits from a second agent, forget and stale extraction', async () => {
  const a = await company('Shop')
  const path = '/users/' + customer + '/memories'
  const seeded = await a.call('POST', path, { fact: 'Phone order' }, 201)
  await a.call('POST', '/users/connect', { userId: 'bob' })
  await a.call('PATCH', '/users/bob/memories/' + seeded.id, { fact: 'unrelated' }, 404)
  await api(a.token, 'POST', path, { fact: 'operator only' }, 403)
  const { agent: support } = await a.agent('Support'),
    { agent: sales } = await a.agent('Sales')
  const first = await getMemoryRevision(support.id, customer)
  const ctx = {
    orgId: a.id,
    agentId: sales.id,
    endUserId: customer,
    requestKey: 'edit',
    sourceTurnId: 'x',
    timezone: 'UTC',
    memoryRevision: first,
  }
  const call = (id: string, name: string, args: unknown) =>
    executeTool({ ...ctx, operationKey: id }, { id, name, arguments: JSON.stringify(args) })
  const list = await call('list', 'list_memories', {})
  expect(JSON.parse(list.content).result).toEqual([{ id: seeded.id, fact: 'Phone order' }])
  const edit = await call('edit', 'remember_fact', { memoryId: seeded.id, fact: 'Blue phone order' })
  expect(edit.action.status).toBe('ok')
  expect(await getMemoryRevision(support.id, customer)).toBe(first + 1)
  expect(await recallMemories(support.id, customer)).toEqual(['Blue phone order'])
  expect((await a.call('GET', path))[0]).toMatchObject({ id: seeded.id, agentId: null, agentName: null })
  await a.call('PATCH', path + '/' + seeded.id, { fact: 'Green phone order' })
  expect(await recallMemories(sales.id, customer)).toEqual(['Green phone order'])
  provider.complete
    .mockResolvedValueOnce(completion('{"route":"memory","query":"order"}'))
    .mockResolvedValueOnce(completion('Noted.'))
  await runChatTurn({ agent: support, endUserId: customer, message: 'My order is blue.' })
  expect(await a.call('DELETE', path)).toMatchObject({ deleted: 1 })
  await processPendingLearningJob()
  expect(await recallMemories(support.id, customer)).toEqual([])
  expect(await recallMemories(sales.id, customer)).toEqual([])
  const fresh = await a.call('POST', path, { fact: 'New phone' }, 201)
  await a.call('DELETE', path + '/' + fresh.id)
  expect(await a.call('GET', path)).toEqual([])
})

it('keeps an organization customer after removing the originating agent, and rejects mixed ownership in storage', async () => {
  const a = await company('One'),
    b = await company('Two')
  const { agent: origin } = await a.agent('Support'),
    { agent: next } = await a.agent('Sales')
  const path = '/agents/' + origin.id + '/memories'
  for (const key of ['userId', 'end_user_id', 'orgId']) {
    await a.call('POST', path, { fact: 'Private order', [key]: customer }, 400)
  }
  expect(await a.call('GET', path)).toEqual([])
  await a.call('POST', path, { fact: 'Support-only note' }, 201)
  const record = await a.call('POST', path, { endUserId: customer, fact: 'Phone order' }, 201)
  expect(await a.call('GET', path + '?scope=agent')).toMatchObject([
    { endUserId: null, fact: 'Support-only note' },
  ])
  expect(await a.call('GET', '/agents/' + next.id + '/memories?scope=agent')).toEqual([])
  expect(await recallMemories(next.id, customer, [1, 0, 0, 0, 0, 0, 0, 0])).toEqual(['Phone order'])
  await expect(db.update(memories).set({ orgId: b.id }).where(eq(memories.id, record.id))).rejects.toThrow()
  await expect(sql`INSERT INTO memories(org_id,agent_id,end_user_id,fact,embedding) VALUES
    (${b.id},${origin.id},${customer},'wrong','[1,0,0,0,0,0,0,0]')`).rejects.toThrow()
  await db.delete(agents).where(eq(agents.id, origin.id))
  expect(await recallMemories(next.id, customer)).toEqual(['Phone order'])
  const facts = await a.call('GET', '/users/' + customer + '/memories')
  expect(facts).toMatchObject([{ id: record.id, agentId: null, agentName: null }])
  expect((await a.call('GET', '/users/' + customer)).user.memoryCount).toBe(1)
  expect((await b.call('GET', '/users/' + customer)).user.memoryCount).toBe(0)
})

it('lists more than a thousand agents with deterministic pages, scoped totals and literal search', async () => {
  const a = await company('Large'),
    b = await company('Other')
  await sql`WITH added AS (
      INSERT INTO agents(org_id,name) SELECT ${a.id},'Agent '||i FROM generate_series(1,1000) i RETURNING *
    ) INSERT INTO knowledge_bases(org_id,name,is_default,agent_id)
      SELECT org_id,name,true,id FROM added`
  const extra = await a.agent('Support_100%')
  await b.agent('Support_100%')
  await a.call('POST', '/knowledge-bases', { name: 'Shared' }, 201)
  await a.call('POST', '/users/' + customer + '/knowledge-bases', { name: 'Invoice' }, 201)
  const ids = new Set()
  for (let offset = 0; offset <= 1000; offset += 200) {
    const rows = await a.call('GET', '/agents?limit=200&offset=' + offset)
    for (const row of rows) {
      expect(row.orgId).toBe(a.id)
      ids.add(row.id)
    }
  }
  expect(ids.size).toBe(1001)
  for (const search of ['SUPPORT_100%', extra.agent.id, '%', '_']) {
    const hits = await a.call('GET', '/agents?search=' + encodeURIComponent(search))
    expect(hits.map((row: any) => row.id)).toEqual([extra.agent.id])
  }
  expect((await a.call('GET', '/organizations/usage')).usage).toMatchObject({
    agents: 1001,
    knowledgeBases: 1003,
    sharedKnowledgeBases: 1,
  })
  expect((await b.call('GET', '/organizations/usage')).usage).toMatchObject({
    agents: 1,
    knowledgeBases: 1,
    sharedKnowledgeBases: 0,
  })
})

it('reports only completed replies in the selected organization and time window', async () => {
  const a = await company('Activity A')
  const b = await company('Activity B')
  const path = '/organizations/activity'
  await api(a.token, 'GET', path, undefined, 403)
  const days = await a.call('GET', path)
  expect(days).toHaveLength(30)
  expect(days.every((d: any) => d.replies === 0 && d.tokens === 0)).toBe(true)
  for (const [index, org] of [a, a, b].entries()) {
    const { agent } = await org.agent('Activity ' + index)
    const [conv] = await sql`INSERT INTO conversations (agent_id,end_user_id) VALUES (${agent.id},${customer}) RETURNING id`
    await sql`INSERT INTO messages (conversation_id,role,content,completed,tokens,created_at) VALUES
      (${conv!.id},'assistant','private',true,12,now() - interval '1 day'),
      (${conv!.id},'assistant','partial',false,50,now()),
      (${conv!.id},'user','question',true,10,now()),
      (${conv!.id},'assistant','old',true,500,now() - interval '31 days')`
  }
  const result = await a.call('GET', path)
  expect(result[28]).toEqual({ day: days[28].day, replies: 2, tokens: 24 })
  expect(result.filter((d: any) => d.replies || d.tokens)).toHaveLength(1)
  expect((await b.call('GET', path))[28].replies).toBe(1)
})

it('keeps host provider credentials on the host-selected endpoint', async () => {
  const a = await company('Provider')
  env.OPENAI_API_KEY = 'host-fixture'
  await a.call('PUT', '/organizations/llm', { provider: 'openai', baseUrl: 'https://provider.example.org/v1' })
  expect((await resolveLlmConfig(a.id)).apiKey).toBe('')
  const { agent } = await a.agent('Support')
  const error = await a.call('POST', '/agents/' + agent.id + '/chat', { endUserId: customer, message: 'What can you help me with?' }, 400)
  expect(error.error).toContain('custom chat endpoint needs its own API key')
  expect(provider.complete).not.toHaveBeenCalled()
  await a.call('PUT', '/organizations/llm', { baseUrl: null })
  expect((await resolveLlmConfig(a.id)).apiKey).toBe('host-fixture')
  await a.call('PUT', '/organizations/llm', { baseUrl: 'https://provider.example.org/v1' })
  await a.call('PUT', '/organizations/llm', { apiKey: 'business-fixture' })
  expect((await resolveLlmConfig(a.id)).apiKey).toBe('business-fixture')
  const b = await company('Other')
  expect((await resolveLlmConfig(b.id, { provider: 'openai', model: null })).apiKey).toBe('host-fixture')
})

it('defaults all capabilities on and restricts atomic changes to the owning operator and agent', async () => {
  const a = await company('Capabilities')
  const other = await company('Other business')
  const support = await a.agent('Support')
  const sibling = await a.agent('Sales')
  const path = `/agents/${support.agent.id}/capabilities`
  const all = path + '?includeDisabled=true'
  const initial = await a.call('GET', all)
  expect(initial.tools).toHaveLength(12)
  expect(initial.tools.every((tool: { enabled: boolean }) => tool.enabled)).toBe(true)

  const off = { name: 'current_time', enabled: false }
  await api(a.token, 'PATCH', path, off, 403)
  await other.call('PATCH', path, off, 404)
  await other.call('GET', all, undefined, 404)
  for (const invalid of [{ ...off, name: 'api_orders' }, { ...off, enabled: 'false' }, { ...off, agentId: sibling.agent.id }])
    await a.call('PATCH', path, invalid, 400)
  expect(await a.call('GET', all)).toEqual(initial)

  await Promise.all([off, { ...off, name: 'search_knowledge' }].map(body => a.call('PATCH', path, body)))
  await a.call('PATCH', path, off)
  expect((await a.call('GET', path)).tools).toHaveLength(10)
  expect((await a.call('GET', all)).tools.slice(0, 2)).toMatchObject([
    { name: 'current_time', enabled: false }, { name: 'search_knowledge', enabled: false },
  ])
  expect(await a.call('GET', `/agents/${sibling.agent.id}/capabilities`)).toEqual(initial)
  await a.call('PATCH', path, { ...off, enabled: true })
  expect((await a.call('GET', path)).tools).toHaveLength(11)
  const originalTools = env.AGENT_TOOLS_ENABLED
  try {
    env.AGENT_TOOLS_ENABLED = false
    expect((await a.call('GET', path)).tools).toEqual([])
    await a.call('PATCH', path, { name: 'search_knowledge', enabled: true }, 403)
  } finally { env.AGENT_TOOLS_ENABLED = originalTools }
  expect((await a.call('GET', path)).tools).toHaveLength(11)
})

it('blocks automatic recall and retrieval on the restricted agent while keeping the original data', async () => {
  const a = await company('Private policies')
  const { agent, privateKbId } = await a.agent('Support')
  const path = `/agents/${agent.id}/capabilities`
  await a.seed(privateKbId, 'Policy number WIDGET-401')
  await a.call('POST', '/users/' + customer + '/memories', { fact: 'Prefers lavender' }, 201)
  const turn = () => prepareChatTurn({ agent, endUserId: customer, message: 'What is my policy?' })
  const before = await turn()
  expect(before.system).toContain('Prefers lavender')
  expect(before.system).toContain('WIDGET-401')
  for (const name of ['search_knowledge', 'list_memories', 'remember_fact', 'create_reminder'])
    await a.call('PATCH', path, { name, enabled: false })
  const restricted = await turn()
  expect(restricted.citations).toEqual([])
  expect(restricted.system).not.toMatch(/lavender|WIDGET-401|Private policies shopper|search_knowledge|list_memories/)
  await restricted.finalize('Done', 1, 1)
  const [job] = await sql`SELECT payload FROM learning_jobs WHERE message_id=${restricted.messageId}`
  expect(job!.payload).toMatchObject({ skipMemoryExtraction: true, skipReminderExtraction: true })
  // A job queued before revocation must also respect the current switches.
  const { processLearn } = await import('../src/services/learn')
  const autoExtract = env.REMINDER_AUTO_EXTRACT
  try {
    env.REMINDER_AUTO_EXTRACT = true
    provider.complete.mockClear()
    await processLearn({
      ...job!.payload, skipReminderExtraction: false, skipMemoryExtraction: false,
      skipTopicClassification: true, timezone: 'UTC',
    })
    expect(provider.complete).not.toHaveBeenCalled()
  } finally { env.REMINDER_AUTO_EXTRACT = autoExtract }
  await a.call('PATCH', path, { name: 'list_memories', enabled: true })
  expect((await turn()).system).toContain('Prefers lavender')
  await a.call('PATCH', path, { name: 'search_knowledge', enabled: true })
  expect((await turn()).system).toContain('WIDGET-401')
})
