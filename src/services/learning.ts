import { logError } from '../lib/log-error'
import { randomUUID } from 'node:crypto'
import { and, count, cosineDistance, desc, eq, isNull, lte, lt, ne, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import {
  agents,
  conversations,
  documents,
  knowledgeBases,
  learnedAnswers,
  learnedAnswerVotes,
  messages,
  questionLogs,
  topics,
} from '../db/schema'
import { embed } from '../lib/embeddings'
import { performIngest } from './ingest'
import { env } from '../env'
import { chunkText } from '../lib/chunk'
import { assertStorageQuota, documentIndexedChars, lockOrganizationStorage } from './usage'

// Votes are private review signals. Even matching answers from many users can
// contain private information or coordinated misinformation. Only an operator's
// explicit review of the exact published text authorizes agent-wide knowledge.
export type UpvoteInput = {
  orgId: string
  agentId: string
  endUserId: string
  question: string
  answer: string
  messageId?: string
}

const normalizedAnswer = (answer: string) => answer.normalize('NFC').trim().replace(/\s+/g, ' ')

export async function captureUpvote(input: UpvoteInput): Promise<void> {
  const [embedding] = await embed([input.question], 'document')
  if (!embedding) throw new Error('embedding provider returned no vector')

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'learned:' + input.agentId}))`)
    const [agent] = await tx.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.orgId, input.orgId)))
    if (!agent) return

    if (input.messageId) {
      // Recheck after slow embedding so a concurrent downvote cannot resurrect an
      // endorsement. Only complete, owned answers can enter the review pipeline.
      const [source] = await tx.select({ content: messages.content }).from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(and(eq(messages.id, input.messageId), eq(messages.role, 'assistant'),
          eq(messages.feedback, 'up'), eq(messages.completed, true),
          eq(conversations.agentId, input.agentId), eq(conversations.endUserId, input.endUserId)))
      if (!source || source.content !== input.answer) return
    }

    const distance = cosineDistance(learnedAnswers.embedding, embedding)
    const matchingAnswers = await tx.select({
      id: learnedAnswers.id, answer: learnedAnswers.answer,
      similarity: sql<number>`1 - (${distance})`,
    }).from(learnedAnswers)
      .where(and(eq(learnedAnswers.orgId, input.orgId), eq(learnedAnswers.agentId, input.agentId),
        ne(learnedAnswers.status, 'rejected')))
      .orderBy(distance).limit(20)
    // Question similarity alone must never combine Alice's email with Bob's.
    // Exact answer matching is deliberately conservative; review may consolidate.
    const nearest = matchingAnswers.find((row) => row.similarity >= env.LEARNED_DEDUP_SIMILARITY &&
      normalizedAnswer(row.answer) === normalizedAnswer(input.answer))
    let candidateId = nearest?.id
    if (!candidateId) {
      const [created] = await tx.insert(learnedAnswers).values({
        orgId: input.orgId, agentId: input.agentId, question: input.question,
        answer: input.answer, embedding,
      }).returning({ id: learnedAnswers.id })
      candidateId = created!.id
    }

    const [priorVote] = await tx.select().from(learnedAnswerVotes).where(and(
      eq(learnedAnswerVotes.learnedAnswerId, candidateId), eq(learnedAnswerVotes.endUserId, input.endUserId)))
    const sourceMessageIds = [...new Set([
      ...(priorVote?.sourceMessageIds ?? []), ...(input.messageId ? [input.messageId] : []),
    ])]
    await tx.insert(learnedAnswerVotes).values({
      learnedAnswerId: candidateId, endUserId: input.endUserId, sourceMessageIds,
    }).onConflictDoUpdate({
      target: [learnedAnswerVotes.learnedAnswerId, learnedAnswerVotes.endUserId],
      set: { sourceMessageIds },
    })
    const [tally] = await tx.select({ n: count() }).from(learnedAnswerVotes)
      .where(eq(learnedAnswerVotes.learnedAnswerId, candidateId))
    await tx.update(learnedAnswers).set({ distinctUserCount: Number(tally?.n ?? 0), updatedAt: new Date() })
      .where(eq(learnedAnswers.id, candidateId))
  })
}

/** Retract only this message's support; another upvoted answer still counts. */
export async function retractUpvote(agentId: string, endUserId: string, messageId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'learned:' + agentId}))`)
    const [message] = await tx.select({ feedback: messages.feedback }).from(messages).where(eq(messages.id, messageId))
    if (message?.feedback !== 'down') return
    const votes = await tx.select({
      candidateId: learnedAnswerVotes.learnedAnswerId,
      sourceMessageIds: learnedAnswerVotes.sourceMessageIds,
    }).from(learnedAnswerVotes).innerJoin(learnedAnswers, eq(learnedAnswers.id, learnedAnswerVotes.learnedAnswerId))
      .where(and(eq(learnedAnswers.agentId, agentId), eq(learnedAnswerVotes.endUserId, endUserId)))
    for (const vote of votes) {
      if (!vote.sourceMessageIds.includes(messageId)) continue
      const sourceMessageIds = vote.sourceMessageIds.filter((id) => id !== messageId)
      const where = and(eq(learnedAnswerVotes.learnedAnswerId, vote.candidateId), eq(learnedAnswerVotes.endUserId, endUserId))
      if (sourceMessageIds.length) await tx.update(learnedAnswerVotes).set({ sourceMessageIds }).where(where)
      else await tx.delete(learnedAnswerVotes).where(where)
      const [tally] = await tx.select({ n: count() }).from(learnedAnswerVotes)
        .where(eq(learnedAnswerVotes.learnedAnswerId, vote.candidateId))
      await tx.update(learnedAnswers).set({ distinctUserCount: Number(tally?.n ?? 0), updatedAt: new Date() })
        .where(eq(learnedAnswers.id, vote.candidateId))
    }
  })
}

