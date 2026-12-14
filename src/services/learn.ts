import { getDisabledCapabilities } from '../db/guards'
import { logError } from '../lib/log-error'
import { classifyQuestion } from './topics'
import { extractAndStoreMemories } from './memory'
import { extractReminders } from './reminders'
import { resolveLlmConfig } from './llm-config'
import { recordBackgroundUsage } from './usage'
import { embedOne } from '../lib/embeddings'
import { env } from '../env'
import type { Usage } from '../lib/llm'

// Payload for the async "learning" work. It deliberately carries orgId + the
// agent's provider/model rather than a resolved LlmConfig, so the tenant's LLM
// key is NEVER serialized into the job store (Dragonfly) — the worker re-resolves
// (and decrypts) it in-process at run time.
export type LearnPayload = {
  agentId: string
  orgId: string
  endUserId: string
  userMessageId: string
  userMessage: string
  assistantMessage: string
  questionEmbedding?: number[]
  skipTopicClassification?: boolean
  topSimilarity: number
  provider: string | null
  model: string | null
  timezone?: string
  skipReminderExtraction?: boolean
  skipMemoryExtraction?: boolean
  memoryRevision?: number
}

/**
 * The "learning loop": topic clustering + long-term memory extraction. Each piece
 * is wrapped independently so one failure doesn't sink the other. Runs either in a
 * durable worker (survives restarts) or in-process, depending on configuration.
 */
export async function processLearn(p: LearnPayload): Promise<void> {
  // Honor both the original turn's restrictions and any later revocations.
  const disabled = await getDisabledCapabilities(p)
  const llm = await resolveLlmConfig(p.orgId, { provider: p.provider, model: p.model })
  const failures: unknown[] = []
  let inputTokens = 0
  let outputTokens = 0
  const add = (u: Usage) => {
    inputTokens += u.inputTokens
    outputTokens += u.outputTokens
  }

  try {
    // A tool-only search has no eager question embedding. Include these searches
    // in coverage, even when the tool found no sources at all.
    const shouldClassify = p.skipTopicClassification === undefined ? !!p.questionEmbedding : !p.skipTopicClassification
    if (shouldClassify) {
      const { usage } = await classifyQuestion({
        agentId: p.agentId,
        messageId: p.userMessageId,
        question: p.userMessage,
        embedding: p.questionEmbedding ?? await embedOne(p.userMessage, 'query'),
        topSimilarity: p.topSimilarity,
        llm,
      })
      add(usage)
    }
  } catch (err) {
    logError('learn.topic_failed', err, { resourceId: p.userMessageId, agentId: p.agentId })
    failures.push(err)
  }

  try {
    if (!disabled.has('remember_fact') && !p.skipMemoryExtraction && p.memoryRevision !== undefined) {
      if (!p.userMessageId) throw new Error('Missing memory source turn')
      await extractAndStoreMemories({
        agentId: p.agentId,
        endUserId: p.endUserId,
        userMessage: p.userMessage,
        assistantMessage: p.assistantMessage,
        expectedRevision: p.memoryRevision,
        sourceTurnId: p.userMessageId,
        onUsage: add,
        llm,
      })
    }
  } catch (err) {
    logError('learn.memory_failed', err, { resourceId: p.userMessageId, agentId: p.agentId })
    failures.push(err)
  }

  // Auto-create reminders from dated commitments the user mentioned (renewals,
  // deadlines…). Opt-in via env; isolated like the other learn steps.
  if (!disabled.has('create_reminder') && env.REMINDER_AUTO_EXTRACT && !p.skipReminderExtraction) {
    try {
      // Extraction resolves the persisted source time and freezes its plan, so
      // delayed jobs and legacy payload retries cannot move relative dates.
      await extractReminders({
        orgId: p.orgId,
        agentId: p.agentId,
        endUserId: p.endUserId,
        userMessage: p.userMessage,
        timezone: p.timezone,
        sourceTurnId: p.userMessageId,
        onUsage: add,
        llm,
      })
    } catch (err) {
      logError('learn.reminder_failed', err, { resourceId: p.userMessageId, agentId: p.agentId })
      failures.push(err)
    }
  }

  // Meter background LLM spend against the org's usage/quota, not just chat turns,
  // so tenant spend isn't undercounted. Best-effort: a metering failure must not
  // fail the learning job or trigger a retry.
  if (inputTokens > 0 || outputTokens > 0) {
    await recordBackgroundUsage(p.orgId, inputTokens, outputTokens).catch((err) =>
      logError('learn.metering_failed', err, { resourceId: p.userMessageId, agentId: p.agentId }),
    )
  }
  if (failures.length > 0) throw new AggregateError(failures, 'learning job failed')
}
