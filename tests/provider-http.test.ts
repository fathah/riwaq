import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLlmClientCache, complete, streamText, type LlmConfig, type Provider } from '../src/lib/llm'

type Handler = (request: { path: string; body: any; headers: IncomingMessage['headers'] }, response: ServerResponse) => void | Promise<void>
const handlers: Handler[] = []
const requests: Parameters<Handler>[0][] = []
const openResponses = new Set<ServerResponse>()
let origin = ''
const server = createServer(async (request, response) => {
  openResponses.add(response)
  response.on('close', () => openResponses.delete(response))
  try {
    const buffers: Buffer[] = []
    for await (const part of request) buffers.push(Buffer.from(part))
    const captured = { path: request.url!, body: JSON.parse(Buffer.concat(buffers).toString('utf8')), headers: request.headers }
    requests.push(captured)
    const handler = handlers.shift()
    if (!handler) { response.writeHead(500).end('Unexpected fixture request'); return }
    await handler(captured, response)
  } catch { if (!response.destroyed) response.writeHead(500).end('Fixture failure') }
})
const tool = { name: 'lookup', description: 'Read an account', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } }
const history = [
  { role: 'user' as const, content: 'Read account 42' },
  { role: 'assistant' as const, content: '', toolCalls: [{ id: 'prior', name: 'lookup', arguments: '{"id":"42"}' }] },
  { role: 'tool' as const, toolCallId: 'prior', content: '{"balance":25}' },
]
const config = (provider: Provider): LlmConfig => ({ provider, model: 'fixture-model', apiKey: 'fixture-dummy-key',
  baseURL: provider === 'openai' ? `${origin}/v1` : origin, guardEgress: false })
function json(response: ServerResponse, value: unknown, status = 200) { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
function event(response: ServerResponse, provider: Provider, value: Record<string, any>) {
  const frame = `${provider === 'anthropic' ? `event: ${value.type}\n` : ''}data: ${JSON.stringify(value)}\n\n`
  // Actual TCP writes deliberately split an SSE frame across byte boundaries.
  response.write(frame.slice(0, 11)); response.write(frame.slice(11))
}
const openaiDelta = (delta: unknown, finish: string | null = null) => ({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finish }] })
function beginAnthropic(response: ServerResponse) {
  event(response, 'anthropic', { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model',
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 31, output_tokens: 0 } } })
  event(response, 'anthropic', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
}
function firstToken(response: ServerResponse, provider: Provider) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  if (provider === 'anthropic') beginAnthropic(response)
  event(response, provider, provider === 'openai' ? openaiDelta({ role: 'assistant', content: 'Checking ' })
    : { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking ' } })
}

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
beforeEach(() => { handlers.length = 0; requests.length = 0; clearLlmClientCache() })
afterEach(() => { for (const response of openResponses) response.destroy(); clearLlmClientCache() })
afterAll(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })

