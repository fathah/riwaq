import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'

const mode = vi.hoisted(() => ({ production: false }))
vi.mock('../src/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/env')>()
  return { ...actual, get isProd() { return mode.production } }
})
// Identical question vectors deliberately create the worst-case clustering input.
vi.mock('../src/lib/embeddings', () => ({
  EMBEDDING_DIM: 8,
  embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]),
  embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0],
}))
vi.mock('../src/services/ingest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/ingest')>()
  return { ...actual, performIngest: vi.fn(actual.performIngest) }
})

const { app } = await import('../src/index')
const { migrate } = await import('../src/db/migrate')
const { db, sql } = await import('../src/db/client')
const { learnedAnswers, learnedAnswerVotes, documents, chunks, organizations, conversations, messages, questionLogs, topics } = await import('../src/db/schema')
const { captureUpvote, processPendingLearnedPromotions } = await import('../src/services/learning')
const { performIngest, ingestText } = await import('../src/services/ingest')
const { signEndUserToken } = await import('../src/lib/end-user-token')
const { searchChunks } = await import('../src/services/retrieve')

async function api(method: string, path: string, key?: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...extraHeaders },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}
async function makeOrgAgent(name: string) {
  const org = (await api('POST', '/organizations', 'test-admin-token', { name: `${name}-org` })).json
  const agent = (await api('POST', '/agents', org.apiKey, { name })).json
  return { orgId: org.id as string, key: org.apiKey as string, agentId: agent.agent.id as string, privateKbId: agent.privateKbId as string }
}
async function candidate(a: Awaited<ReturnType<typeof makeOrgAgent>>, answer = '30 days.', question = 'refund policy?') {
  await captureUpvote({ orgId: a.orgId, agentId: a.agentId, endUserId: 'u1', question, answer })
  return (await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId)))[0]!
}
async function turn(agentId: string, endUserId: string, question = 'refund policy?', answer = '30 days.', completed = true) {
  const [conv] = await db.insert(conversations).values({ agentId, endUserId }).returning()
  const [user] = await db.insert(messages).values({ conversationId: conv!.id, role: 'user', content: question }).returning()
  const [assistant] = await db.insert(messages).values({ conversationId: conv!.id, role: 'assistant',
    content: answer, replyToMessageId: user!.id, completed }).returning()
  return { user: user!, assistant: assistant!, conversation: conv! }
}
const review = { question: 'How long is the return period?', answer: 'Eligible returns are accepted within 30 days.', confirmShared: true }
const endpoint = (agentId: string, id: string, action = 'approve') => `/agents/${agentId}/learned-answers/${id}/${action}`
const token = (orgId: string, sub: string) => signEndUserToken({ orgId, sub, exp: Math.floor(Date.now() / 1000) + 60 })

beforeAll(async () => { await migrate() })
afterEach(() => { mode.production = false; vi.clearAllMocks() })
afterAll(async () => { await sql.end({ timeout: 5 }) })

