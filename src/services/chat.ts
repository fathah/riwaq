import { randomUUID, createHash } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { getDisabledCapabilities } from '../db/guards'
import { agents, conversations, messages, endUsers } from '../db/schema'
import { embedOne, EmbeddingProviderError, EmbeddingDimensionError } from '../lib/embeddings'
import { logError } from '../lib/log-error'
import { complete, streamText, estimateTokens, type ChatMessage, type FinishReason, type LlmConfig, type StreamDone, type LLMStream, type ToolCall } from '../lib/llm'
import { searchChunks } from './retrieve'
import { recallMemories, getCustomerRevision } from './memory'
import { resolveLlmConfig } from './llm-config'
import { buildSystemPrompt } from '../prompts/system'
import type { LearnPayload } from './learn'
import { toolsForContext, toolsForVisibility, type ToolContext, type Action } from './tools'
import { validTimezone } from '../lib/reminder-time'
import { claimToolRequest, loadToolJournal, saveToolRound, runJournaledTool } from './tool-journal'
import { assertChatQuota, recordChatUsage, QuotaExceededError } from './usage'
import { env } from '../env'
import { ensureEndUser } from './users'
import { routeTurn, type RoutePlan } from './router'
import { learnedCalls, privateQueryKey, successfulReadPlan } from './learned-skills'
import { getCorrection } from './corrections'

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
  requestLease?: Awaited<ReturnType<typeof claimToolRequest>>
  learnedCalls?: ToolCall[]
  routing?: RoutePlan
  finalize: (answer: string, inputTokens: number, outputTokens: number, details?: { completed: boolean; actions: Action[]; usageEstimated: boolean; calls?: ToolCall[] }) => Promise<void>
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
  // Adapter-controlled delivery context. Native API turns are private; messaging
  // adapters must explicitly mark any response delivered to multiple people.
  visibility?: 'private' | 'group'
  execution?: 'interactive' | 'scheduled'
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
  routing?: Pick<RoutePlan,'route'|'source'|'reason'> | null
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
  if (!message.trim() || message.length > 20000) throw new ChatError('message must contain 1–20000 characters',400)
  if (!endUserId.trim() || endUserId.length > 500) throw new ChatError('endUserId must contain 1–500 characters',400)
  if (input.timezone && !validTimezone(input.timezone)) throw new ChatError('Invalid IANA timezone', 400)
  try {
    await assertChatQuota(agent.orgId)
  } catch (err) {
    if (err instanceof QuotaExceededError) throw new ChatError(err.message, 429)
    throw err
  }

  // Claim externally supplied keys before writing history, changing a profile,
  // calling the router, or sending SSE headers. A conflicting request has no turn.
  if (!input.requestKey) return prepareAcceptedTurn(input)
  const visibility = input.visibility ?? 'private'
  const requestKey = visibility === 'group' ? `group:${input.requestKey}` : input.requestKey
  const requestFingerprint = createHash('sha256').update(JSON.stringify([
    message, visibility, input.execution ?? 'interactive',
    input.requestKey.startsWith('channel:') ? null : input.conversationId ?? null,
    input.historyOverride ? budgetHistory(input.historyOverride, env.HISTORY_CHAR_BUDGET) : null,
    input.maxTokens ?? null, input.temperature ?? null, visibility === 'private' ? input.timezone ?? null : null,
  ])).digest('hex')
  const requestLease = await claimToolRequest({ agentId: agent.id, endUserId, requestKey, requestFingerprint })
  try {
    const prepared = await prepareAcceptedTurn(input, { requestKey, requestFingerprint, requestLease })
    return { ...prepared, requestLease }
  } catch (error) {
    await requestLease.release()
    throw error
  }
}

