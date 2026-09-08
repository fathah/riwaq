import { randomUUID } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { agents, conversations, messages, endUsers } from '../db/schema'
import { embedOne } from '../lib/embeddings'
import { complete, streamText, estimateTokens, type ChatMessage, type FinishReason, type LlmConfig, type StreamDone, type LLMStream } from '../lib/llm'
import { searchChunks } from './retrieve'
import { recallMemories, getMemoryRevision } from './memory'
import { resolveLlmConfig } from './llm-config'
import { buildSystemPrompt } from '../prompts/system'
import type { LearnPayload } from './learn'
import { BASIC_TOOLS, type ToolContext, type Action } from './tools'
import { validTimezone } from '../lib/reminder-time'
import { claimToolRequest, loadToolJournal, saveToolRound, runJournaledTool } from './tool-journal'
import { assertChatQuota, recordChatUsage, QuotaExceededError } from './usage'
import { env } from '../env'
import { ensureEndUser } from './users'

const TOP_K = 6
const HISTORY_MESSAGES = 10

export type Agent = typeof agents.$inferSelect

export type Citation = {
  chunkId: string
  documentId: string
  documentName: string
  knowledgeBaseId: string
  kbName: string
  similarity: number
}

// Thrown for caller-fixable problems (e.g. unknown conversation) so routes can
// translate to the right HTTP status.
export class ChatError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

export type PreparedTurn = {
  conversationId: string
  messageId: string
  system: string
  llmMessages: ChatMessage[]
  citations: Citation[]
  llm: LlmConfig
  toolContext?: ToolContext
  finalize: (answer: string, inputTokens: number, outputTokens: number, details?: { completed: boolean; actions: Action[]; usageEstimated: boolean }) => Promise<void>
}

// One input shape for every entrypoint (native, OpenAI-compat, future adapters).
export type ChatTurnInput = {
  agent: Agent
  endUserId: string
  message: string
  conversationId?: string
  historyOverride?: ChatMessage[]
  maxTokens?: number
  temperature?: number
  timezone?: string
  requestKey?: string
}

// THE canonical chat result. Every serializer (native / OpenAI / future) reads
// only this — it carries no provider-specific fields, so the output structure is
// independent of which backend produced it and stable as new backends are added.
export type ChatResult = {
  conversationId: string
  messageId: string
  answer: string
  citations: Citation[]
  model: string
  usage: { inputTokens: number; outputTokens: number }
  finishReason: FinishReason
  actions: Action[]
  usageEstimated: boolean
}

// Canonical streaming events (provider- and format-agnostic).
export type ChatStreamEvent =
  | { type: 'meta'; conversationId: string; messageId: string; citations: Citation[]; model: string }
  | { type: 'token'; text: string }
  | { type: 'done'; result: ChatResult }

/**
 * Shared chat pipeline used by both the native endpoint and the OpenAI-compatible
 * endpoint: resolve conversation → embed → retrieve + recall + history → build
 * prompt → persist the user message → hand back everything the caller needs to
 * run the LLM (sync or streaming) and a `finalize` to persist + kick off learning.
 *
 * `historyOverride` lets the OpenAI path supply turn history from the request
 * (the OpenAI contract is client-owned history) instead of loading it from the DB.
 */