describe('private learning candidates', () => {
  it('keeps different personal answers separate and never auto-publishes at any threshold', async () => {
    const a = await makeOrgAgent('privacy')
    await db.update(organizations).set({ learnedAutoPromoteThreshold: 1 }).where(eq(organizations.id, a.orgId))
    for (const [endUserId, answer] of [['alice', 'alice@example.com'], ['bob', 'bob@example.com']]) {
      await captureUpvote({ orgId: a.orgId, agentId: a.agentId, endUserId: endUserId!, question: 'What is my email?', answer: answer! })
    }
    const candidates = await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId))
    expect(candidates).toHaveLength(2)
    expect(candidates.every((r) => r.status === 'pending' && r.distinctUserCount === 1 && !r.promotedDocumentId)).toBe(true)
    expect(await searchChunks(a.agentId, [1, 0, 0, 0, 0, 0, 0, 0])).toEqual([])
  })

  it('counts each user once and requires review even when many users agree', async () => {
    const a = await makeOrgAgent('consensus')
    await db.update(organizations).set({ learnedAutoPromoteThreshold: 2 }).where(eq(organizations.id, a.orgId))
    for (const endUserId of ['u1', 'u1', 'u2']) {
      await captureUpvote({ orgId: a.orgId, agentId: a.agentId, endUserId, question: 'hours?', answer: '9 to 5.' })
    }
    const rows = await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'pending', distinctUserCount: 2, promotedDocumentId: null })
  })

  it('rejects publication without explicit reviewed text and sharing consent', async () => {
    const a = await makeOrgAgent('explicit')
    const row = await candidate(a, 'Your account balance is $123.')
    for (const body of [undefined, {}, { ...review, confirmShared: false }, { ...review, answer: ' ' }]) {
      expect((await api('POST', endpoint(a.agentId, row.id), a.key, body)).status).toBe(400)
    }
    expect((await db.select().from(documents).where(eq(documents.knowledgeBaseId, a.privateKbId)))).toEqual([])
  })

  it('persists only the sanitized reviewed text for publication and marks approved after ingestion', async () => {
    const a = await makeOrgAgent('review')
    const row = await candidate(a, 'Alice has a 30-day return window for order SECRET-123.')
    expect(await api('POST', endpoint(a.agentId, row.id), a.key, review)).toMatchObject({ status: 202, json: { status: 'publishing' } })
    let [saved] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, row.id))
    expect(saved).toMatchObject({ status: 'publishing', publishedQuestion: review.question, publishedAnswer: review.answer })
    expect(await processPendingLearnedPromotions()).toBe(1)
    ;[saved] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, row.id))
    expect(saved!.status).toBe('approved')
    const indexed = await db.select().from(chunks).where(eq(chunks.documentId, saved!.promotedDocumentId!))
    expect(indexed.map((r) => r.content).join('\n')).toContain(review.answer)
    expect(JSON.stringify(indexed)).not.toContain('SECRET-123')
    expect((await api('POST', endpoint(a.agentId, row.id), a.key, review)).status).toBe(404)
  })

  it('rejects legacy raw-text queue replays before and after sanitized publication', async () => {
    const a = await makeOrgAgent('legacy-replay')
    const row = await candidate(a, 'Alice secret: SECRET-123')
    const [legacyDocument] = await db.insert(documents).values({ knowledgeBaseId: a.privateKbId,
      name: 'Legacy learned answer', source: 'learned', status: 'error' }).returning()
    await db.update(learnedAnswers).set({ promotedDocumentId: legacyDocument!.id }).where(eq(learnedAnswers.id, row.id))
    const rawText = `Q: ${row.question}\nA: ${row.answer}`
    await db.insert(chunks).values({ documentId: legacyDocument!.id, knowledgeBaseId: a.privateKbId, content: rawText,
      embedding: [1, 0, 0, 0, 0, 0, 0, 0] })
    const path = `/knowledge-bases/${a.privateKbId}/documents`
    const customer = token(a.orgId, 'customer')
    const expectHidden = async () => {
      expect((await api('GET', path, customer)).json).toEqual([])
      expect((await api('GET', `${path}/${legacyDocument!.id}`, customer)).status).toBe(404)
    }
    await expectHidden()
    expect((await api('GET', `${path}/${legacyDocument!.id}`, a.key)).json.chunks[0].content).toEqual(rawText)
    await expect(performIngest(legacyDocument!.id, a.privateKbId, rawText)).rejects.toThrow('exact reviewed')
    expect(await searchChunks(a.agentId, [1, 0, 0, 0, 0, 0, 0, 0])).toEqual([])
    await api('POST', endpoint(a.agentId, row.id), a.key, review)
    await expectHidden()
    expect(await processPendingLearnedPromotions()).toBe(1)
    const published = await api('GET', `${path}/${legacyDocument!.id}`, customer)
    expect(published.json.chunks[0].content).toContain(review.answer)
    expect(JSON.stringify(published.json)).not.toContain('SECRET-123')
    // An old queue's failure handler must not mark this newly reviewed ready
    // document as errored when its stale raw payload is rejected.
    await ingestText(legacyDocument!.id, a.privateKbId, rawText)
    const [document] = await db.select().from(documents).where(eq(documents.id, legacyDocument!.id))
    expect(document!.status).toBe('ready')
    const content = (await searchChunks(a.agentId, [1, 0, 0, 0, 0, 0, 0, 0])).map(chunk => chunk.content).join(' ')
    expect(content).toContain(review.answer)
    expect(content).not.toContain('SECRET-123')
  })

  it('reopens review on deletion and prevents a late worker from republishing or retrying', async () => {
    const a = await makeOrgAgent('delete-publication')
    const row = await candidate(a)
    const current = async () => (await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, row.id)))[0]!
    const remove = async (id: string) => {
      const result = await api('DELETE', `/knowledge-bases/${a.privateKbId}/documents/${id}`, a.key)
      expect(result.status).toBe(200)
    }
    const pending = { status: 'pending', promotedDocumentId: null, publicationClaimId: null, publicationRetryAt: null,
      publicationLeaseUntil: null, reviewedAt: null, publishedAnswer: null, publishedQuestion: null, distinctUserCount: 1 }
    await api('POST', endpoint(a.agentId, row.id), a.key, review)
    expect(await processPendingLearnedPromotions()).toBe(1)
    await remove((await current()).promotedDocumentId!)
    expect(await current()).toMatchObject(pending)
    expect(await searchChunks(a.agentId, [1, 0, 0, 0, 0, 0, 0, 0])).toEqual([])

    expect((await api('POST', endpoint(a.agentId, row.id), a.key, review)).status).toBe(202)
    vi.mocked(performIngest).mockImplementationOnce(async id => { await remove(id) })
    expect(await processPendingLearnedPromotions()).toBe(0)
    expect(await current()).toMatchObject(pending)
    expect((await api('POST', endpoint(a.agentId, row.id, 'retry'), a.key)).status).toBe(409)
    expect(await processPendingLearnedPromotions(new Date(Date.now() + 86_400_000))).toBe(0)
  })

  it('retains durable intent on provider failure, retries with one document, and recovers an expired claim', async () => {
    const a = await makeOrgAgent('recovery')
    const row = await candidate(a)
    await api('POST', endpoint(a.agentId, row.id), a.key, review)
    vi.mocked(performIngest).mockRejectedValueOnce(new Error('embedding unavailable'))
    expect(await processPendingLearnedPromotions()).toBe(0)
    let [saved] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, row.id))
    const documentId = saved!.promotedDocumentId!
    expect(saved).toMatchObject({ status: 'publishing', publicationAttempts: 1 })
    expect(saved!.publicationError).toContain('saved')
    expect((await api('POST', endpoint(a.agentId, row.id, 'retry'), a.key)).status).toBe(202)
    // Simulate death after committing a worker claim but before performing ingest.
    await db.update(learnedAnswers).set({ publicationLeaseUntil: new Date(Date.now() + 60_000), publicationClaimId: crypto.randomUUID() })
      .where(eq(learnedAnswers.id, row.id))
    expect(await processPendingLearnedPromotions()).toBe(0)
    expect(await processPendingLearnedPromotions(new Date(Date.now() + 61_000))).toBe(1)
    ;[saved] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, row.id))
    expect(saved).toMatchObject({ status: 'approved', promotedDocumentId: documentId, publicationAttempts: 2, publicationError: null })
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, a.privateKbId))).toHaveLength(1)
  })

  it('serializes concurrent approvals and publishers without duplicate documents or chunks', async () => {
    const a = await makeOrgAgent('concurrent')
    const row = await candidate(a)
    const approvals = await Promise.all([1, 2].map(() => api('POST', endpoint(a.agentId, row.id), a.key, review)))
    expect(approvals.map((r) => r.status).sort()).toEqual([202, 404])
    const results = await Promise.all([processPendingLearnedPromotions(), processPendingLearnedPromotions()])
    expect(results.reduce((sum, value) => sum + value, 0)).toBe(1)
    expect(await db.select().from(documents).where(eq(documents.knowledgeBaseId, a.privateKbId))).toHaveLength(1)
  })

  it('keeps review material organization-scoped and rejects end-user access to management', async () => {
    const a = await makeOrgAgent('review-owner')
    const b = await makeOrgAgent('review-other')
    const row = await candidate(a)
    expect((await api('GET', `/agents/${a.agentId}/learned-answers`, b.key)).status).toBe(404)
    expect((await api('POST', endpoint(a.agentId, row.id), b.key, review)).status).toBe(404)
    expect((await api('GET', `/agents/${a.agentId}/learned-answers`, a.key, undefined, { 'x-end-user-token': token(a.orgId, 'u1') })).status).toBe(403)
    expect((await api('POST', endpoint(a.agentId, row.id, 'reject'), a.key)).status).toBe(200)
    expect((await api('POST', endpoint(a.agentId, row.id), a.key, review)).status).toBe(404)
  })
})

