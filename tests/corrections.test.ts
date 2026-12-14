import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { app } from '../src/index'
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
  messages,
  organizations,
} from '../src/db/schema'
import { signEndUserToken } from '../src/lib/end-user-token'
import { getCorrection } from '../src/services/corrections'
import { prepareChatTurn } from '../src/services/chat'

const check = vi.hoisted(() => vi.fn())
vi.mock('../src/services/answer-check', () => ({ checkAnswer: check }))
vi.mock('../src/lib/embeddings', () => ({
  EMBEDDING_DIM: 8,
  embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]),
  embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0],
}))

const question = 'What is the return period?'
const key = createHash('sha256').update(question).digest('hex')
const answer = 'Seven days.'
const text = 'Eligible purchases can be returned within 30 days.'
const down = { rating: 'down' }

async function setup() {
  const [org] = await db
    .insert(organizations)
    .values({ name: 'Correction fixture', apiKeyHash: randomUUID() })
    .returning()
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name: 'Returns' }).returning()
  await db.insert(endUsers).values(['alice', 'bob'].map((id) => ({ orgId: org!.id, id })))
  const [kb] = await db
    .insert(knowledgeBases)
    .values({ orgId: org!.id, agentId: agent!.id, endUserId: 'alice', name: 'Personal' })
    .returning()
  const [doc] = await db
    .insert(documents)
    .values({ knowledgeBaseId: kb!.id, name: 'Terms', status: 'ready' })
    .returning()
  const [chunk] = await db
    .insert(chunks)
    .values({
      documentId: doc!.id,
      knowledgeBaseId: kb!.id,
      content: text,
      embedding: [1, 0, 0, 0, 0, 0, 0, 0],
    })
    .returning()
  const quote = { text, documentId: doc!.id, chunkId: chunk!.id, documentName: doc!.name }
  async function turn(
    opts: { group?: boolean; legacy?: boolean; incomplete?: boolean; route?: string; action?: string } = {},
  ) {
    const [conv] = await db
      .insert(conversations)
      .values({ agentId: agent!.id, endUserId: 'alice', visibility: opts.group ? 'group' : 'private' })
      .returning()
    const [q] = await db
      .insert(messages)
      .values({ conversationId: conv!.id, role: 'user', content: question })
      .returning()
    const [m] = await db
      .insert(messages)
      .values({
        conversationId: conv!.id,
        role: 'assistant',
        content: answer,
        replyToMessageId: q!.id,
        completed: !opts.incomplete,
        routing: { route: opts.route ?? 'knowledge' },
        actions: opts.action ? [{ name: opts.action, status: 'ok' }] : [],
      })
      .returning()
    if (!opts.legacy) await sql`UPDATE messages SET private_query_key = ${key} WHERE id = ${m!.id}`
    return m!.id
  }
  async function feedback(messageId: string, body: unknown, sub = 'alice', orgId = org!.id) {
    const token = signEndUserToken({ orgId, sub, exp: Math.floor(Date.now() / 1000) + 60 })
    const result = await app.request(`/messages/${messageId}/feedback`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: result.status, body: await result.json() }
  }
  const recall = () => getCorrection(agent!.id, 'alice', key)
  return { agent: agent!, org: org!, kb: kb!, quote, turn, feedback, recall }
}

beforeAll(async () => {
  await migrate()
})
beforeEach(() => {
  check.mockReset().mockResolvedValue(null)
})
afterAll(async () => {
  await sql.end({ timeout: 5 })
})

