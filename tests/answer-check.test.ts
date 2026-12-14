import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { db, sql } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import {
  agents,
  chunks,
  conversations,
  documents,
  endUsers,
  knowledgeBases,
  learnedAnswers,
  organizations,
  organizationUsage,
} from '../src/db/schema'
import { env } from '../src/env'
import { checkAnswer } from '../src/services/answer-check'
import { QuotaExceededError } from '../src/services/usage'

const model = vi.hoisted(() => ({ complete: vi.fn(), embed: vi.fn() }))
vi.mock('../src/lib/llm', async (original) => ({
  ...(await original<typeof import('../src/lib/llm')>()),
  complete: model.complete,
}))
vi.mock('../src/lib/embeddings', () => ({ embedOne: model.embed }))

const vector = [1, 0, 0, 0, 0, 0, 0, 0]
const passage = 'Eligible purchases can be returned within 30 days.'
const originalQuota = env.ORG_MAX_TOTAL_TOKENS
const respond = (text: string) => ({ text, inputTokens: 10, outputTokens: 5, finishReason: 'stop' })
const select = (chunkId: string, overrides = {}) =>
  respond(JSON.stringify({ chunkId, passage, correctsAnswer: true, answersQuestion: true, ...overrides }))

async function fixture() {
  const [org] = await db.insert(organizations).values({ name: 'Returns', apiKeyHash: randomUUID() }).returning()
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name: 'Assistant' }).returning()
  await db.insert(endUsers).values(['alice', 'bob'].map((id) => ({ orgId: org!.id, id })))
  const [alice, bob] = await db
    .insert(knowledgeBases)
    .values(
      ['alice', 'bob'].map((endUserId) => ({
        name: 'Terms',
        agentId: agent!.id,
        orgId: org!.id,
        endUserId,
      })),
    )
    .returning()
  return {
    alice: alice!.id,
    bob: bob!.id,
    input: {
      agent: agent!,
      endUserId: 'alice',
      question: 'How long can I return items?',
      answer: 'You have seven days.',
    },
  }
}

async function seed(knowledgeBaseId: string, content = passage, status = 'ready') {
  const [doc] = await db
    .insert(documents)
    .values({ name: 'Return policy', knowledgeBaseId, status })
    .returning()
  const [chunk] = await db
    .insert(chunks)
    .values({ knowledgeBaseId, content, documentId: doc!.id, embedding: vector })
    .returning()
  return chunk!
}

beforeAll(async () => {
  await migrate()
  model.embed.mockResolvedValue(vector)
})
afterEach(() => {
  vi.clearAllMocks()
  model.complete.mockReset()
  env.ORG_MAX_TOTAL_TOKENS = originalQuota
})
afterAll(async () => {
  await sql.end({ timeout: 5 })
})

describe('checking a disputed answer', () => {
  it('allows only a current verbatim quote from scoped knowledge with no tools, chat or publication writes', async () => {
    const { alice, bob, input } = await fixture()
    await seed(bob, 'Another customer’s returns agreement')
    await seed(alice, 'Withdrawn policy', 'error')
    expect(await checkAnswer(input)).toBeNull()
    expect(model.complete).not.toHaveBeenCalled()
    const hit = await seed(alice, `Return conditions. ${passage} Receipt required.`)
    model.complete.mockResolvedValueOnce(select(hit.id))
    expect(await checkAnswer(input)).toEqual({
      text: passage,
      chunkId: hit.id,
      documentId: hit.documentId,
      documentName: 'Return policy',
    })
    const request = model.complete.mock.calls[0]![0]
    expect(request.tools).toBeUndefined()
    expect(JSON.parse(request.messages[0].content).sources).toEqual([{ chunkId: hit.id, content: hit.content }])
    const [usage] = await db
      .select()
      .from(organizationUsage)
      .where(eq(organizationUsage.orgId, input.agent.orgId))
    expect(usage).toMatchObject({ chatRequests: 0, inputTokens: 10, outputTokens: 5 })
    expect(await db.select().from(conversations).where(eq(conversations.agentId, input.agent.id))).toEqual([])
    expect(await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, input.agent.id))).toEqual([])
  })

  it('rejects invented, ambiguous, malformed, truncated and unchanged corrections while metering returned calls', async () => {
    const { alice, input } = await fixture()
    const hit = await seed(alice)
    const responses = [
      respond('null'),
      respond('invalid JSON'),
      select(randomUUID()),
      select(hit.id, { passage: 'Anything can be returned.' }),
      select(hit.id, { passage: 'x'.repeat(801) }),
      select(hit.id, { passage: 'Eligible purchases can be returned' }),
      select(hit.id, { correctsAnswer: false }),
      select(hit.id, { answersQuestion: false }),
      { ...select(hit.id), finishReason: 'length' },
      { ...select(hit.id), toolCalls: [{ name: 'remember_fact' }] },
    ]
    for (const response of responses) {
      model.complete.mockResolvedValueOnce(response)
      expect(await checkAnswer(input)).toBeNull()
    }
    model.complete.mockResolvedValue(select(hit.id))
    expect(await checkAnswer({ ...input, answer: passage.toUpperCase().slice(0, -1) })).toBeNull()
    await seed(alice)
    expect(await checkAnswer(input)).toBeNull()
    const [usage] = await db
      .select()
      .from(organizationUsage)
      .where(eq(organizationUsage.orgId, input.agent.orgId))
    expect(usage?.outputTokens).toBe((responses.length + 2) * 5)
  })

  it('rechecks source status and customer ownership after model selection', async () => {
    const { alice, input } = await fixture()
    const hit = await seed(alice)
    model.complete.mockImplementationOnce(async () => {
      await db.update(documents).set({ status: 'error' }).where(eq(documents.id, hit.documentId))
      return select(hit.id)
    })
    expect(await checkAnswer(input)).toBeNull()
    await db.update(documents).set({ status: 'ready' }).where(eq(documents.id, hit.documentId))
    model.complete.mockImplementationOnce(async () => {
      await db.update(knowledgeBases).set({ endUserId: 'bob' }).where(eq(knowledgeBases.id, alice))
      return select(hit.id)
    })
    expect(await checkAnswer(input)).toBeNull()
  })

  it('bounds request size and checks quota before contacting providers', async () => {
    const { input } = await fixture()
    expect(await checkAnswer({ ...input, answer: 'x'.repeat(6001) })).toBeNull()
    expect(await checkAnswer({ ...input, question: '' })).toBeNull()
    env.ORG_MAX_TOTAL_TOKENS = 1
    await db.insert(organizationUsage).values({ orgId: input.agent.orgId, inputTokens: 1 })
    await expect(checkAnswer(input)).rejects.toBeInstanceOf(QuotaExceededError)
    expect(model.embed).not.toHaveBeenCalled()
    expect(model.complete).not.toHaveBeenCalled()
  })
})
