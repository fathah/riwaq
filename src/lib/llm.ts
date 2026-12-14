import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { createHash } from 'node:crypto'
import { env } from '../env'
import { guardedFetch } from './guarded-fetch'

// Cache key that doesn't retain the raw credential as a plaintext map key.
const cacheKey = (cfg: { baseURL?: string; apiKey: string; guardEgress?: boolean }) =>
  createHash('sha256').update(JSON.stringify([cfg.baseURL ?? '', cfg.apiKey, !!cfg.guardEgress])).digest('hex')

type CachedClient<T> = { client: T; touchedAt: number }

function getCachedClient<T>(cache: Map<string, CachedClient<T>>, key: string): T | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.touchedAt > env.LLM_CLIENT_CACHE_TTL_SECONDS * 1000) {
    cache.delete(key)
    return undefined
  }
  entry.touchedAt = Date.now()
  return entry.client
}

function cacheClient<T>(cache: Map<string, CachedClient<T>>, key: string, client: T): void {
  const now = Date.now()
  for (const [cachedKey, entry] of cache) {
    if (now - entry.touchedAt > env.LLM_CLIENT_CACHE_TTL_SECONDS * 1000) cache.delete(cachedKey)
  }
  while (cache.size >= env.LLM_CLIENT_CACHE_MAX) {
    let oldestKey: string | undefined
    let oldest = Infinity
    for (const [cachedKey, entry] of cache) {
      if (entry.touchedAt < oldest) {
        oldest = entry.touchedAt
        oldestKey = cachedKey
      }
    }
    if (!oldestKey) break
    cache.delete(oldestKey)
  }
  cache.set(key, { client, touchedAt: now })
}

// Two inference backends behind one interface. `openai` targets ANY
// OpenAI-compatible endpoint (OpenAI, OpenRouter, Groq, Together, Ollama, vLLM,
// LM Studio…) via its baseURL; `anthropic` uses the native Claude API.
export type Provider = 'anthropic' | 'openai'

export type ToolCall = { id: string; name: string; arguments: string }
export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> }
export type ChatMessage = {
  role: 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: ToolCall[]
  toolCallId?: string
}
export type Usage = { inputTokens: number; outputTokens: number }

// Normalized across providers so the output contract never depends on the backend.
export type FinishReason = 'stop' | 'length' | 'tool_use' | 'content_filter' | 'other'
export type LLMResult = { text: string; finishReason: FinishReason; toolCalls?: ToolCall[]; usageEstimated?: boolean } & Usage

function normalizeAnthropicStop(reason: string | null): FinishReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool_use'
    default:
      return reason ? 'other' : 'stop'
  }
}

function normalizeOpenAIFinish(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'stop':
      return 'stop'
    case 'length':
      return 'length'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'content_filter':
      return 'content_filter'
    default:
      return 'other'
  }
}

// Fully-resolved LLM config for a single call (agent → org → .env already merged).
export type LlmConfig = {
  provider: Provider
  model: string
  apiKey: string
  baseURL?: string // OpenAI-compatible endpoint; optional for anthropic
  // True when baseURL is TENANT-supplied (org override) rather than operator env.
  // Only then do we route egress through the SSRF-guarded fetch.
  guardEgress?: boolean
}

// Sensible cheap default model per provider when nothing else specifies one.
export const DEFAULT_MODEL: Record<Provider, string> = {
  anthropic: 'claude-haiku-4-5-20251001',
  openai: 'gpt-4o-mini',
}

// Clients are cached by (baseURL, apiKey) so per-org credentials don't rebuild a
// client on every call, while still isolating one org's endpoint from another's.
const anthropicCache = new Map<string, CachedClient<Anthropic>>()
const openaiCache = new Map<string, CachedClient<OpenAI>>()

/** Drop cached SDK clients after credential or endpoint rotation. */
export function clearLlmClientCache(): void {
  anthropicCache.clear()
  openaiCache.clear()
}