export async function prepareChatTurn(input: ChatTurnInput): Promise<PreparedTurn> {
  const { agent, endUserId, message } = input
  try {
    await assertChatQuota(agent.orgId)
  } catch (err) {
    if (err instanceof QuotaExceededError) throw new ChatError(err.message, 429)
    throw err
  }

  // Every entrypoint converges on an organization-owned user. Native/API users
  // keep the caller-supplied stable ID; channel adapters resolve their platform
  // identity before reaching this pipeline.
  await ensureEndUser(agent.orgId, endUserId)
  if (input.timezone && !validTimezone(input.timezone)) throw new ChatError('Invalid IANA timezone', 400)
  if (input.timezone) await db.update(endUsers).set({ timezone: input.timezone }).where(and(eq(endUsers.orgId, agent.orgId), eq(endUsers.id, endUserId)))
  const [user] = await db.select({ timezone: endUsers.timezone }).from(endUsers).where(and(eq(endUsers.orgId, agent.orgId), eq(endUsers.id, endUserId))).limit(1)
  const timezone = user?.timezone || 'UTC'
  const memoryRevision = await getMemoryRevision(agent.id, endUserId)

  // 1. Resolve or create the conversation. It must belong to this agent AND to
  // the same end user. A caller-supplied conversationId is NOT proof of identity,
  // so we compare the stored endUserId and refuse a mismatch — otherwise one user
  // could resume another user's conversation (and mis-attribute new memories).
  let conversationId = input.conversationId
  if (conversationId) {
    const [conv] = await db
      .select({ id: conversations.id, endUserId: conversations.endUserId })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.agentId, agent.id)))
      .limit(1)
    if (!conv) throw new ChatError('conversation not found', 404)
    if (conv.endUserId !== endUserId)
      throw new ChatError('conversation does not belong to this end user', 403)
  } else {
    const [conv] = await db
      .insert(conversations)
      .values({ agentId: agent.id, endUserId })
      .returning({ id: conversations.id })
    conversationId = conv!.id
  }

  // Resolve the effective LLM config (agent → org → .env).
  const llm = await resolveLlmConfig(agent.orgId, { provider: agent.provider, model: agent.model })

  // 2. Embed the user message (query side).
  const queryEmbedding = await embedOne(message, 'query')

  // 3 + 4. Retrieve knowledge + recall memory (+ history if not overridden).
  const [retrieved, memoryFacts, dbHistory] = await Promise.all([
    searchChunks(agent.id, queryEmbedding, TOP_K),
    recallMemories(agent.id, endUserId, queryEmbedding),
    input.historyOverride ? Promise.resolve([] as ChatMessage[]) : loadHistory(conversationId),
  ])
  // Bound history characters so neither long DB turns nor an arbitrarily large
  // client-supplied OpenAI history can blow the model's context window.
  const history = budgetHistory(input.historyOverride ?? dbHistory, env.HISTORY_CHAR_BUDGET)

  // 5. Compose the prompt.
  const system = buildSystemPrompt({
    agentSystemPrompt: agent.systemPrompt,
    memories: memoryFacts,
    context: retrieved.map((r) => ({ content: r.content, documentName: r.documentName, kbName: r.kbName })),
    toolsEnabled: env.AGENT_TOOLS_ENABLED,
    timezone,
    timezoneKnown: !!user?.timezone,
  })
  const llmMessages: ChatMessage[] = [...history, { role: 'user', content: message }]

  const citations: Citation[] = retrieved.map((r) => ({
    chunkId: r.id,
    documentId: r.documentId,
    documentName: r.documentName,
    knowledgeBaseId: r.knowledgeBaseId,
    kbName: r.kbName,
    similarity: Number(r.similarity.toFixed(4)),
  }))
  // Best retrieval similarity (post-threshold). 0 ⇒ nothing cleared the floor ⇒ a
  // likely knowledge gap. Recorded per question for the learning report.
  const topSimilarity = retrieved[0]?.similarity ?? 0

  // Persist the user message now so the learning loop can reference it.
  const [userMsg] = await db
    .insert(messages)
    .values({ conversationId, role: 'user', content: message })
    .returning({ id: messages.id })

  const messageId = randomUUID()
  const finalize: PreparedTurn['finalize'] = async (answer, inputTokens, outputTokens, details) => {
    const completed = details?.completed ?? true
    const actions = details?.actions ?? []
    const payload: LearnPayload = {
      agentId: agent.id, orgId: agent.orgId, endUserId,
      userMessageId: userMsg!.id, userMessage: message, assistantMessage: answer,
      questionEmbedding: queryEmbedding, topSimilarity, provider: agent.provider, model: agent.model,
      timezone, skipReminderExtraction: actions.some(a => a.name.includes('reminder')),
      memoryRevision,
      skipMemoryExtraction: actions.some(a => ['remember_fact', 'forget_memory'].includes(a.name)),
    }
    await db.transaction(async tx => {
      const inserted = await tx.insert(messages).values({
      id: messageId,
      conversationId: conversationId!,
      role: 'assistant',
      content: answer,
      usedChunkIds: citations.map(c => c.chunkId),
      tokens: inputTokens + outputTokens,
      replyToMessageId: userMsg!.id, completed, actions, usageEstimated: details?.usageEstimated ?? false,
      }).onConflictDoNothing().returning({ id: messages.id })
      if (!inserted.length) return
      await recordChatUsage(agent.orgId, inputTokens, outputTokens, tx)
      if (completed) await tx.execute(sql`INSERT INTO learning_jobs (message_id, payload) VALUES (${messageId}, ${JSON.stringify(payload)}::jsonb) ON CONFLICT DO NOTHING`)
    })
  }

  return { conversationId, messageId, system, llmMessages, citations, llm, finalize,
    ...(env.AGENT_TOOLS_ENABLED ? { toolContext: { orgId: agent.orgId, agentId: agent.id, endUserId, timezone, memoryRevision, sourceTurnId: userMsg!.id, requestKey: input.requestKey ?? userMsg!.id } } : {}),
  }
}

