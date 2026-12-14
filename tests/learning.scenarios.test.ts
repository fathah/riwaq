import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { createScenarioDatabase } from './helpers/scenario-db'

const scenarioDatabase = await createScenarioDatabase()
const { app } = await import('../src/index')
const { db, sql } = await import('../src/db/client')
const { chunks, documents, learnedAnswers, learnedAnswerVotes, organizations } = await import('../src/db/schema')
const { env } = await import('../src/env')
const { embedOne } = await import('../src/lib/embeddings')
const { clearLlmClientCache } = await import('../src/lib/llm')
const { signEndUserToken } = await import('../src/lib/end-user-token')
const { captureUpvote, processPendingLearnedPromotions } = await import('../src/services/learning')
const { performIngest } = await import('../src/services/ingest')
const { searchChunks } = await import('../src/services/retrieve')

const original = { embeddingsProvider: env.EMBEDDINGS_PROVIDER, embeddingsBase: env.EMBEDDINGS_BASE_URL,
  embeddingsKey: env.EMBEDDINGS_API_KEY, provider: env.LLM_DEFAULT_PROVIDER, model: env.LLM_DEFAULT_MODEL,
  openaiBase: env.OPENAI_BASE_URL, openaiKey: env.OPENAI_API_KEY, routing: env.AGENT_ROUTING_ENABLED, tools: env.AGENT_TOOLS_ENABLED }
const reviewed = { question: 'What is the standard return period?', answer: 'Eligible returns are accepted within 30 days.', confirmShared: true }
const orgIds: string[] = []
const answers = new Map<string, string>()
const embeddingInputs: string[][] = []
const providerInputs: Array<{ role: string; content: string }[]> = []
let server: Server, fixtureBase = '', failNextEmbedding = false

async function request(method: string, path: string, credential: string, body?: unknown) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: response.status, data: await response.json() as any }
}
async function organization(name: string) {
  const created = await request('POST', '/organizations', 'test-admin-token', { name })
  expect(created.status).toBe(201)
  orgIds.push(created.data.id)
  const agent = await request('POST', '/agents', created.data.apiKey, { name: `${name} assistant` })
  expect(agent.status).toBe(201)
  return { orgId: created.data.id as string, key: created.data.apiKey as string,
    agentId: agent.data.agent.id as string, kbId: agent.data.privateKbId as string }
}
type Owner = Awaited<ReturnType<typeof organization>>
const token = (owner: Owner, customer: string) => signEndUserToken({ orgId: owner.orgId, sub: customer, exp: Math.floor(Date.now() / 1000) + 600 })
const reviewPath = (owner: Owner, candidateId: string, action = 'approve') => `/agents/${owner.agentId}/learned-answers/${candidateId}/${action}`
async function chat(owner: Owner, customer: string, question: string, answer?: string) {
  if (answer !== undefined) answers.set(question, answer)
  const response = await request('POST', `/agents/${owner.agentId}/chat`, token(owner, customer), { message: question })
  expect(response.status).toBe(200)
  if (answer !== undefined) expect(response.data.answer).toBe(answer)
  return response.data as { messageId: string; answer: string; conversationId: string; citations: Array<{ documentId: string }> }
}
async function feedback(owner: Owner, customer: string, messageId: string, rating: 'up' | 'down' = 'up') {
  const response = await request('POST', `/messages/${messageId}/feedback`, token(owner, customer), { rating })
  expect(response).toMatchObject({ status: 200, data: { ok: true } })
}
const candidates = (owner: Owner) => db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, owner.agentId))
const candidate = async (id: string) => (await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, id)))[0]!
async function knowledge(owner: Owner, customer = 'new-customer') {
  return searchChunks(owner.agentId, await embedOne('standard return policy'), 20, { endUserId: customer, visibility: 'private' })
}