describe('owned and retractable feedback', () => {
  it('requires signed identity in production and prevents voting on another user’s answer', async () => {
    const a = await makeOrgAgent('feedback-identity')
    const t = await turn(a.agentId, 'alice')
    mode.production = true
    const path = `/messages/${t.assistant.id}/feedback`
    expect((await api('POST', path, a.key, { rating: 'up' })).status).toBe(401)
    expect((await api('POST', path, a.key, { rating: 'up' }, { 'x-end-user-token': token(a.orgId, 'bob') })).status).toBe(404)
    expect((await api('POST', path, a.key, { rating: 'up' }, { 'x-end-user-token': 'forged' })).status).toBe(401)
    expect((await api('POST', path, a.key, { rating: 'up' }, { 'x-end-user-token': token(a.orgId, 'alice') })).status).toBe(200)
    expect((await api('POST', path, 'test-admin-token', { rating: 'down' }, { 'x-riwaq-organization-id': a.orgId })).status).toBe(200)
  })

  it('retracts downvoted evidence and retains another upvoted message from the same user', async () => {
    const a = await makeOrgAgent('retraction')
    const first = await turn(a.agentId, 'u1')
    const second = await turn(a.agentId, 'u1')
    for (const t of [first, second]) expect((await api('POST', `/messages/${t.assistant.id}/feedback`, a.key, { rating: 'up' })).status).toBe(200)
    const [row] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId))
    expect(row!.distinctUserCount).toBe(1)
    await api('POST', `/messages/${first.assistant.id}/feedback`, a.key, { rating: 'down' })
    let [vote] = await db.select().from(learnedAnswerVotes).where(eq(learnedAnswerVotes.learnedAnswerId, row!.id))
    expect(vote!.sourceMessageIds).toEqual([second.assistant.id])
    await api('POST', `/messages/${second.assistant.id}/feedback`, a.key, { rating: 'down' })
    expect(await db.select().from(learnedAnswerVotes).where(eq(learnedAnswerVotes.learnedAnswerId, row!.id))).toEqual([])
    expect((await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, row!.id)))[0]!.distinctUserCount).toBe(0)
  })

  it('uses the explicit question link and excludes incomplete or unlinked answers', async () => {
    const a = await makeOrgAgent('turn-link')
    const t = await turn(a.agentId, 'u1', 'the actual question', 'the answer')
    await db.insert(messages).values({ conversationId: t.conversation.id, role: 'user', content: 'a concurrent unrelated question', createdAt: new Date(t.assistant.createdAt.getTime() - 1) })
    expect((await api('POST', `/messages/${t.assistant.id}/feedback`, a.key, { rating: 'up' })).status).toBe(200)
    const [row] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId))
    expect(row!.question).toBe('the actual question')
    const partial = await turn(a.agentId, 'u2', 'partial?', 'unfinished', false)
    expect((await api('POST', `/messages/${partial.assistant.id}/feedback`, a.key, { rating: 'up' })).status).toBe(409)
    const legacy = await turn(a.agentId, 'u3', 'legacy?', 'legacy')
    await db.update(messages).set({ replyToMessageId: null }).where(eq(messages.id, legacy.assistant.id))
    expect((await api('POST', `/messages/${legacy.assistant.id}/feedback`, a.key, { rating: 'up' })).status).toBe(200)
    expect(await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId))).toHaveLength(1)
  })

  it('preserves endorsement evidence and recomputes counts when users merge', async () => {
    const a = await makeOrgAgent('merge-votes')
    await api('POST', '/users/connect', a.key, { userId: 'telegram:99', provider: 'telegram', externalUserId: '99' })
    const first = await turn(a.agentId, 'telegram:99')
    const second = await turn(a.agentId, 'customer99')
    for (const t of [first, second]) await api('POST', `/messages/${t.assistant.id}/feedback`, a.key, { rating: 'up' })
    expect((await api('POST', '/users/connect', a.key, { userId: 'customer99', provider: 'telegram', externalUserId: '99', mergeExisting: true })).status).toBe(200)
    const [row] = await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agentId))
    expect(row!.distinctUserCount).toBe(1)
    const [vote] = await db.select().from(learnedAnswerVotes).where(eq(learnedAnswerVotes.learnedAnswerId, row!.id))
    expect(vote!.sourceMessageIds.sort()).toEqual([first.assistant.id, second.assistant.id].sort())
  })
})