type RunOpts = { maxTokens?: number; temperature?: number; signal?: AbortSignal }

export async function runPrepared(prepared: PreparedTurn, opts: RunOpts = {}): Promise<ChatResult> {
  let result: ChatResult | undefined
  for await (const event of runAgent(prepared, opts, false)) {
    if (event.type === 'done') result = event.result
  }
  if (!result) throw new Error('Agent did not complete the turn')
  return result
}

export async function* streamPrepared(prepared: PreparedTurn, opts: RunOpts = {}): AsyncGenerator<ChatStreamEvent> {
  yield* runAgent(prepared, opts, true)
}

// Both wire formats and both providers execute the same bounded tool loop.
// Completed calls are metered across every round. A partial answer is persisted
// for audit with completed=false and never submitted to the learning publisher.
async function* runAgent(prepared: PreparedTurn, opts: RunOpts, streaming: boolean): AsyncGenerator<ChatStreamEvent> {
  const { system, llmMessages, citations, conversationId, messageId, llm, finalize, toolContext } = prepared
  yield { type: 'meta', conversationId, messageId, citations, model: llm.model }
  const history = [...llmMessages]
  const actions: Action[] = []
  let answer = ''
  let inputTokens = 0
  let outputTokens = 0
  let usageEstimated = false
  let completed = false
  let started = false
  let active: LLMStream | undefined
  let finishReason: FinishReason = 'other'
  let roundInputEstimate = 0
  let currentText = ''
  let toolCount = 0
  let toolResultBudget = 24_000
  let firstRound = 0
  let lease: Awaited<ReturnType<typeof claimToolRequest>> | undefined
  const checkAbort = () => { if (opts.signal?.aborted) throw new Error('Request cancelled') }
  const addCitations = (sources?: Citation[]) => {
    for (const citation of sources ?? []) if (!citations.some(c => c.chunkId === citation.chunkId)) citations.push(citation)
  }
  const fitToolResult = (result: { content: string; action: Action }) => {
    const content = result.content.length <= toolResultBudget ? result.content : JSON.stringify({ ok: result.action.status === 'ok', summary: result.action.summary, note: 'Result omitted because this turn reached its context budget. Ask a narrower question.' })
    toolResultBudget = Math.max(0, toolResultBudget - content.length)
    return content
  }

  try {
    if (toolContext) {
      lease = await claimToolRequest(toolContext)
      const saved = await loadToolJournal(toolContext)
      for (const round of [...new Set(saved.map(r => r.round))]) {
        const rows = saved.filter(r => r.round === round)
        history.push({ role: 'assistant', content: rows[0]!.assistant_text, toolCalls: rows.map(r => ({ id: r.call_id, name: r.name, arguments: r.arguments })) })
        for (const row of rows) {
          checkAbort()
          await lease.assert()
          const result = await runJournaledTool(toolContext, row)
          addCitations(result.citations)
          actions.push(result.action)
          history.push({ role: 'tool', toolCallId: row.call_id, content: fitToolResult(result) })
          toolCount++
        }
        firstRound = round + 1
      }
    }
    for (let round = firstRound; round <= env.AGENT_MAX_TOOL_ROUNDS; round++) {
      checkAbort()
      // Once the budget is used, request a final answer with no more tools.
      const tools = toolContext && round < env.AGENT_MAX_TOOL_ROUNDS && toolCount < 12 ? BASIC_TOOLS : undefined
      const callOpts = { config: llm, system, messages: history, tools, maxTokens: opts.maxTokens, temperature: opts.temperature, signal: opts.signal }
      let response: StreamDone & { text?: string }
      currentText = ''
      started = true
      roundInputEstimate = estimateTokens(system + JSON.stringify(history) + JSON.stringify(tools ?? []))
      if (streaming) {
        active = streamText(callOpts)
        try {
          for await (const token of active.tokens) {
            currentText += token
            answer += token
            yield { type: 'token', text: token }
          }
          response = await active.done
        } catch (error) {
          throw error
        }
      } else {
        const result = await complete(callOpts)
        currentText = result.text
        answer += currentText
        response = { ...result, completed: true }
      }
      inputTokens += response.inputTokens
      outputTokens += response.outputTokens
      usageEstimated ||= response.usageEstimated ?? false
      active = undefined
      started = false
      finishReason = response.finishReason
      const calls = response.toolCalls ?? []
      if (!calls.length) {
        completed = finishReason === 'stop' && response.completed !== false
        break
      }
      if (!toolContext || !tools || calls.length + toolCount > 12) {
        throw new ChatError('Agent exceeded its tool budget', 422)
      }
      if (finishReason !== 'tool_use' || response.completed === false) throw new Error('Incomplete tool request')
      if (calls.some(c => typeof c.id !== 'string' || !c.id || c.id.length > 200 || typeof c.name !== 'string' || c.name.length > 100 || typeof c.arguments !== 'string' || c.arguments.length > 16_000)) throw new Error('Invalid or oversized tool request')
      const rows = await saveToolRound(toolContext, round, toolCount, currentText, calls)
      history.push({ role: 'assistant', content: currentText, toolCalls: calls })
      for (const row of rows) {
        checkAbort()
        await lease!.assert()
        const result = await runJournaledTool(toolContext, row)
        addCitations(result.citations)
        actions.push(result.action)
        const content = fitToolResult(result)
        history.push({ role: 'tool', content, toolCallId: row.call_id })
        toolCount++
      }
      if (currentText) {
        answer += '\n\n'
        if (streaming) yield { type: 'token', text: '\n\n' }
      }
    }
  } finally {
    // Returning an async generator early closes its nested iterator first. The
    // provider's finally stores its best available usage in this snapshot.
    if (started) {
      active?.cancel?.()
      const partial = active?.snapshot?.()
      inputTokens += partial?.inputTokens ?? roundInputEstimate
      outputTokens += partial?.outputTokens ?? estimateTokens(currentText)
      usageEstimated ||= partial?.usageEstimated ?? true
    }
    try { await finalize(answer, inputTokens, outputTokens, { completed, actions, usageEstimated }) }
    finally { await lease?.release() }
  }

  yield { type: 'done', result: {
    conversationId, messageId, answer, citations, model: llm.model,
    usage: { inputTokens, outputTokens }, finishReason, actions, usageEstimated,
  } }
}