beforeAll(async () => {
  // Actual OpenAI SDK and embedding HTTP client talk only to this local fixture.
  // No chat, feedback, capture, approval or publication function is mocked.
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += String(chunk)
    const body = JSON.parse(raw)
    if (req.headers.authorization !== 'Bearer learning-fixture-key') { res.writeHead(401).end('Fixture key required'); return }
    if (req.url === '/v1/embeddings') {
      embeddingInputs.push(body.input)
      if (failNextEmbedding) {
        failNextEmbedding = false
        res.writeHead(503).end(`Temporary provider failure with input ${body.input.join(' ')}`); return
      }
      // Identical question vectors deliberately test conservative deduplication
      // of different customers' personal answers under worst-case similarity.
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data:
        body.input.map((_: string, index: number) => ({ index, embedding: [1, 0, 0, 0, 0, 0, 0, 0] })) }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      providerInputs.push(body.messages)
      const question = body.messages.findLast((message: { role: string }) => message.role === 'user')?.content
      const system = body.messages.find((message: { role: string }) => message.role === 'system')?.content ?? ''
      const answer = answers.get(question) ?? (system.includes(reviewed.answer) ? reviewed.answer : 'No approved return policy is available.')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: `fixture-${randomUUID()}`, object: 'chat.completion',
        created: 1, model: 'learning-fixture', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: answer } }],
        usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } }))
      return
    }
    res.writeHead(404).end('Unknown fixture endpoint')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Learning fixture did not bind')
  fixtureBase = `http://127.0.0.1:${address.port}/v1`
})
beforeEach(() => {
  env.EMBEDDINGS_PROVIDER = 'openai'; env.EMBEDDINGS_BASE_URL = fixtureBase; env.EMBEDDINGS_API_KEY = 'learning-fixture-key'
  env.LLM_DEFAULT_PROVIDER = 'openai'; env.LLM_DEFAULT_MODEL = 'learning-fixture'
  env.OPENAI_BASE_URL = fixtureBase; env.OPENAI_API_KEY = 'learning-fixture-key'
  env.AGENT_ROUTING_ENABLED = false; env.AGENT_TOOLS_ENABLED = false
  failNextEmbedding = false; answers.clear(); embeddingInputs.length = 0; providerInputs.length = 0
  clearLlmClientCache()
})
afterEach(async () => {
  clearLlmClientCache()
  env.EMBEDDINGS_PROVIDER = original.embeddingsProvider; env.EMBEDDINGS_BASE_URL = original.embeddingsBase; env.EMBEDDINGS_API_KEY = original.embeddingsKey
  env.LLM_DEFAULT_PROVIDER = original.provider; env.LLM_DEFAULT_MODEL = original.model
  env.OPENAI_BASE_URL = original.openaiBase; env.OPENAI_API_KEY = original.openaiKey
  env.AGENT_ROUTING_ENABLED = original.routing; env.AGENT_TOOLS_ENABLED = original.tools
  if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds.splice(0)))
})
afterAll(async () => {
  try {
    try {
      if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    } finally { await sql.end({ timeout: 5 }) }
  } finally { await scenarioDatabase.dispose() }
})