async function prepareAcceptedTurn(input: ChatTurnInput, identity?: {
  requestKey: string; requestFingerprint: string; requestLease: Awaited<ReturnType<typeof claimToolRequest>>
}): Promise<PreparedTurn> {
  const { agent, endUserId, message } = input
  const visibility = input.visibility ?? 'private'
  const personal = visibility === 'private'
  const privateInteractive = personal && input.execution !== 'scheduled'
  const queryKey = privateInteractive ? privateQueryKey(message) : undefined
  // Fail before creating an empty conversation or paying for retrieval. The
  // deployment key is never forwarded to another organization's endpoint.
  const llm = await resolveLlmConfig(agent.orgId, { provider: agent.provider, model: agent.model })
  if (llm.guardEgress && !llm.apiKey) {
    throw new ChatError('The custom chat endpoint needs its own API key. In organization Settings, add a key or use the system endpoint.', 400)
  }
  // Every entrypoint converges on an organization-owned user. Native/API users
  // keep the caller-supplied stable ID; channel adapters resolve their platform
  // identity before reaching this pipeline.
  await ensureEndUser(agent.orgId, endUserId)
  const [user] = personal
    ? await db.select({ timezone: endUsers.timezone, displayName: endUsers.displayName }).from(endUsers).where(and(eq(endUsers.orgId, agent.orgId), eq(endUsers.id, endUserId))).limit(1)
    : []
  const timezone = personal ? input.timezone || user?.timezone || 'UTC' : 'UTC'
  const timezoneKnown = personal && !!(input.timezone || user?.timezone)
  const memoryRevision = personal ? await getCustomerRevision(agent.orgId, endUserId) : undefined

  // 1. Resolve or create the conversation. It must belong to this agent AND to
  // the same end user. A caller-supplied conversationId is NOT proof of identity,
  // so we compare the stored endUserId and refuse a mismatch — otherwise one user
  // could resume another user's conversation (and mis-attribute new memories).
  let conversationId = input.conversationId
  const sourceId = identity?.requestLease.sourceTurnId
  if (sourceId) {
    const [source] = await db.select({ conversationId: messages.conversationId, content: messages.content })
      .from(messages).where(and(eq(messages.id, sourceId), eq(messages.role, 'user'))).limit(1)
    if (!source || message !== source.content) throw new ChatError('Original request is no longer available', 409)
    conversationId = source.conversationId
  }
  if (conversationId) {
    const [conv] = await db
      .select({ id: conversations.id, endUserId: conversations.endUserId, visibility: conversations.visibility })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.agentId, agent.id)))
      .limit(1)
    if (!conv) throw new ChatError('conversation not found', 404)
    if (conv.endUserId !== endUserId)
      throw new ChatError('conversation does not belong to this end user', 403)
    if (conv.visibility !== visibility)
      throw new ChatError('conversation does not belong to this delivery context', 403)
  } else {
    const [conv] = await db
      .insert(conversations)
      .values({ agentId: agent.id, endUserId, visibility })
      .returning({ id: conversations.id })
    conversationId = conv!.id
  }

  const [dbHistory, disabled] = await Promise.all([
    input.historyOverride ?? loadHistory(conversationId, sourceId),
    getDisabledCapabilities({ agentId: agent.id, orgId: agent.orgId }),
  ])
  const canSearch = !disabled.has('search_knowledge')
  const canRecall = personal && !disabled.has('list_memories')
  const [routing, correction, routine] = await Promise.all([
    input.execution === 'scheduled'
      ? { route: 'action' as const, source: 'fast' as const, reason: 'scheduled workflow', query: message, usage: { inputTokens: 0, outputTokens: 0 } }
      : routeTurn({ message, history: dbHistory, llm, toolsEnabled: env.AGENT_TOOLS_ENABLED }),
    queryKey && (canSearch || canRecall) ? getCorrection(agent.id, endUserId, queryKey) : null,
    queryKey && env.AGENT_TOOLS_ENABLED && !sourceId ? learnedCalls({agentId: agent.id, endUserId}, queryKey) : [],
  ])
  const needsKnowledge = canSearch && (routing.route === 'knowledge' || correction?.source === 'knowledge'
    || ('needsKnowledge' in routing && routing.needsKnowledge === true))
  const social = routing.route === 'conversation' && routing.source === 'fast'
  const needsMemory = canRecall && (needsKnowledge || routing.route === 'memory')
  let queryEmbedding: number[] | undefined
  if (needsKnowledge || needsMemory) {
    try {
      queryEmbedding = await embedOne(correction?.source === 'knowledge' ? message : routing.query, 'query')
    } catch (error) {
      const status = error instanceof EmbeddingProviderError ? error.providerStatus : undefined
      logError('chat.embedding_failed', error, { status, agentId: agent.id })
      // Fail before storing the message. Never answer a knowledge question
      // without its grounding or silently search in a different vector space.
      if (status === 429) throw new ChatError('The embedding provider reached its rate limit or quota. Wait a moment or check the provider quota.', 503)
      if (status === 401 || status === 403) throw new ChatError('The embedding provider denied access. Check the embedding credentials.', 503)
      if (error instanceof EmbeddingDimensionError) throw new ChatError('The embedding size does not match the configured vector size.', 503)
      throw new ChatError('The embedding service is unavailable. Knowledge and memory search could not run.', 503)
    }
  }

  // 3 + 4. Retrieve knowledge + recall memory (+ history if not overridden).
  const [retrieved, memoryFacts] = await Promise.all([
    needsKnowledge ? searchChunks(agent.id, queryEmbedding!, TOP_K, { endUserId, visibility }) : Promise.resolve([]),
    canRecall && !social ? recallMemories(agent.id, endUserId, queryEmbedding) : Promise.resolve([] as string[]),
  ])
  // Bound history characters so neither long DB turns nor an arbitrarily large
  // client-supplied OpenAI history can blow the model's context window.
  const history = budgetHistory(input.historyOverride ?? dbHistory, env.HISTORY_CHAR_BUDGET)

  // 5. Compose the prompt.
  const builtins = env.AGENT_TOOLS_ENABLED
    ? toolsForVisibility(visibility, input.execution).map(tool => tool.name).filter(name => !disabled.has(name))
    : []
  const knowledgeHint = !canSearch ? 'Knowledge search is disabled.'
    : needsKnowledge ? 'Use the retrieved knowledge.'
    : builtins.includes('search_knowledge') ? 'Use search_knowledge when needed.' : ''
  const system = buildSystemPrompt({
    agentSystemPrompt: agent.systemPrompt,
    memories: canRecall && user?.displayName && !social ? [`Customer display name: ${user.displayName}`, ...memoryFacts] : memoryFacts,
    correction: correction && (correction.source === 'customer' ? canRecall :
      retrieved.some(r => r.id === correction.chunkId && r.content.includes(correction.text))) ? correction : null,
    context: retrieved.map((r) => ({ content: r.content, documentName: r.documentName, kbName: r.kbName })),
    builtins,
    timezone,
    timezoneKnown,
    visibility,
  }) + `\nTurn route: ${routing.route}. ${knowledgeHint} ${input.execution === 'scheduled' ? 'Execute the saved workflow. Do not create further schedules or mutate personal memory.' : ''}`
  const llmMessages: ChatMessage[] = [...history, { role: 'user', content: message }]

  const citations: Citation[] = retrieved.map((r) => ({
    chunkId: r.id,
    documentId: r.documentId,
    documentName: r.documentName,
    knowledgeBaseId: r.knowledgeBaseId,
    kbName: r.kbName,
    similarity: Number(r.similarity.toFixed(4)),
  }))
  // Bind keyed requests to a single user turn. Retrying must not change a
  // newer profile setting or move a confirmation into another conversation.
  const userMsg = sourceId ? { id: sourceId } : await db.transaction(async tx => {
    const [turn] = await tx.insert(messages)
      .values({ conversationId: conversationId!, role: 'user', content: message })
      .returning({ id: messages.id })
    if (identity) {
      const bound = await tx.execute(sql`UPDATE agent_tool_requests SET source_turn_id = ${turn!.id}
        WHERE agent_id = ${agent.id} AND end_user_id = ${endUserId} AND request_key = ${identity.requestKey}
        AND lease_token = ${identity.requestLease.token} AND lease_until > clock_timestamp()
        AND source_turn_id IS NULL RETURNING source_turn_id`)
      if (!bound.length) throw new ChatError('Request lease lost', 409)
    }
    if (privateInteractive && input.timezone && input.timezone !== user?.timezone) {
      await tx.update(endUsers).set({ timezone: input.timezone }).where(and(eq(endUsers.orgId, agent.orgId), eq(endUsers.id, endUserId)))
    }
    return turn!
  })

  const messageId = randomUUID()
  const finalize: PreparedTurn['finalize'] = async (answer, inputTokens, outputTokens, details) => {
    const completed = details?.completed ?? true
    const actions = details?.actions ?? []
    const searchedKnowledge = actions.some(a => a.name === 'search_knowledge' && a.status === 'ok')
    const payload: LearnPayload = {
      agentId: agent.id, orgId: agent.orgId, endUserId,
      userMessageId: userMsg.id, userMessage: message, assistantMessage: answer,
      questionEmbedding: queryEmbedding,
      topSimilarity: Math.max(0, ...citations.map(c => c.similarity)),
      provider: agent.provider, model: agent.model, timezone, memoryRevision,
      skipReminderExtraction: disabled.has('create_reminder') || !privateInteractive || !timezoneKnown || social || routing.route === 'clarify'
        || actions.some(a => a.name.includes('reminder') || a.name.includes('schedule')),
      skipMemoryExtraction: disabled.has('remember_fact') || !privateInteractive || social
        || (['action', 'clarify'].includes(routing.route) && !('customerFact' in routing && routing.customerFact))
        || actions.some(a => ['remember_fact', 'forget_memory'].includes(a.name)),
      skipTopicClassification: !needsKnowledge && !searchedKnowledge,
    }
    await db.transaction(async tx => {
      const inserted = await tx.insert(messages).values({
        id: messageId,
        conversationId: conversationId!,
        role: 'assistant',
        content: answer,
        privateQueryKey: completed ? queryKey : undefined,
        readPlan: completed && queryKey && answer.trim() ? successfulReadPlan(details?.calls ?? [], actions) : null,
        usedChunkIds: citations.map(c => c.chunkId),
        tokens: inputTokens + outputTokens,
        replyToMessageId: userMsg.id, completed, actions, usageEstimated: details?.usageEstimated ?? false,
        routing: { route: routing.route, source: routing.source, reason: routing.reason },
      }).onConflictDoNothing().returning({ id: messages.id })
      if (!inserted.length) return
      await recordChatUsage(agent.orgId, inputTokens, outputTokens, tx)
      if (completed && input.execution !== 'scheduled') await tx.execute(sql`INSERT INTO learning_jobs (message_id, payload) VALUES (${messageId}, ${JSON.stringify(payload)}::jsonb) ON CONFLICT DO NOTHING`)
    })
  }

  return { conversationId, messageId, system, llmMessages, citations, llm, finalize, routing,
    learnedCalls: routing.route === 'clarify' ? [] : routine,
    ...(env.AGENT_TOOLS_ENABLED ? { toolContext: { orgId: agent.orgId, agentId: agent.id, endUserId, conversationId,timezone, memoryRevision, visibility, execution: input.execution,userMessage:message,
      sourceTurnId: userMsg.id,
      requireMemoryId: 'memoryRequest' in routing && routing.memoryRequest === 'correct',
      requestKey: identity?.requestKey ?? (personal ? userMsg.id : `group:${userMsg.id}`),
      requestFingerprint: identity?.requestFingerprint } } : {}),
  }
}