describe('installed provider SDK HTTP compatibility', () => {
  it('serializes OpenAI 7 tool calls/results and reads a real SDK JSON response', async () => {
    handlers.push((request, response) => json(response, { id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model: 'fixture-model',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'next', type: 'function', function: { name: 'lookup', arguments: '{"id":"42"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 31, completion_tokens: 9, total_tokens: 40 } }))
    const result = await complete({ config: config('openai'), system: 'Fixture system', messages: history, tools: [tool] })
    expect(result).toMatchObject({ inputTokens: 31, outputTokens: 9, finishReason: 'tool_use', toolCalls: [{ id: 'next', name: 'lookup', arguments: '{"id":"42"}' }] })
    expect(requests[0]!.path).toBe('/v1/chat/completions')
    expect(requests[0]!.headers.authorization).toBe('Bearer fixture-dummy-key')
    expect(requests[0]!.body.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'prior', content: '{"balance":25}' })
    expect(requests[0]!.body.tools[0]).toMatchObject({ type: 'function', function: { name: 'lookup' } })
    expect(requests[0]!.body.stream).toBe(false)
  })

  it('serializes Anthropic tool_use/tool_result and reads the actual SDK JSON response', async () => {
    handlers.push((request, response) => json(response, { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'tool_use', id: 'next', name: 'lookup', input: { id: '42' } }], stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 31, output_tokens: 9 } }))
    const result = await complete({ config: config('anthropic'), system: 'Fixture system', messages: history, tools: [tool] })
    expect(result).toMatchObject({ inputTokens: 31, outputTokens: 9, finishReason: 'tool_use', toolCalls: [{ id: 'next', name: 'lookup', arguments: '{"id":"42"}' }] })
    expect(requests[0]!.path).toBe('/v1/messages')
    expect(requests[0]!.headers['x-api-key']).toBe('fixture-dummy-key')
    expect(requests[0]!.body.messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'prior', content: '{"balance":25}' }] })
    expect(requests[0]!.body.tools[0]).toMatchObject({ name: 'lookup', input_schema: { type: 'object' } })
  })

  it('assembles OpenAI SSE tool argument fragments and reported usage through the real parser', async () => {
    handlers.push((request, response) => {
      firstToken(response, 'openai')
      event(response, 'openai', openaiDelta({ tool_calls: [{ index: 0, id: 'next', type: 'function', function: { name: 'lookup', arguments: '{"id":' } }] }))
      event(response, 'openai', openaiDelta({ tool_calls: [{ index: 0, function: { arguments: '"42"}' } }] }))
      event(response, 'openai', openaiDelta({}, 'tool_calls'))
      event(response, 'openai', { id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [], usage: { prompt_tokens: 31, completion_tokens: 9, total_tokens: 40 } })
      response.end('data: [DONE]\n\n')
    })
    const stream = streamText({ config: config('openai'), system: 'Fixture system', messages: history, tools: [tool] })
    const tokens: string[] = []
    for await (const token of stream.tokens) tokens.push(token)
    expect(tokens.join('')).toBe('Checking ')
    expect(await stream.done).toMatchObject({ completed: true, finishReason: 'tool_use', usageEstimated: false, inputTokens: 31, outputTokens: 9, toolCalls: [{ id: 'next', name: 'lookup', arguments: '{"id":"42"}' }] })
    expect(requests[0]!.body.stream_options).toEqual({ include_usage: true })
  })

  it('assembles Anthropic SSE JSON fragments and final usage through the real message stream', async () => {
    handlers.push((request, response) => {
      firstToken(response, 'anthropic')
      event(response, 'anthropic', { type: 'content_block_stop', index: 0 })
      event(response, 'anthropic', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'next', name: 'lookup', input: {} } })
      event(response, 'anthropic', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"id":' } })
      event(response, 'anthropic', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"42"}' } })
      event(response, 'anthropic', { type: 'content_block_stop', index: 1 })
      event(response, 'anthropic', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } })
      event(response, 'anthropic', { type: 'message_stop' })
      response.end()
    })
    const stream = streamText({ config: config('anthropic'), system: 'Fixture system', messages: history, tools: [tool] })
    const tokens: string[] = []
    for await (const token of stream.tokens) tokens.push(token)
    expect(tokens.join('')).toBe('Checking ')
    expect(await stream.done).toMatchObject({ completed: true, finishReason: 'tool_use', usageEstimated: false, inputTokens: 31, outputTokens: 9, toolCalls: [{ id: 'next', name: 'lookup', arguments: '{"id":"42"}' }] })
  })

  for (const provider of ['openai', 'anthropic'] as const) {
    it(`cancels an actual ${provider} HTTP stream and retains partial usage`, async () => {
      let disconnected = false
      handlers.push((request, response) => { response.on('close', () => { disconnected = true }); firstToken(response, provider) })
      const stream = streamText({ config: config(provider), system: 'Fixture system', messages: history })
      expect((await stream.tokens.next()).value).toBe('Checking ')
      stream.cancel!()
      // OpenAI 7 ends its iterator on abort; Anthropic reports an abort error.
      // Both must settle our shared contract as an incomplete, metered turn.
      if (provider === 'openai') expect((await stream.tokens.next()).done).toBe(true)
      else await expect(stream.tokens.next()).rejects.toThrow()
      expect(await stream.done).toMatchObject({ completed: false, usageEstimated: true })
      expect(stream.snapshot!().outputTokens).toBeGreaterThan(0)
      await vi.waitFor(() => expect(disconnected).toBe(true))
    })

    it(`settles partial usage when the ${provider} SSE parser receives an upstream error`, async () => {
      handlers.push((request, response) => {
        firstToken(response, provider)
        event(response, provider, provider === 'openai'
          ? { error: { message: 'Fixture upstream stream error', type: 'server_error', code: 'fixture_error' } }
          : { type: 'error', error: { type: 'overloaded_error', message: 'Fixture upstream stream error' } })
        response.end()
      })
      const stream = streamText({ config: config(provider), system: 'Fixture system', messages: history })
      expect((await stream.tokens.next()).value).toBe('Checking ')
      await expect(stream.tokens.next()).rejects.toThrow(/Fixture upstream stream error/)
      expect(await stream.done).toMatchObject({ completed: false, usageEstimated: true })
      expect(stream.snapshot!().outputTokens).toBeGreaterThan(0)
    })

    it(`preserves actual ${provider} HTTP authentication errors without retrying`, async () => {
      handlers.push((request, response) => json(response,
        provider === 'openai' ? { error: { message: 'Fixture auth rejection', type: 'authentication_error', code: 'fixture_key' } }
          : { type: 'error', error: { type: 'authentication_error', message: 'Fixture auth rejection' } }, 401))
      await expect(complete({ config: config(provider), system: 'Fixture system', messages: history })).rejects.toMatchObject({ status: 401 })
      expect(requests).toHaveLength(1)
    })
  }
})