export type ReviewedAnswer = { question: string; answer: string; confirmShared: true }

/** Atomically save the reviewed text and durable ingest intent before publishing. */
export async function approveLearnedAnswer(
  agentId: string, learnedAnswerId: string, review: ReviewedAnswer,
): Promise<'publishing' | 'noop'> {
  if (review.confirmShared !== true || !review.question.trim() || !review.answer.trim()) {
    throw new Error('reviewed question, answer and sharing confirmation are required')
  }
  return db.transaction(async (tx) => {
    const [owner] = await tx.select({ orgId: learnedAnswers.orgId }).from(learnedAnswers)
      .where(and(eq(learnedAnswers.id, learnedAnswerId), eq(learnedAnswers.agentId, agentId))).limit(1)
    if (!owner) return 'noop'
    await lockOrganizationStorage(owner.orgId, tx)
    const [candidate] = await tx.select().from(learnedAnswers)
      .where(and(eq(learnedAnswers.id, learnedAnswerId), eq(learnedAnswers.agentId, agentId)))
      .for('update')
    if (!candidate || candidate.status !== 'pending') return 'noop'
    const [kb] = await tx.select({ id: knowledgeBases.id }).from(knowledgeBases)
      .where(and(eq(knowledgeBases.orgId, candidate.orgId), eq(knowledgeBases.agentId, agentId), eq(knowledgeBases.isDefault, true)))
      .limit(1)
    if (!kb) throw new Error('agent has no default knowledge base')
    const name = `Learned: ${review.question.trim()}`.slice(0, 300)
    const reviewedText = `Q: ${review.question.trim()}\nA: ${review.answer.trim()}`
    let reservation = Math.max(reviewedText.length, chunkText(reviewedText).reduce((total, piece) => total + piece.length, 0))
    // Quarantined legacy documents can be reused; old chunks stay hidden while
    // status is processing and are atomically replaced by successful ingestion.
    let documentId = candidate.promotedDocumentId
    if (documentId) {
      const [document] = await tx.select({ reservation: documents.storageChars }).from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.knowledgeBaseId, kb.id))).limit(1).for('update')
      if (!document) throw new Error('publication document is missing or outside its agent knowledge base')
      reservation = Math.max(reservation, document.reservation, await documentIndexedChars(documentId, tx))
      await assertStorageQuota(candidate.orgId, reservation, tx, { excludeDocumentId: documentId })
      await tx.update(documents).set({ name, status: 'processing', storageChars: reservation }).where(eq(documents.id, documentId))
    } else {
      await assertStorageQuota(candidate.orgId, reservation, tx)
      const [document] = await tx.insert(documents).values({
        knowledgeBaseId: kb.id, name, source: 'learned', status: 'processing', storageChars: reservation,
      }).returning({ id: documents.id })
      documentId = document!.id
    }
    await tx.update(learnedAnswers).set({
      status: 'publishing', promotedDocumentId: documentId,
      publishedQuestion: review.question.trim(), publishedAnswer: review.answer.trim(), reviewedAt: new Date(),
      publicationRetryAt: new Date(), publicationLeaseUntil: null, publicationClaimId: null,
      publicationError: null, updatedAt: new Date(),
    }).where(eq(learnedAnswers.id, learnedAnswerId))
    return 'publishing'
  })
}