describe('learning report', () => {
  it('labels retrieval coverage separately from actual user feedback', async () => {
    const a = await makeOrgAgent('report')
    const t = await turn(a.agentId, 'u1')
    const [topic] = await db.insert(topics).values({ agentId: a.agentId, label: 'Shipping', centroid: Array(8).fill(0), count: 0 }).returning()
    for (const similarity of [0.9, 0.8, 0.05, 0.1]) {
      const [message] = await db.insert(messages).values({ conversationId: t.conversation.id, role: 'user', content: 'q' }).returning()
      await db.insert(questionLogs).values({ agentId: a.agentId, messageId: message!.id, topicId: topic!.id, embedding: Array(8).fill(0), topSimilarity: similarity })
    }
    await db.update(messages).set({ feedback: 'down' }).where(eq(messages.id, t.assistant.id))
    const report = (await api('GET', `/agents/${a.agentId}/analytics/learning`, a.key)).json
    expect(report.retrievalCoverage).toEqual({ totalQuestions: 4, covered: 2, uncovered: 2, coverageRate: 0.5 })
    expect(report.feedback).toEqual({ up: 0, down: 1 })
    expect(report.gaps[0]).toMatchObject({ topic: 'Shipping', count: 2 })
    expect(report.coverage.answerRate).toBe(0.5) // deprecated compatibility alias
  })
})
