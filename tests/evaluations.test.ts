import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { app } from '../src/index'
import { db, sql } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import { chunks, conversations, documents, knowledgeBases, organizationUsage } from '../src/db/schema'
import { env } from '../src/env'
import { signEndUserToken } from '../src/lib/end-user-token'

const model = vi.hoisted(() => ({ complete: vi.fn(), embed: vi.fn() }))
vi.mock('../src/lib/llm', async (original) => ({
  ...(await original<typeof import('../src/lib/llm')>()),
  complete: model.complete,
}))
vi.mock('../src/lib/embeddings', async (original) => ({
  ...(await original<typeof import('../src/lib/embeddings')>()),
  embedOne: model.embed,
}))

const vector = [1, 0, 0, 0, 0, 0, 0, 0]
const evidence = 'Returns are accepted within thirty days.'
const example = {
  question: 'How long do I have to return a purchase?',
  expectedAnswer: 'The return period is 30 days.',
}
const approval = { name: 'Business policies', cases: [example], confirmApproved: true }
const confirm = { confirmUsage: true }
const limits = { tokens: env.ORG_MAX_TOTAL_TOKENS, cost: env.COST_PER_MILLION_INPUT_TOKENS_MICROS }
const completion = (text: string) => ({ text, inputTokens: 8, outputTokens: 2, finishReason: 'stop' })
const grade = (matchesExpected: boolean, quote = evidence) =>
  completion(JSON.stringify({ matchesExpected, grounded: true, evidence: quote }))

async function api(method: string, path: string, key: string, body?: unknown) {
  const response = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, data: (await response.json()) as any }
}

async function setup(cases = [example]) {
  const { data: org } = await api('POST', '/organizations', 'test-admin-token', { name: 'Evaluation tests' })
  const key = org.apiKey
  const {
    data: { agent, privateKbId },
  } = await api('POST', '/agents', key, { name: 'Support', systemPrompt: 'Explain the policy briefly.' })
  const path = `/agents/${agent.id}/evaluations/sets`
  const created = await api('POST', path, key, { ...approval, cases })
  expect(created.status).toBe(201)
  const runs = `${path}/${created.data.id}/runs`
  return { agent, org, key, privateKbId, path, runs, set: created.data }
}

async function seed(kbId: string, content: string) {
  const [doc] = await db
    .insert(documents)
    .values({ knowledgeBaseId: kbId, name: 'Policy', status: 'ready' })
    .returning()
  await db.insert(chunks).values({ knowledgeBaseId: kbId, documentId: doc!.id, content, embedding: vector })
  return doc!.id
}

beforeAll(async () => {
  await migrate()
  model.embed.mockResolvedValue(vector)
})
afterEach(() => {
  vi.clearAllMocks()
  model.complete.mockReset()
  env.ORG_MAX_TOTAL_TOKENS = limits.tokens
  env.COST_PER_MILLION_INPUT_TOKENS_MICROS = limits.cost
})
afterAll(async () => {
  await sql.end({ timeout: 5 })
})