/** Requeue the already-reviewed content, without creating another document. */
export async function retryLearnedAnswer(agentId: string, learnedAnswerId: string): Promise<boolean> {
  const now = new Date()
  const updated = await db.update(learnedAnswers).set({ publicationRetryAt: now, updatedAt: now })
    .where(and(eq(learnedAnswers.id, learnedAnswerId), eq(learnedAnswers.agentId, agentId),
      eq(learnedAnswers.status, 'publishing'),
      or(isNull(learnedAnswers.publicationLeaseUntil), lte(learnedAnswers.publicationLeaseUntil, now))))
    .returning({ id: learnedAnswers.id })
  return updated.length > 0
}

// Claim expiry handles process death. Content is immutable while publishing and
// performIngest replaces chunks atomically, so replaying a claim is idempotent.
const PUBLICATION_LEASE_MS = 5 * 60_000
export async function processPendingLearnedPromotions(now = new Date(), shouldStop = () => false): Promise<number> {
  const due = await db.select({ id: learnedAnswers.id }).from(learnedAnswers)
    .where(and(eq(learnedAnswers.status, 'publishing'), lte(learnedAnswers.publicationRetryAt, now),
      or(isNull(learnedAnswers.publicationLeaseUntil), lte(learnedAnswers.publicationLeaseUntil, now))))
    .orderBy(learnedAnswers.publicationRetryAt).limit(10)
  let published = 0
  for (const candidate of due) {
    if (shouldStop()) break
    const claimId = randomUUID()
    const [claimed] = await db.update(learnedAnswers).set({
      publicationClaimId: claimId, publicationLeaseUntil: new Date(now.getTime() + PUBLICATION_LEASE_MS),
      publicationAttempts: sql`${learnedAnswers.publicationAttempts} + 1`, updatedAt: now,
    }).where(and(eq(learnedAnswers.id, candidate.id), eq(learnedAnswers.status, 'publishing'),
      lte(learnedAnswers.publicationRetryAt, now),
      or(isNull(learnedAnswers.publicationLeaseUntil), lte(learnedAnswers.publicationLeaseUntil, now))))
      .returning()
    if (!claimed) continue
    const ownership = and(eq(learnedAnswers.id, claimed.id), eq(learnedAnswers.publicationClaimId, claimId))
    try {
      if (!claimed.promotedDocumentId || !claimed.publishedQuestion || !claimed.publishedAnswer) {
        throw new Error('publication is missing its reviewed content or document')
      }
      const [document] = await db.select({ id: documents.id, kbId: documents.knowledgeBaseId }).from(documents)
        .innerJoin(knowledgeBases, eq(knowledgeBases.id, documents.knowledgeBaseId))
        .where(and(eq(documents.id, claimed.promotedDocumentId), eq(knowledgeBases.agentId, claimed.agentId),
          eq(knowledgeBases.orgId, claimed.orgId)))
      if (!document) throw new Error('publication document no longer belongs to this agent')
      await performIngest(document.id, document.kbId, `Q: ${claimed.publishedQuestion}\nA: ${claimed.publishedAnswer}`)
      const completed = await db.update(learnedAnswers).set({ status: 'approved', publicationError: null,
        publicationLeaseUntil: null, publicationClaimId: null, publicationRetryAt: null, updatedAt: new Date() })
        .where(ownership).returning({ id: learnedAnswers.id })
      published += completed.length
    } catch (err) {
      // Provider errors can include request text or credentials; persist a safe
      // operational message while retaining the durable content for a retry.
      logError('learning.publication_failed', err, { resourceId: claimed.id })
      const retryDelay = Math.min(60 * 60_000, 1000 * 2 ** Math.min(claimed.publicationAttempts, 12))
      await db.update(learnedAnswers).set({
        publicationError: 'Publication failed. The reviewed content is saved and will be retried.',
        publicationLeaseUntil: null, publicationClaimId: null,
        publicationRetryAt: new Date(now.getTime() + retryDelay), updatedAt: new Date(),
      }).where(ownership)
    }
  }
  return published
}

let publisherTimer: ReturnType<typeof setInterval> | undefined
let publisherRun: Promise<unknown> | undefined
export function startLearningPublisher(): void {
  if (publisherTimer) return
  const tick = () => {
    if (publisherRun) return
    publisherRun = processPendingLearnedPromotions(new Date(), () => !publisherTimer)
      .catch((err) => logError('learning.publication_poll_failed', err))
      .finally(() => { publisherRun = undefined })
  }
  publisherTimer = setInterval(tick, 15_000)
  publisherTimer.unref()
  tick()
}
export async function stopLearningPublisher(): Promise<void> {
  if (publisherTimer) clearInterval(publisherTimer)
  publisherTimer = undefined
  await publisherRun
}

