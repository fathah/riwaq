import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createScenarioDatabase } from './helpers/scenario-db'
import type { LearnPayload } from '../src/services/learn'

const complete = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/llm', async original => ({ ...await original<typeof import('../src/lib/llm')>(), complete }))
vi.mock('../src/lib/embeddings', () => ({
  embed: async (facts: string[]) => facts.map(fact => fact.includes('tea')
    ? [0, 1, 0, 0, 0, 0, 0, 0] : [1, 0, 0, 0, 0, 0, 0, 0]),
}))

const fixture = await createScenarioDatabase()
const { db, sql } = await import('../src/db/client')
const { organizations, agents, conversations, memories, messages, organizationUsage } = await import('../src/db/schema')
const { processPendingLearningJob } = await import('../src/services/learning-jobs')
const { processLearn } = await import('../src/services/learn')
const { forgetUserMemories } = await import('../src/services/memory')

let orgId: string, agentId: string, conversationId: string
beforeEach(async () => {
  complete.mockReset()
  orgId = randomUUID(); agentId = randomUUID(); conversationId = randomUUID()
  await db.insert(organizations).values({ id: orgId, name: 'Learning test', apiKeyHash: randomUUID() })
  await db.insert(agents).values({ id: agentId, orgId, name: 'Memory' })
  await db.insert(conversations).values({ id: conversationId, agentId, endUserId: 'alice' })
})
afterEach(async () => { await db.delete(organizations).where(eq(organizations.id, orgId)) })
afterAll(async () => { try { await sql.end({ timeout: 5 }) } finally { await fixture.dispose() } })

async function turn(text: string, sourceTime: string, responseTime: string, id = randomUUID()) {
  await sql`INSERT INTO messages (id,conversation_id,role,content,created_at)
    VALUES (${id},${conversationId},'user',${text},${sourceTime}::timestamptz)`
  const [reply] = await db.insert(messages).values({ conversationId, role: 'assistant', content: 'Okay',
    replyToMessageId: id, createdAt: new Date(responseTime) }).returning()
  const payload: LearnPayload = {
    agentId, orgId, endUserId: 'alice', userMessageId: id, userMessage: text, assistantMessage: 'Okay',
    topSimilarity: 0, provider: null, model: null, memoryRevision: 0, skipReminderExtraction: true,
  }
  await sql`INSERT INTO learning_jobs (message_id, payload) VALUES (${reply!.id}, ${JSON.stringify(payload)}::jsonb)`
  return { payload, jobId: reply!.id }
}
const answer = (text: string, finishReason = 'stop') => ({ text, inputTokens: 10, outputTokens: 5, finishReason })
const facts = () => db.select({ fact: memories.fact, source: memories.sourceMessageId })
  .from(memories).where(eq(memories.agentId, agentId)).orderBy(memories.fact)
const older = '2025-01-01T10:00:00.000001Z', newer = '2025-01-01T10:00:00.000002Z'
const earlyAnswer = '2025-01-01T10:01:00Z', lateAnswer = '2025-01-01T10:02:00Z'

it('processes pending jobs in user order when the assistant finished in reverse order', async () => {
  await turn('I live in Paris', older, lateAnswer, 'ffffffff-ffff-4fff-8fff-ffffffffffff')
  const later = await turn('I now live in London', newer, earlyAnswer, '00000000-0000-4000-8000-000000000000')
  complete.mockResolvedValueOnce(answer('["Lives in Paris"]')).mockResolvedValueOnce(answer('["Lives in London"]'))
  await processPendingLearningJob()
  expect(complete.mock.calls[0]![0].messages[0].content).toContain('I live in Paris')
  await processPendingLearningJob()
  expect(await facts()).toEqual([{ fact: 'Lives in London', source: later.payload.userMessageId }])
})

it('keeps newer facts through a delayed retry while accepting unrelated older facts exactly once', async () => {
  const first = await turn('I live in Paris and prefer tea', older, lateAnswer, 'ffffffff-ffff-4fff-8fff-ffffffffffff')
  await sql`UPDATE learning_jobs SET attempts = 5 WHERE message_id = ${first.jobId}`
  const later = await turn('I now live in London', newer, earlyAnswer, '00000000-0000-4000-8000-000000000000')
  complete.mockResolvedValueOnce(answer('["Lives in London"]')).mockResolvedValueOnce(answer('["Lives in Paris", "Prefers tea"]'))
  await processPendingLearningJob()
  await sql`UPDATE learning_jobs SET attempts = 0 WHERE message_id = ${first.jobId}`
  await processPendingLearningJob()
  await processLearn(first.payload)
  expect(complete).toHaveBeenCalledTimes(2)
  expect(await facts()).toEqual([
    { fact: 'Lives in London', source: later.payload.userMessageId },
    { fact: 'Prefers tea', source: first.payload.userMessageId },
  ])
})

it.each([['["unfinished', 'stop'], ['["Partial", 7]', 'stop'], ['{"facts":[]}', 'stop'], ['[]', 'length']])(
  'retries invalid extraction %s (%s), meters both calls and accepts a valid recovery', async (text, reason) => {
    const first = await turn('I prefer tea', older, earlyAnswer)
    complete.mockResolvedValueOnce(answer(text, reason)).mockResolvedValueOnce(answer('["Prefers tea"]'))
    await processPendingLearningJob()
    const [failed] = await sql`SELECT * FROM learning_jobs WHERE message_id = ${first.jobId}`
    expect(failed).toMatchObject({ completed_at: null, attempts: 1, last_error: expect.any(String) })
    expect(await facts()).toEqual([])
    await sql`UPDATE learning_jobs SET next_attempt_at = now() WHERE message_id = ${first.jobId}`
    await processPendingLearningJob()
    const [done] = await sql`SELECT * FROM learning_jobs WHERE message_id = ${first.jobId}`
    expect(done).toMatchObject({ completed_at: expect.anything(), attempts: 2, last_error: null })
    expect(await facts()).toEqual([{ fact: 'Prefers tea', source: first.payload.userMessageId }])
    const [usage] = await db.select().from(organizationUsage).where(eq(organizationUsage.orgId, orgId))
    expect(usage).toMatchObject({ inputTokens: 20, outputTokens: 10 })
  })

it('commits a valid empty array and respects an explicit forget before the next queued job', async () => {
  const first = await turn('Hello', older, earlyAnswer)
  await turn('I live in Paris', newer, lateAnswer)
  complete.mockResolvedValueOnce(answer('[]'))
  await processPendingLearningJob()
  await processLearn(first.payload)
  await forgetUserMemories(agentId, 'alice')
  await processPendingLearningJob()
  expect(complete).toHaveBeenCalledTimes(1)
  expect(await facts()).toEqual([])
  expect(await sql`SELECT * FROM learning_jobs WHERE completed_at IS NULL`).toHaveLength(0)
})