type RunOpts = { maxTokens?: number; temperature?: number; signal?: AbortSignal }

// A read is not evidence that a requested edit happened. In particular, some
// models stop immediately after list_memories and announce a successful write.
function pendingMemoryEdit(request: RoutePlan['memoryRequest'], actions: Action[], allowed: Set<string>) {
  if (!request) return
  const tool = request === 'forget' ? 'forget_memory' : 'remember_fact'
  if (actions.some(a => a.name === tool && a.status === 'ok')) return
  if (!allowed.has(tool) || (request !== 'remember' && !allowed.has('list_memories'))) {
    const fallback = 'This agent cannot make that memory change.'
    return { instruction: fallback, fallback }
  }
  const listed = actions.some(a => a.name === 'list_memories' && a.status === 'ok')
  const instruction = request === 'remember'
    ? 'For an explicit new fact, call remember_fact before responding. For a correction, list memories and use the matching memoryId.'
    : listed
      ? `Listing is read-only. If exactly one memory matches, call ${tool} now with that memoryId. If ambiguous, ask for clarification.`
      : `First call list_memories with no arguments to inspect recent facts. Then call ${tool} with the matching memoryId only if the match is clear.`
  const fallback = request === 'forget'
    ? 'I could not confirm the deletion. Which exact saved fact should I forget?'
    : request === 'correct'
      ? 'I could not confirm the correction. Which saved fact should I replace, and with what?'
      : actions.some(a => a.name === 'remember_fact')
        ? 'I could not save that fact.'
        : 'I’ll check this in the background. I could not confirm that it was saved yet.'
  return { instruction, fallback }
}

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
  const history = [...llmMessages]
  const actions: Action[] = []
  const executedCalls: ToolCall[] = []
  let answer = ''
  let inputTokens = prepared.routing?.usage.inputTokens ?? 0
  let outputTokens = prepared.routing?.usage.outputTokens ?? 0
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
  let lease = prepared.requestLease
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
    yield { type: 'meta', conversationId, messageId, citations, model: llm.model }
    const socialOnly = prepared.routing?.route === 'conversation' && prepared.routing.source === 'fast'
    const availableTools = toolContext && !socialOnly ? await toolsForContext(toolContext) : []
    const allowed = new Set(availableTools.map(tool => tool.name))
    if (toolContext) {
      lease ??= await claimToolRequest(toolContext)
      let saved = await loadToolJournal(toolContext)
      if (!saved.length && prepared.learnedCalls?.length && prepared.learnedCalls.every(call => allowed.has(call.name))) {
        checkAbort()
        saved = await saveToolRound(toolContext, 0, 0, '', prepared.learnedCalls, lease.token)
      }
      if (saved.some(row => !allowed.has(row.name))) throw new ChatError('Saved action is not available in this conversation', 403)
      for (const round of [...new Set(saved.map(r => r.round))]) {
        const rows = saved.filter(r => r.round === round)
        history.push({ role: 'assistant', content: rows[0]!.assistant_text, toolCalls: rows.map(r => ({ id: r.call_id, name: r.name, arguments: r.arguments })) })
        for (const row of rows) {
          checkAbort()
          await lease.assert()
          const result = await runJournaledTool(toolContext, row)
          executedCalls.push({id:row.call_id, name:row.name, arguments:row.arguments})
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
      const tools = toolContext && round < env.AGENT_MAX_TOOL_ROUNDS && toolCount < 12 ? availableTools : undefined
      const pending = toolContext?.visibility === 'private'
        ? pendingMemoryEdit(prepared.routing?.memoryRequest, actions, allowed) : undefined
      const roundSystem = pending && tools ? system + '\n' + pending.instruction : system
      const callOpts = { config: llm, system: roundSystem, messages: history, tools, maxTokens: opts.maxTokens, temperature: opts.temperature, signal: opts.signal }
      let response: StreamDone & { text?: string }
      currentText = ''
      started = true
      roundInputEstimate = estimateTokens(roundSystem + JSON.stringify(history) + JSON.stringify(tools ?? []))
      if (streaming) {
        active = streamText(callOpts)
        try {
          for await (const token of active.tokens) {
            currentText += token
            if (pending) continue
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
        if (!pending) answer += currentText
        response = { ...result, completed: true }
      }
      inputTokens += response.inputTokens
      outputTokens += response.outputTokens
      usageEstimated ||= response.usageEstimated ?? false
      active = undefined
      started = false
      checkAbort()
      await lease?.assert()
      finishReason = response.finishReason
      const calls = response.toolCalls ?? []
      if (!calls.length) {
        completed = finishReason === 'stop' && response.completed !== false
        if (pending && completed) {
          answer += pending.fallback
          if (streaming) yield { type: 'token', text: pending.fallback }
        }
        break
      }
      if (!toolContext || !tools || calls.length + toolCount > 12) {
        throw new ChatError('Agent exceeded its tool budget', 422)
      }
      if (finishReason !== 'tool_use' || response.completed === false) throw new Error('Incomplete tool request')
      if (calls.some(c => typeof c.id !== 'string' || !c.id || c.id.length > 200 || typeof c.name !== 'string' || c.name.length > 100 || typeof c.arguments !== 'string' || c.arguments.length > 16_000)) throw new Error('Invalid or oversized tool request')
      if (calls.some(call => !tools.some(tool => tool.name === call.name))) throw new ChatError('Agent requested an unavailable tool', 422)
      const rows = await saveToolRound(toolContext, round, toolCount, currentText, calls, lease!.token)
      history.push({ role: 'assistant', content: currentText, toolCalls: calls })
      for (const row of rows) {
        checkAbort()
        await lease!.assert()
        const result = await runJournaledTool(toolContext, row)
        executedCalls.push({id:row.call_id, name:row.name, arguments:row.arguments})
        addCitations(result.citations)
        actions.push(result.action)
        const content = fitToolResult(result)
        history.push({ role: 'tool', content, toolCallId: row.call_id })
        toolCount++
      }
      if (currentText && !pending) {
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
    try { await finalize(answer, inputTokens, outputTokens, { completed, actions, usageEstimated, calls: executedCalls }) }
    finally { await lease?.release() }
  }

  yield { type: 'done', result: {
    conversationId, messageId, answer, citations, model: llm.model,
    usage: { inputTokens, outputTokens }, finishReason, actions, usageEstimated,
    routing: prepared.routing ? {route:prepared.routing.route,source:prepared.routing.source,reason:prepared.routing.reason} : null,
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

async function loadHistory(conversationId: string, before?: string): Promise<ChatMessage[]> {
  const rows = await db
    .select({ role: messages.role, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.completed, true),
      sql`${messages.feedback} IS DISTINCT FROM 'down'`,
      before ? sql`${messages.createdAt} < (SELECT created_at FROM messages WHERE id = ${before})` : undefined))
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