export async function rejectLearnedAnswer(agentId: string, learnedAnswerId: string): Promise<boolean> {
  const rejected = await db.update(learnedAnswers).set({ status: 'rejected', updatedAt: new Date() })
    .where(and(eq(learnedAnswers.id, learnedAnswerId), eq(learnedAnswers.agentId, agentId), eq(learnedAnswers.status, 'pending')))
    .returning({ id: learnedAnswers.id })
  return rejected.length > 0
}

export async function listLearnedAnswers(agentId: string, status: string | undefined, limit: number, offset: number) {
  const where = status
    ? and(eq(learnedAnswers.agentId, agentId), eq(learnedAnswers.status, status))
    : eq(learnedAnswers.agentId, agentId)
  return db.select({
    id: learnedAnswers.id, question: learnedAnswers.question, answer: learnedAnswers.answer,
    status: learnedAnswers.status, distinctUserCount: learnedAnswers.distinctUserCount,
    promotedDocumentId: learnedAnswers.promotedDocumentId,
    publishedQuestion: learnedAnswers.publishedQuestion, publishedAnswer: learnedAnswers.publishedAnswer,
    reviewedAt: learnedAnswers.reviewedAt, publicationError: learnedAnswers.publicationError,
    publicationAttempts: learnedAnswers.publicationAttempts, publicationRetryAt: learnedAnswers.publicationRetryAt,
    createdAt: learnedAnswers.createdAt, updatedAt: learnedAnswers.updatedAt,
  }).from(learnedAnswers).where(where)
    .orderBy(desc(learnedAnswers.distinctUserCount), desc(learnedAnswers.updatedAt)).limit(limit).offset(offset)
}

/**
 * The learning report: what the agent can't yet answer (knowledge gaps, ranked by
 * how often they're asked), overall answer coverage, and the learned-answer
 * pipeline state. Powers "what should we teach this agent next".
 */
export async function getLearningReport(agentId: string) {
  const floor = env.LEARNING_GAP_SIMILARITY

  const [[coverage], gapTopics, statusRows, [feedback]] = await Promise.all([
    db
      .select({
        total: count(),
        gaps: sql<number>`count(*) filter (where ${questionLogs.topSimilarity} < ${floor})`,
      })
      .from(questionLogs)
      .where(eq(questionLogs.agentId, agentId)),
    db
      .select({
        topic: topics.label,
        unanswered: count(),
        avgSimilarity: sql<number>`avg(${questionLogs.topSimilarity})`,
      })
      .from(questionLogs)
      .innerJoin(topics, eq(topics.id, questionLogs.topicId))
      .where(and(eq(questionLogs.agentId, agentId), lt(questionLogs.topSimilarity, floor)))
      .groupBy(topics.label)
      .orderBy(desc(count()))
      .limit(20),
    db
      .select({ status: learnedAnswers.status, n: count() })
      .from(learnedAnswers)
      .where(eq(learnedAnswers.agentId, agentId))
      .groupBy(learnedAnswers.status),
    db.select({
      up: sql<number>`count(*) filter (where ${messages.feedback} = 'up')`,
      down: sql<number>`count(*) filter (where ${messages.feedback} = 'down')`,
    }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(eq(conversations.agentId, agentId), eq(messages.role, 'assistant'), eq(messages.completed, true))),
  ])

  const total = Number(coverage?.total ?? 0)
  const gaps = Number(coverage?.gaps ?? 0)
  const learned = { pending: 0, publishing: 0, approved: 0, rejected: 0 }
  for (const r of statusRows) if (r.status in learned) learned[r.status as keyof typeof learned] = Number(r.n)

  return {
    retrievalCoverage: {
      totalQuestions: total, covered: total - gaps, uncovered: gaps,
      coverageRate: total > 0 ? Number(((total - gaps) / total).toFixed(4)) : null,
    },
    feedback: { up: Number(feedback?.up ?? 0), down: Number(feedback?.down ?? 0) },
    // Deprecated compatibility aliases. These describe retrieval similarity,
    // never factual correctness or whether the model answered successfully.
    coverage: {
      totalQuestions: total,
      answered: total - gaps,
      unanswered: gaps,
      answerRate: total > 0 ? Number(((total - gaps) / total).toFixed(4)) : null,
    },
    gaps: gapTopics.map((g) => ({
      topic: g.topic,
      count: Number(g.unanswered),
      avgSimilarity: g.avgSimilarity === null ? 0 : Number(Number(g.avgSimilarity).toFixed(4)),
    })),
    learned,
  }
}