/** Convenience: prepare + run in one call (native non-streaming path). */
export async function runChatTurn(input: ChatTurnInput): Promise<ChatResult> {
  const prepared = await prepareChatTurn(input)
  return runPrepared(prepared, { maxTokens: input.maxTokens, temperature: input.temperature })
}

/** Convenience: prepare + stream in one call. */
export async function* streamChatTurn(input: ChatTurnInput): AsyncGenerator<ChatStreamEvent> {
  const prepared = await prepareChatTurn(input)
  yield* streamPrepared(prepared, { maxTokens: input.maxTokens, temperature: input.temperature })
}

async function loadHistory(conversationId: string): Promise<ChatMessage[]> {
  const rows = await db
    .select({ role: messages.role, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.completed, true)))
    .orderBy(desc(messages.createdAt))
    .limit(HISTORY_MESSAGES)
  return rows
    .reverse()
    .map((r) => ({ role: r.role === 'assistant' ? 'assistant' : 'user', content: r.content }))
}

/**
 * Keep the most recent history messages that fit within a character budget
 * (walking backward from the latest). Guards the context window regardless of
 * whether history came from the DB or a client-supplied OpenAI `messages` array.
 */
export function budgetHistory(history: ChatMessage[], budget: number): ChatMessage[] {
  const kept: ChatMessage[] = []
  let remaining = budget
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!
    const cost = msg.content.length
    if (cost > remaining) break
    remaining -= cost
    kept.push(msg)
  }
  return kept.reverse()
}