describe('operator knowledge evaluation', () => {
  it('keeps reference sets scoped, bounded and inert until an operator authorizes usage', async () => {
    const a = await setup()
    const b = await setup()
    const customer = signEndUserToken({
      sub: 'alice',
      orgId: a.org.id,
      exp: Math.floor(Date.now() / 1000) + 60,
    })
    expect((await api('GET', a.path, a.key)).data).toEqual([a.set])
    for (const body of [
      { ...approval, confirmApproved: false },
      { ...approval, cases: [] },
      { ...approval, cases: Array(11).fill(example) },
      { ...approval, cases: [{ ...example, expectedAnswer: ' ' }] },
    ]) {
      expect((await api('POST', a.path, a.key, body)).status).toBe(400)
    }
    for (const route of [a.path, a.runs]) {
      expect((await api('GET', route, customer)).status).toBe(403)
      expect((await api('POST', route, customer, confirm)).status).toBe(403)
      expect((await api('GET', route, b.key)).status).toBe(404)
    }
    const other = await api('POST', '/agents', a.key, { name: 'Other' })
    const wrongAgent = a.runs.replace(a.agent.id, other.data.agent.id)
    expect((await api('POST', wrongAgent, a.key, confirm)).status).toBe(404)
    expect((await api('POST', a.runs, a.key, {})).status).toBe(400)
    expect((await api('GET', a.runs, a.key)).data).toEqual([])
    expect(model.complete).not.toHaveBeenCalled()
    expect(model.embed).not.toHaveBeenCalled()
  })

  it('compares the same approved questions over time without exposing references, customer data or actions', async () => {
    const a = await setup()
    const customerKb = await api('POST', `/agents/${a.agent.id}/customer-knowledge-bases`, a.key, {
      name: 'Private',
      endUserId: 'alice',
    })
    await seed(customerKb.data.id, 'Private customer invoice')
    const first = await api('POST', a.runs, a.key, confirm)
    expect(first).toMatchObject({
      status: 201,
      data: {
        status: 'completed',
        score: 0,
        total: 1,
        passed: 0,
        results: [{ grounded: false, error: false, documentIds: [] }],
      },
    })
    expect(model.complete).not.toHaveBeenCalled()
    const shared = await api('POST', '/knowledge-bases', a.key, { name: 'Policies' })
    const docId = await seed(shared.data.id, evidence)
    model.complete.mockResolvedValueOnce(completion('Within 30 days.')).mockResolvedValueOnce(grade(true))
    env.COST_PER_MILLION_INPUT_TOKENS_MICROS = 1_000_000
    const second = await api('POST', a.runs, a.key, confirm)
    expect(second).toMatchObject({
      status: 201,
      data: {
        setId: a.set.id,
        status: 'completed',
        score: 1,
        passed: 1,
        usage: { inputTokens: 16, outputTokens: 4 },
        results: [{ ...example, grounded: true, passed: true, error: false, documentIds: [docId] }],
      },
    })
    const [answering, grading] = model.complete.mock.calls.map(([call]) => call)
    expect(answering.system).toContain(a.agent.systemPrompt)
    expect(answering.system).toContain(evidence)
    expect(answering.tools).toBeUndefined()
    expect(JSON.stringify(answering)).not.toContain(example.expectedAnswer)
    expect(grading.messages[0].content).toContain(example.expectedAnswer)
    expect(JSON.stringify(model.complete.mock.calls)).not.toContain('Private customer invoice')
    expect(await db.select().from(conversations).where(eq(conversations.agentId, a.agent.id))).toEqual([])
    const [usage] = await db.select().from(organizationUsage).where(eq(organizationUsage.orgId, a.org.id))
    expect(usage).toMatchObject({ inputTokens: 16, outputTokens: 4, estimatedCostMicros: 16, chatRequests: 0 })
    expect((await api('GET', a.runs, a.key)).data).toEqual([second.data, first.data])
    expect((await api('GET', `${a.runs}?limit=1&offset=1`, a.key)).data).toEqual([first.data])
  })

  it('requires both agreement and a real supporting passage and excludes incomplete runs from scoring', async () => {
    const a = await setup([example, { ...example, question: 'What is the return deadline?' }])
    await seed(a.privateKbId, evidence)
    model.complete
      .mockResolvedValueOnce(completion('Two days'))
      .mockResolvedValueOnce(grade(false))
      .mockResolvedValueOnce(completion('Thirty days'))
      .mockResolvedValueOnce(grade(true, 'Fabricated supporting quote'))
    expect((await api('POST', a.runs, a.key, confirm)).data).toMatchObject({
      status: 'completed',
      total: 2,
      passed: 0,
      score: 0,
      results: [{ passed: false }, { passed: false, grounded: false }],
    })
    model.complete
      .mockResolvedValueOnce(completion('Thirty days'))
      .mockResolvedValueOnce(grade(true))
      .mockResolvedValueOnce(completion('Thirty days'))
      .mockResolvedValueOnce(completion('invalid grade'))
    const partial = await api('POST', a.runs, a.key, confirm)
    expect(partial.data).toMatchObject({
      status: 'partial',
      score: null,
      passed: 1,
      total: 2,
      results: [{ error: false }, { error: true }],
      usage: { inputTokens: 32, outputTokens: 8 },
    })
    model.complete.mockRejectedValue(new Error('Private provider diagnostic'))
    const failed = await api('POST', a.runs, a.key, confirm)
    expect(failed.data).toMatchObject({ status: 'failed', score: null })
    expect(JSON.stringify(failed.data)).not.toContain('Private provider diagnostic')
  })

  it('checks the budget between answering and grading and before a new run', async () => {
    const a = await setup()
    await seed(a.privateKbId, evidence)
    env.ORG_MAX_TOTAL_TOKENS = 10
    model.complete.mockResolvedValueOnce(completion('Thirty days'))
    const failed = await api('POST', a.runs, a.key, confirm)
    expect(failed.data).toMatchObject({
      status: 'failed',
      score: null,
      usage: { inputTokens: 8, outputTokens: 2 },
      results: [{ error: true, reason: 'Organization quota reached.' }],
    })
    expect((await api('POST', a.runs, a.key, confirm)).status).toBe(429)
    expect(model.complete).toHaveBeenCalledOnce()
    expect(model.embed).toHaveBeenCalledOnce()
  })
})