describe('private answer corrections', () => {
  it('recalls a private correction on the next matching chat without repeating the disputed answer in history', async () => {
    const a = await setup()
    const input = { agent: a.agent, endUserId: 'alice', message: question }
    const first = await prepareChatTurn(input)
    await first.finalize(answer, 10, 3)
    const correction = 'A private exception applies to order #2048.'
    expect((await a.feedback(first.messageId, { ...down, correction })).body).toMatchObject({
      correction: { text: correction },
    })
    const next = await prepareChatTurn({ ...input, conversationId: first.conversationId })
    expect(next.system).toContain(correction)
    expect(next.llmMessages.some((message) => message.content === answer)).toBe(false)
    expect((await prepareChatTurn(input)).system).toContain(correction)
    expect((await prepareChatTurn({ ...input, message: 'What is the delivery time?' })).system).not.toContain(
      correction,
    )
    expect((await prepareChatTurn({ ...input, endUserId: 'bob' })).system).not.toContain(correction)
    expect((await prepareChatTurn({ ...input, visibility: 'group' })).system).not.toContain(correction)
    expect((await prepareChatTurn({ ...input, execution: 'scheduled' })).system).not.toContain(correction)
  })

  it('checks a private factual answer once and immediately revokes withdrawn, reassigned and deleted evidence', async () => {
    const a = await setup()
    const id = await a.turn({ action: 'search_knowledge' })
    check.mockResolvedValue(a.quote)
    const correction = { ...a.quote, source: 'knowledge' }
    for (let i = 0; i < 2; i++) {
      expect(await a.feedback(id, down)).toEqual({ status: 200, body: { ok: true, correction } })
    }
    expect(check).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ question, answer, endUserId: 'alice' }))
    expect(await a.recall()).toEqual(correction)
    await db.update(documents).set({ status: 'error' }).where(eq(documents.id, a.quote.documentId))
    expect(await a.recall()).toBeNull()
    await db.update(documents).set({ status: 'ready' }).where(eq(documents.id, a.quote.documentId))
    await db.update(knowledgeBases).set({ endUserId: 'bob' }).where(eq(knowledgeBases.id, a.kb.id))
    expect(await a.recall()).toBeNull()
    await db.update(knowledgeBases).set({ endUserId: 'alice' }).where(eq(knowledgeBases.id, a.kb.id))
    expect(await a.recall()).toEqual(correction)
    await db.delete(documents).where(eq(documents.id, a.quote.documentId))
    expect(await a.recall()).toBeNull()
    expect(await sql`SELECT * FROM answer_corrections WHERE message_id = ${id}`).toHaveLength(0)
  })

  it('keeps edits private to the exact customer, agent and query, and never resurrects a cleared answer', async () => {
    const a = await setup()
    const other = await setup()
    const id = await a.turn()
    const manual = { ...down, correction: '  My order has a 60-day window.  ' }
    const correction = { text: manual.correction.trim(), source: 'customer' }
    expect((await a.feedback(id, manual, 'bob')).status).toBe(404)
    expect((await a.feedback(id, manual, 'alice', other.org.id)).status).toBe(404)
    expect(await a.feedback(id, manual)).toEqual({ status: 200, body: { ok: true, correction } })
    expect(await a.recall()).toEqual(correction)
    expect(await other.recall()).toBeNull()
    expect(await getCorrection(a.agent.id, 'bob', key)).toBeNull()
    expect(await getCorrection(a.agent.id, 'alice', 'different')).toBeNull()
    expect(await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agent.id))).toEqual([])
    const newer = await a.turn()
    await a.feedback(newer, { ...down, correction: 'Updated terms.' })
    expect(await a.recall()).toEqual({ source: 'customer', text: 'Updated terms.' })
    expect((await a.feedback(newer, { ...down, correction: null })).body).toEqual({
      ok: true,
      correction: null,
    })
    expect(await a.recall()).toBeNull()
    expect((await a.feedback(newer, down)).body).toEqual({ ok: true, correction: null })
    await a.feedback(newer, manual)
    expect((await a.feedback(newer, { rating: 'up' })).body).toEqual({ ok: true })
    expect(await a.recall()).toBeNull()
    const candidates = await db.select().from(learnedAnswers).where(eq(learnedAnswers.agentId, a.agent.id))
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ answer, status: 'pending' })
    expect(check).not.toHaveBeenCalled()
  })

  it('keeps ordinary feedback available for groups and legacy turns and skips automatic checks on actions', async () => {
    const a = await setup()
    for (const options of [{ group: true }, { legacy: true }]) {
      const target = await a.turn(options)
      expect((await a.feedback(target, { ...down, correction: 'Private answer' })).status).toBe(409)
      expect((await a.feedback(target, down)).body).toEqual({ ok: true })
    }
    for (const options of [{ route: 'action' }, { route: 'clarify' }, { action: 'create_reminder' }]) {
      expect((await a.feedback(await a.turn(options), down)).body).toEqual({ ok: true, correction: null })
    }
    expect((await a.feedback(await a.turn({ incomplete: true }), down)).status).toBe(409)
    const id = await a.turn()
    for (const correction of ['', '  ', 'x'.repeat(2001), 'invalid\0', 123]) {
      expect((await a.feedback(id, { ...down, correction })).status).toBe(400)
    }
    expect((await a.feedback(id, { rating: 'up', correction: 'no' })).status).toBe(400)
    expect(check).not.toHaveBeenCalled()
    check.mockRejectedValueOnce(new Error('provider details'))
    expect((await a.feedback(id, down)).body).toEqual({ ok: true, correction: null })
    expect((await db.select().from(messages).where(eq(messages.id, id)))[0]!.feedback).toBe('down')
  })

  it('discards a slow model result after a later edit, clear or helpful vote', async () => {
    const a = await setup()
    for (const change of [
      { ...down, correction: 'More recent.' },
      { ...down, correction: null },
      { rating: 'up' },
    ]) {
      const id = await a.turn()
      let start!: () => void
      let finish!: () => void
      const started = new Promise<void>((resolve) => {
        start = resolve
      })
      const release = new Promise<void>((resolve) => {
        finish = resolve
      })
      check.mockImplementationOnce(async () => {
        start()
        await release
        return a.quote
      })
      const original = a.feedback(id, down)
      await started
      try {
        await a.feedback(id, down)
        await a.feedback(id, change)
      } finally {
        finish()
      }
      await original
      expect(await a.recall()).toEqual(
        change.correction ? { source: 'customer', text: change.correction } : null,
      )
    }
    expect(check).toHaveBeenCalledTimes(3)
  })
})