describe('reviewed learning real-world journeys', () => {
  it('keeps upvoted personal chat answers private even with repeated votes, matching question vectors and a legacy auto-share threshold', async () => {
    const owner = await organization('scenario-private-learning')
    await db.update(organizations).set({ learnedAutoPromoteThreshold: 1 }).where(eq(organizations.id, owner.orgId))
    const aliceAnswer = 'Alice may return order PRIVATE-ALICE-10 within 30 days; her email is alice@example.com.'
    const bobAnswer = 'Bob may return order PRIVATE-BOB-20 within 14 days; his email is bob@example.com.'
    const alice = await chat(owner, 'alice', 'When can I return my Alice order?', aliceAnswer)
    const bob = await chat(owner, 'bob', 'When can I return my Bob order?', bobAnswer)
    await feedback(owner, 'alice', alice.messageId)
    await feedback(owner, 'alice', alice.messageId)
    await feedback(owner, 'bob', bob.messageId)
    expect((await request('POST', `/messages/${alice.messageId}/feedback`, token(owner, 'bob'), { rating: 'up' })).status).toBe(404)
    const saved = await candidates(owner)
    expect(saved).toHaveLength(2)
    expect(saved.map(row => row.answer).sort()).toEqual([aliceAnswer, bobAnswer].sort())
    expect(saved.every(row => row.status === 'pending' && row.distinctUserCount === 1 && row.promotedDocumentId === null)).toBe(true)
    expect((await request('PUT', '/organizations/learning', owner.key, { autoPromoteThreshold: 1 })).status).toBe(400)
    expect(await processPendingLearnedPromotions()).toBe(0)
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))).toEqual([])
    expect(await knowledge(owner)).toEqual([])
    expect((await request('GET', `/agents/${owner.agentId}/learned-answers`, token(owner, 'alice'))).status).toBe(403)
    const outsider = await chat(owner, 'charlie', 'What is the published return policy?')
    expect(outsider).toMatchObject({ answer: 'No approved return policy is available.', citations: [] })
    expect(JSON.stringify(providerInputs.at(-1))).not.toMatch(/PRIVATE-ALICE|PRIVATE-BOB|alice@example.com|bob@example.com/)
  })

  it('requires operator consent to exact sanitized text before a new customer can cite the reviewed policy', async () => {
    const owner = await organization('scenario-exact-learning-review'), stranger = await organization('scenario-learning-outsider')
    const rawAnswer = 'Alice order SECRET-123 has a 30-day window; contact alice.private@example.com.'
    const source = await chat(owner, 'alice', 'What applies to my return on SECRET-123?', rawAnswer)
    await feedback(owner, 'alice', source.messageId)
    const [pending] = await candidates(owner)
    const path = reviewPath(owner, pending!.id)
    expect((await request('POST', path, token(owner, 'alice'), reviewed)).status).toBe(403)
    expect((await request('POST', path, stranger.key, reviewed)).status).toBe(404)
    for (const invalid of [{}, { question: reviewed.question, answer: reviewed.answer }, { ...reviewed, confirmShared: false }, { ...reviewed, answer: ' ' }]) {
      expect((await request('POST', path, owner.key, invalid)).status).toBe(400)
    }
    expect(await knowledge(owner)).toEqual([])
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))).toEqual([])
    const approved = await request('POST', path, owner.key, { ...reviewed, question: ` ${reviewed.question} `, answer: ` ${reviewed.answer} ` })
    expect(approved).toMatchObject({ status: 202, data: { status: 'publishing' } })
    const saved = await candidate(pending!.id)
    expect(saved).toMatchObject({ status: 'publishing', answer: rawAnswer, publishedQuestion: reviewed.question, publishedAnswer: reviewed.answer })
    expect(await knowledge(owner)).toEqual([])
    expect(await processPendingLearnedPromotions()).toBe(1)
    const published = await candidate(saved.id)
    expect(published.status).toBe('approved')
    const expected = `Q: ${reviewed.question}\nA: ${reviewed.answer}`
    const stored = await db.select().from(chunks).where(eq(chunks.documentId, published.promotedDocumentId!))
    expect(stored.map(chunk => chunk.content)).toEqual([expected])
    expect(JSON.stringify(stored)).not.toMatch(/SECRET-123|alice.private@example.com/)
    await expect(performIngest(published.promotedDocumentId!, owner.kbId, `Q: ${pending!.question}\nA: ${rawAnswer}`)).rejects.toThrow('exact reviewed')
    const customer = await chat(owner, 'new-customer', 'What is the published return policy?')
    expect(customer.answer).toBe(reviewed.answer)
    expect(customer.citations.map(citation => citation.documentId)).toEqual([published.promotedDocumentId])
    expect((await knowledge(owner, 'bob')).map(chunk => chunk.content)).toEqual([expected])
    expect((await request('POST', path, owner.key, reviewed)).status).toBe(404)
  })

  it('retains a reviewed publication through a real provider outage and recovers an expired worker claim into exactly one shared document', async () => {
    const owner = await organization('scenario-learning-retry'), stranger = await organization('scenario-learning-retry-outsider')
    const source = await chat(owner, 'alice', 'Can I return order PRIVATE-RETRY?', 'Your PRIVATE-RETRY order has a 30-day return window.')
    await feedback(owner, 'alice', source.messageId)
    const [pending] = await candidates(owner)
    expect((await request('POST', reviewPath(owner, pending!.id), owner.key, reviewed)).status).toBe(202)
    const durable = await candidate(pending!.id)
    failNextEmbedding = true
    expect(await processPendingLearnedPromotions()).toBe(0)
    const failed = await candidate(pending!.id)
    expect(failed).toMatchObject({ status: 'publishing', promotedDocumentId: durable.promotedDocumentId, publicationAttempts: 1,
      publishedQuestion: reviewed.question, publishedAnswer: reviewed.answer })
    expect(failed.publicationError).toContain('saved')
    expect(failed.publicationError).not.toContain(reviewed.answer)
    expect(await knowledge(owner)).toEqual([])
    expect(await processPendingLearnedPromotions()).toBe(0)
    const retryPath = reviewPath(owner, pending!.id, 'retry')
    expect((await request('POST', retryPath, token(owner, 'alice'))).status).toBe(403)
    expect((await request('POST', retryPath, stranger.key)).status).toBe(404)
    expect((await request('POST', retryPath, owner.key)).status).toBe(202)
    // Only persisted intent remains after a dead worker's lease has expired.
    await db.update(learnedAnswers).set({ publicationClaimId: randomUUID(), publicationLeaseUntil: new Date(Date.now() - 1000) })
      .where(eq(learnedAnswers.id, pending!.id))
    const results = await Promise.all([processPendingLearnedPromotions(), processPendingLearnedPromotions()])
    expect(results.reduce((total, count) => total + count, 0)).toBe(1)
    expect(await candidate(pending!.id)).toMatchObject({ status: 'approved', promotedDocumentId: durable.promotedDocumentId,
      publicationAttempts: 2, publicationError: null, publicationClaimId: null, publicationLeaseUntil: null })
    const published = await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ id: durable.promotedDocumentId, status: 'ready', source: 'learned' })
    expect(await db.select().from(chunks).where(eq(chunks.documentId, durable.promotedDocumentId!))).toHaveLength(1)
    expect(embeddingInputs.flat().filter(text => text === `Q: ${reviewed.question}\nA: ${reviewed.answer}`)).toHaveLength(2)
    expect(await processPendingLearnedPromotions()).toBe(0)
    const customer = await chat(owner, 'bob', 'What is the published return policy?')
    expect(customer).toMatchObject({ answer: reviewed.answer, citations: [expect.objectContaining({ documentId: durable.promotedDocumentId })] })
  })

  it('retracts individual evidence, merges duplicate customer endorsements, and keeps rejected or new consensus behind operator review', async () => {
    const owner = await organization('scenario-learning-evidence')
    await db.update(organizations).set({ learnedAutoPromoteThreshold: 1 }).where(eq(organizations.id, owner.orgId))
    expect((await request('POST', '/users/connect', owner.key, { userId: 'telegram:99', provider: 'telegram', externalUserId: '99' })).status).toBe(200)
    const question = 'What did support say about standard returns?', answer = 'Support said eligible returns are accepted within thirty days.'
    const first = await chat(owner, 'telegram:99', question, answer)
    const repeated = await chat(owner, 'telegram:99', question, answer)
    const canonical = await chat(owner, 'crm-99', question, answer)
    await feedback(owner, 'telegram:99', first.messageId)
    await feedback(owner, 'telegram:99', repeated.messageId)
    await feedback(owner, 'crm-99', canonical.messageId)
    const [row] = await candidates(owner)
    expect(row).toMatchObject({ status: 'pending', distinctUserCount: 2, promotedDocumentId: null })
    await feedback(owner, 'telegram:99', first.messageId, 'down')
    expect((await candidate(row!.id)).distinctUserCount).toBe(2)
    const linked = await request('POST', '/users/connect', owner.key, { userId: 'crm-99', provider: 'telegram', externalUserId: '99', mergeExisting: true })
    expect(linked).toMatchObject({ status: 200, data: { mergedFrom: 'telegram:99', userId: 'crm-99' } })
    expect((await candidate(row!.id)).distinctUserCount).toBe(1)
    const votes = await db.select().from(learnedAnswerVotes).where(eq(learnedAnswerVotes.learnedAnswerId, row!.id))
    expect(votes).toHaveLength(1)
    expect(votes[0]!.endUserId).toBe('crm-99')
    expect(votes[0]!.sourceMessageIds.sort()).toEqual([repeated.messageId, canonical.messageId].sort())
    expect((await request('POST', `/messages/${repeated.messageId}/feedback`, token(owner, 'telegram:99'), { rating: 'down' })).status).toBe(404)
    await feedback(owner, 'crm-99', repeated.messageId, 'down')
    expect((await candidate(row!.id)).distinctUserCount).toBe(1)
    await feedback(owner, 'crm-99', canonical.messageId, 'down')
    expect(await db.select().from(learnedAnswerVotes).where(eq(learnedAnswerVotes.learnedAnswerId, row!.id))).toEqual([])
    // A delayed old upvote capture cannot resurrect a subsequently downvoted turn.
    await captureUpvote({ orgId: owner.orgId, agentId: owner.agentId, endUserId: 'crm-99', question, answer, messageId: repeated.messageId })
    expect(await candidate(row!.id)).toMatchObject({ distinctUserCount: 0, status: 'pending', promotedDocumentId: null })
    expect((await request('POST', reviewPath(owner, row!.id, 'reject'), owner.key)).status).toBe(200)
    expect((await request('POST', reviewPath(owner, row!.id), owner.key, reviewed)).status).toBe(404)
    const later = await chat(owner, 'new-customer', question, answer)
    await feedback(owner, 'new-customer', later.messageId)
    const after = await candidates(owner)
    expect(after).toHaveLength(2)
    expect(after.find(value => value.id === row!.id)?.status).toBe('rejected')
    expect(after.find(value => value.id !== row!.id)).toMatchObject({ status: 'pending', distinctUserCount: 1, promotedDocumentId: null })
    expect(await processPendingLearnedPromotions()).toBe(0)
    expect(await knowledge(owner)).toEqual([])
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, owner.kbId))).toEqual([])
  })
})
