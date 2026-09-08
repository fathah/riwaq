import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocked = vi.hoisted(() => ({ openai: vi.fn(), anthropic: vi.fn(), anthropicStream: vi.fn() }))
vi.mock('openai', () => ({ default: class { chat = { completions: { create: mocked.openai } } } }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create: mocked.anthropic, stream: mocked.anthropicStream } } }))
const { complete, streamText, clearLlmClientCache } = await import('../src/lib/llm')
const tool = { name: 'current_time', description: 'Read time', parameters: { type: 'object', properties: {}, additionalProperties: false } }
const history = [
  { role: 'user' as const, content: 'What time is it?' },
  { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'current_time', arguments: '{}' }] },
  { role: 'tool' as const, content: '{"utc":"2026-09-08T10:00:00Z"}', toolCallId: 'c1' },
]
beforeEach(() => { vi.clearAllMocks(); clearLlmClientCache() })

describe('provider tool compatibility', () => {
  it('maps OpenAI calls/results and retains native tool calls', async () => {
    mocked.openai.mockResolvedValueOnce({ choices: [{ message: { content: null, tool_calls: [{ id: 'c2', function: { name: 'current_time', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 3 } })
    const result = await complete({ config: { provider: 'openai', apiKey: 'fake', model: 'test' }, system: 'system', messages: history, tools: [tool] })
    expect(result.toolCalls).toEqual([{ id: 'c2', name: 'current_time', arguments: '{}' }])
    expect(result.finishReason).toBe('tool_use')
    const request = mocked.openai.mock.calls[0]![0]
    expect(request.messages.at(-1)).toEqual({ role: 'tool', content: history[2]!.content, tool_call_id: 'c1' })
    expect(request.tools[0]).toMatchObject({ type: 'function', function: { name: 'current_time' } })
  })

  it('maps Anthropic tool_use and tool_result blocks without inventing text', async () => {
    mocked.anthropic.mockResolvedValueOnce({ content: [{ type: 'tool_use', id: 'c2', name: 'current_time', input: {} }], usage: { input_tokens: 20, output_tokens: 3 }, stop_reason: 'tool_use' })
    const result = await complete({ config: { provider: 'anthropic', apiKey: 'fake', model: 'test' }, system: 'system', messages: history, tools: [tool] })
    expect(result.toolCalls).toEqual([{ id: 'c2', name: 'current_time', arguments: '{}' }])
    const request = mocked.anthropic.mock.calls[0]![0]
    expect(request.messages[1].content).toEqual([{ type: 'tool_use', id: 'c1', name: 'current_time', input: {} }])
    expect(request.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1' })
  })

  it('marks unreported OpenAI usage as estimated and unknown finishes as incomplete', async () => {
    mocked.openai.mockResolvedValueOnce({ choices: [{ message: { content: 'hello' }, finish_reason: null }] })
    const result = await complete({ config: { provider: 'openai', apiKey: 'fake', model: 'test' }, system: 'system', messages: [{ role: 'user', content: 'hello' }] })
    expect(result).toMatchObject({ finishReason: 'other', usageEstimated: true })
    expect(result.inputTokens).toBeGreaterThan(0)
    expect(result.outputTokens).toBeGreaterThan(0)
  })

  it('assembles fragmented OpenAI streaming arguments and settles usage', async () => {
    mocked.openai.mockResolvedValueOnce((async function* () {
      yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'current_time', arguments: '{' } }] } }] }
      yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] }, finish_reason: 'tool_calls' }] }
      yield { choices: [], usage: { prompt_tokens: 15, completion_tokens: 4 } }
    })())
    const stream = streamText({ config: { provider: 'openai', apiKey: 'fake', model: 'test' }, system: 'system', messages: [], tools: [tool] })
    for await (const token of stream.tokens) { expect(token).toBeUndefined() }
    expect(await stream.done).toMatchObject({ inputTokens: 15, outputTokens: 4, completed: true, usageEstimated: false, toolCalls: [{ id: 'c1', name: 'current_time', arguments: '{}' }] })
  })

  it('settles partial usage on OpenAI consumer cancellation', async () => {
    mocked.openai.mockResolvedValueOnce((async function* () { yield { choices: [{ delta: { content: 'hello' } }] }; yield { choices: [{ delta: { content: ' world' } }] } })())
    const stream = streamText({ config: { provider: 'openai', apiKey: 'fake', model: 'test' }, system: 'system', messages: [{ role: 'user', content: 'hi' }] })
    await stream.tokens.next()
    await stream.tokens.return(undefined)
    const usage = await stream.done
    expect(usage.completed).toBe(false)
    expect(usage.inputTokens).toBeGreaterThan(0)
    expect(usage.outputTokens).toBeGreaterThan(0)
    expect(usage.usageEstimated).toBe(true)
  })

  it('settles done even when a provider throws midstream', async () => {
    mocked.openai.mockResolvedValueOnce((async function* () { yield { choices: [{ delta: { content: 'hello' } }] }; throw new Error('network interrupted') })())
    const stream = streamText({ config: { provider: 'openai', apiKey: 'fake', model: 'test' }, system: 'system', messages: [] })
    await stream.tokens.next()
    await expect(stream.tokens.next()).rejects.toThrow('network interrupted')
    expect(await stream.done).toMatchObject({ completed: false, usageEstimated: true })
  })

  it('does not treat clean EOF of partial tool calls as a completed tool request', async () => {
    mocked.openai.mockResolvedValueOnce((async function* () {
      yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'current_time', arguments: '{}' } }] } }] }
    })())
    const stream = streamText({ config: { provider: 'openai', apiKey: 'fake', model: 'test' }, system: 'system', messages: [], tools: [tool] })
    for await (const _token of stream.tokens) { /* only tool deltas */ }
    expect(await stream.done).toMatchObject({ completed: false, finishReason: 'other' })
  })

  it('preserves Anthropic input usage and estimates partial output on cancellation', async () => {
    mocked.anthropicStream.mockReturnValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', message: { usage: { input_tokens: 123 } } }
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial answer' } }
      },
      finalMessage: vi.fn(),
    })
    const stream = streamText({ config: { provider: 'anthropic', apiKey: 'fake', model: 'test' }, system: 'system', messages: [] })
    await stream.tokens.next()
    await stream.tokens.return(undefined)
    const usage = await stream.done
    expect(usage).toMatchObject({ inputTokens: 123, completed: false, usageEstimated: true })
    expect(usage.outputTokens).toBeGreaterThan(0)
  })
})