function anthropicClient(cfg: LlmConfig): Anthropic {
  if (!cfg.apiKey) throw new Error('No API key for the anthropic provider (set the org LLM key or ANTHROPIC_API_KEY).')
  const k = cacheKey(cfg)
  let c = getCachedClient(anthropicCache, k)
  if (!c) {
    // Route tenant-supplied endpoints through the SSRF-guarded fetch (re-validates
    // the destination + refuses redirects). The official API (no baseURL) uses the
    // SDK's own fetch.
    c = new Anthropic({
      apiKey: cfg.apiKey,
      timeout: 30_000,
      maxRetries: 1,
      ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
      ...(cfg.baseURL && cfg.guardEgress ? { fetch: guardedFetch } : {}),
    })
    cacheClient(anthropicCache, k, c)
  }
  return c
}

function openaiClient(cfg: LlmConfig): OpenAI {
  if (!cfg.apiKey) throw new Error('No API key for the openai provider (set the org LLM key or OPENAI_API_KEY).')
  const k = cacheKey(cfg)
  let c = getCachedClient(openaiCache, k)
  if (!c) {
    // Tenant-supplied endpoints go through the SSRF-guarded fetch (see above).
    c = new OpenAI({
      apiKey: cfg.apiKey,
      timeout: 30_000,
      maxRetries: 1,
      ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
      ...(cfg.baseURL && cfg.guardEgress ? { fetch: guardedFetch } : {}),
    })
    cacheClient(openaiCache, k, c)
  }
  return c
}

type CallOpts = {
  config: LlmConfig
  system: string
  messages: ChatMessage[]
  maxTokens?: number
  temperature?: number
  tools?: ToolDefinition[]
  signal?: AbortSignal
}

function openaiMessages(opts: CallOpts): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return [{ role: 'system', content: opts.system }, ...opts.messages.map((m): OpenAI.Chat.Completions.ChatCompletionMessageParam => {
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId! }
    if (m.role === 'assistant') return {
      role: 'assistant', content: m.content || null,
      ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map(t => ({ id: t.id, type: 'function' as const, function: { name: t.name, arguments: t.arguments } })) } : {}),
    }
    return { role: 'user', content: m.content }
  })]
}

function anthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  return messages.map((m): Anthropic.MessageParam => {
    if (m.role === 'tool') return { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId!, content: m.content }] }
    if (m.role === 'assistant' && m.toolCalls?.length) return {
      role: 'assistant', content: [
        ...(m.content ? [{ type: 'text' as const, text: m.content }] : []),
        ...m.toolCalls.map(t => {
          let input: unknown = {}
          try { input = JSON.parse(t.arguments) } catch { /* malformed input is reported by the executor */ }
          return { type: 'tool_use' as const, id: t.id, name: t.name, input }
        }),
      ],
    }
    return { role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }
  })
}

function openaiTools(tools?: ToolDefinition[]): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
  return tools?.length ? tools.map(t => ({ type: 'function', function: t })) : undefined
}
function anthropicTools(tools?: ToolDefinition[]): Anthropic.Tool[] | undefined {
  return tools?.length ? tools.map(t => ({ name: t.name, description: t.description, input_schema: { ...t.parameters, type: 'object' as const } })) : undefined
}

// Provider usage can be absent on a disconnect or on compatible servers. Keep a
// visible estimate instead of silently charging zero. This is accounting, not a
// tokenizer: callers expose usageEstimated and should reconcile provider bills.
export function estimateTokens(text: string): number {
  return text ? Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 3)) : 0
}
function estimatedInput(opts: CallOpts): number {
  return estimateTokens(opts.system + JSON.stringify(opts.messages) + JSON.stringify(opts.tools ?? []))
}

// Providers disagree on the valid temperature range (OpenAI 0..2, Anthropic 0..1).
// Clamp to the backend's range so a spec-legal request for one provider doesn't
// 400 on the other — which would also leak which backend is in use.
function clampTemperature(provider: Provider, t: number | undefined): number | undefined {
  if (t === undefined) return undefined
  const max = provider === 'anthropic' ? 1 : 2
  return Math.min(Math.max(t, 0), max)
}

/** One-shot completion. Same shape regardless of provider. */
export async function complete(opts: CallOpts): Promise<LLMResult> {
  const { config } = opts
  const temperature = clampTemperature(config.provider, opts.temperature)
  if (config.provider === 'openai') {
    const res = await openaiClient(config).chat.completions.create({
      model: config.model,
      messages: openaiMessages(opts),
      ...(opts.tools?.length ? { tools: openaiTools(opts.tools) } : {}),
      max_tokens: opts.maxTokens ?? 1024,
      // Some OpenAI-compatible providers default to SSE unless this is sent
      // explicitly, even for the SDK's non-streaming request path.
      stream: false,
      ...(temperature !== undefined ? { temperature } : {}),
    }, { signal: opts.signal })
    return {
      text: res.choices[0]?.message?.content ?? '',
      inputTokens: res.usage?.prompt_tokens ?? estimatedInput(opts),
      outputTokens: res.usage?.completion_tokens ?? estimateTokens(JSON.stringify(res.choices[0]?.message ?? '')),
      usageEstimated: !res.usage,
      toolCalls: res.choices[0]?.message?.tool_calls?.flatMap(t => 'function' in t ? [{ id: t.id, name: t.function.name, arguments: t.function.arguments }] : []),
      finishReason: normalizeOpenAIFinish(res.choices[0]?.finish_reason),
    }
  }

  const res = await anthropicClient(config).messages.create({
    model: config.model,
    system: opts.system,
    max_tokens: opts.maxTokens ?? 1024,
    messages: anthropicMessages(opts.messages),
    ...(opts.tools?.length ? { tools: anthropicTools(opts.tools) } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  }, { signal: opts.signal })
  const text = res.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
  return {
    text,
    inputTokens: res.usage.input_tokens,
    outputTokens: res.usage.output_tokens,
    finishReason: normalizeAnthropicStop(res.stop_reason),
    toolCalls: res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use').map(t => ({ id: t.id, name: t.name, arguments: JSON.stringify(t.input) })),
  }
}

// A snapshot is always available, including after cancellation. `done` settles in
// finally, even when a consumer returns early or a provider errors.
export type StreamDone = Usage & { finishReason: FinishReason; toolCalls?: ToolCall[]; usageEstimated?: boolean; completed?: boolean }
export type LLMStream = {
  tokens: AsyncGenerator<string>
  done: Promise<StreamDone>
  snapshot?: () => StreamDone
  cancel?: () => void
}

export function streamText(opts: CallOpts): LLMStream {
  return opts.config.provider === 'openai' ? openaiStream(opts) : anthropicStream(opts)
}

function streamState(opts: CallOpts) {
  let resolve!: (d: StreamDone) => void
  const done = new Promise<StreamDone>(r => { resolve = r })
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (opts.signal?.aborted) abort()
  opts.signal?.addEventListener('abort', abort, { once: true })
  const state: StreamDone = { inputTokens: estimatedInput(opts), outputTokens: 0, finishReason: 'other', usageEstimated: true, completed: false }
  const snapshot = () => ({ ...state, toolCalls: state.toolCalls?.map(t => ({ ...t })) })
  const finish = () => {
    opts.signal?.removeEventListener('abort', abort)
    resolve(snapshot())
  }
  return { state, snapshot, controller, cancel: abort, done, finish }
}

function anthropicStream(opts: CallOpts): LLMStream {
  const shared = streamState(opts)
  const { state, controller } = shared
  async function* tokens(): AsyncGenerator<string> {
    let text = ''
    const partialCalls = new Map<number, ToolCall>()
    let inputReported = false
    let outputReported = false
    try {
      const temperature = clampTemperature('anthropic', opts.temperature)
      const s = anthropicClient(opts.config).messages.stream({
        model: opts.config.model,
        system: opts.system,
        max_tokens: opts.maxTokens ?? 1024,
        messages: anthropicMessages(opts.messages),
        ...(opts.tools?.length ? { tools: anthropicTools(opts.tools) } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
      }, { signal: controller.signal })
      for await (const event of s) {
        if (event.type === 'message_start') {
          state.inputTokens = event.message.usage.input_tokens
          inputReported = true
        }
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          partialCalls.set(event.index, { id: event.content_block.id, name: event.content_block.name, arguments: '' })
        }
        if (event.type === 'content_block_delta') {
          if (event.delta.type === 'input_json_delta') {
            const call = partialCalls.get(event.index)
            if (call) {
              call.arguments += event.delta.partial_json
              if (call.arguments.length > 16_000) throw new Error('Tool arguments exceed limit')
            }
          }
          if (event.delta.type === 'text_delta') {
            text += event.delta.text
            state.outputTokens = estimateTokens(text + JSON.stringify([...partialCalls.values()]))
            yield event.delta.text
          }
        }
        if (event.type === 'message_delta') {
          state.outputTokens = event.usage.output_tokens
          outputReported = true
          state.finishReason = normalizeAnthropicStop(event.delta.stop_reason)
        }
      }
      const final = await s.finalMessage()
      state.inputTokens = final.usage.input_tokens
      state.outputTokens = final.usage.output_tokens
      state.finishReason = normalizeAnthropicStop(final.stop_reason)
      state.toolCalls = final.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
        .map(t => ({ id: t.id, name: t.name, arguments: JSON.stringify(t.input) }))
      state.usageEstimated = false
      state.completed = true
    } finally {
      if (!state.completed) {
        if (!outputReported) state.outputTokens = estimateTokens(text + [...partialCalls.values()].map(t => t.arguments).join(''))
        state.usageEstimated = !(inputReported && outputReported)
        controller.abort()
      }
      shared.finish()
    }
  }
  return { tokens: tokens(), done: shared.done, snapshot: shared.snapshot, cancel: shared.cancel }
}

function openaiStream(opts: CallOpts): LLMStream {
  const shared = streamState(opts)
  const { state, controller } = shared
  async function* tokens(): AsyncGenerator<string> {
    let text = ''
    const calls = new Map<number, ToolCall>()
    let reported = false
    try {
      const temperature = clampTemperature('openai', opts.temperature)
      const stream = await openaiClient(opts.config).chat.completions.create({
        model: opts.config.model,
        messages: openaiMessages(opts),
        max_tokens: opts.maxTokens ?? 1024,
        ...(opts.tools?.length ? { tools: openaiTools(opts.tools) } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        stream: true,
        stream_options: { include_usage: true },
      }, { signal: controller.signal })
      for await (const chunk of stream) {
        for (const t of chunk.choices[0]?.delta?.tool_calls ?? []) {
          const current = calls.get(t.index) ?? { id: '', name: '', arguments: '' }
          if (t.id) current.id = t.id
          if (t.function?.name) current.name += t.function.name
          if (t.function?.arguments) current.arguments += t.function.arguments
          if (current.arguments.length > 16_000 || current.name.length > 100 || calls.size > 12) throw new Error('Tool arguments exceed limit')
          calls.set(t.index, current)
        }
        const delta = chunk.choices[0]?.delta?.content
        if (delta) text += delta
        if (!reported) state.outputTokens = estimateTokens(text + [...calls.values()].map(t => t.arguments).join(''))
        const fr = chunk.choices[0]?.finish_reason
        if (fr) state.finishReason = normalizeOpenAIFinish(fr)
        if (chunk.usage) {
          state.inputTokens = chunk.usage.prompt_tokens
          state.outputTokens = chunk.usage.completion_tokens
          state.usageEstimated = false
          reported = true
        }
        if (delta) yield delta
      }
      state.toolCalls = [...calls.values()]
      state.completed = state.finishReason !== 'other'
    } finally {
      if (!state.completed) controller.abort()
      shared.finish()
    }
  }
  return { tokens: tokens(), done: shared.done, snapshot: shared.snapshot, cancel: shared.cancel }
}
