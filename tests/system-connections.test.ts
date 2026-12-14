import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from '../src/env'
import { systemRoute } from '../src/routes/system'

const complete = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/llm', async original => ({
  ...await original<typeof import('../src/lib/llm')>(), complete,
}))

const original = { ...env }
const path = '/admin/system/test-ai'
const headers = { 'x-admin-token': 'test-admin-token' }
const request = () => systemRoute.request(path, { method: 'POST', headers })
const fetchEmbedding = vi.fn()
const vector = [1, 0, 0, 0, 0, 0, 0, 0]

beforeEach(() => {
  Object.assign(env, {
    LLM_DEFAULT_PROVIDER: 'openai', LLM_DEFAULT_MODEL: 'test-chat',
    OPENAI_API_KEY: 'host-key', OPENAI_BASE_URL: 'https://chat.example/v1',
    EMBEDDINGS_PROVIDER: 'openai', EMBEDDINGS_MODEL: 'test-vector',
    EMBEDDINGS_API_KEY: 'embedding-key', EMBEDDINGS_BASE_URL: 'https://embeddings.example/v1',
  })
  complete.mockResolvedValue({ text: 'OK' })
  fetchEmbedding.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: vector }] }))
  vi.stubGlobal('fetch', fetchEmbedding)
})
afterEach(() => {
  Object.assign(env, original)
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.useRealTimers()
})

describe('system AI connection tests', () => {
  it('shows only model metadata to administrators without contacting providers', async () => {
    const url = '/admin/system/ai'
    expect((await systemRoute.request(url)).status).toBe(401)
    const response = await systemRoute.request(url, { headers })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      llm: { provider: 'openai', model: 'test-chat' },
      embeddings: { provider: 'openai', model: 'test-vector', dimensions: 8 },
    })
    expect(complete).not.toHaveBeenCalled()
    expect(fetchEmbedding).not.toHaveBeenCalled()
  })

  it('checks embeddings independently without generating chat completions', async () => {
    const url = '/admin/system/test-embeddings'
    expect((await systemRoute.request(url, { method: 'POST' })).status).toBe(401)
    const response = await systemRoute.request(url, { method: 'POST', headers })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({ ok: true, model: 'test-vector', dimensions: 8 })
    expect(complete).not.toHaveBeenCalled()
    expect(fetchEmbedding).toHaveBeenCalledTimes(1)
  })

  it('only runs on an authenticated admin POST', async () => {
    expect((await systemRoute.request(path, { headers })).status).toBe(404)
    expect((await systemRoute.request(path, { method: 'POST' })).status).toBe(401)
    expect((await systemRoute.request(path, { method: 'POST', headers: { authorization: 'Bearer org-key' } })).status).toBe(401)
    expect(complete).not.toHaveBeenCalled()
    expect(fetchEmbedding).not.toHaveBeenCalled()
  })

  it('tests system defaults with fixed input and reports the actual vector dimension', async () => {
    const response = await systemRoute.request(path, {
      method: 'POST', headers: { ...headers, 'x-riwaq-organization-id': 'some-org' },
      body: JSON.stringify({ text: 'private', model: 'other', baseUrl: 'https://other.example' }),
    })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({
      llm: { ok: true, model: 'test-chat', provider: 'openai', durationMs: expect.any(Number) },
      embeddings: { ok: true, model: 'test-vector', dimensions: 8 },
    })
    expect(complete.mock.calls[0][0].config).toMatchObject({ apiKey: 'host-key', baseURL: env.OPENAI_BASE_URL, model: 'test-chat' })
    expect(fetchEmbedding.mock.calls[0][0]).toBe('https://embeddings.example/v1/embeddings')
    expect(JSON.stringify([complete.mock.calls, fetchEmbedding.mock.calls])).not.toContain('private')
    expect(JSON.stringify(result)).not.toMatch(/host-key|embedding-key|https:|OK/)
  })

  it('still runs embeddings when the default LLM key is missing', async () => {
    env.LLM_DEFAULT_PROVIDER = 'anthropic'
    env.ANTHROPIC_API_KEY = ''
    const result = await (await request()).json()
    expect(result.llm).toMatchObject({ ok: false, error: expect.stringContaining('ANTHROPIC_API_KEY') })
    expect(complete).not.toHaveBeenCalled()
    expect(result.embeddings.ok).toBe(true)
  })

  it('keeps the chat result when the embedding key is missing', async () => {
    env.EMBEDDINGS_API_KEY = ''
    const result = await (await request()).json()
    expect(result.llm.ok).toBe(true)
    expect(result.embeddings).toMatchObject({ ok: false, error: expect.stringContaining('EMBEDDINGS_API_KEY') })
    expect(fetchEmbedding).not.toHaveBeenCalled()
  })

  it('rejects blank text and vectors of the wrong size', async () => {
    complete.mockResolvedValue({ text: '   ' })
    fetchEmbedding.mockResolvedValue(Response.json({ data: [{ embedding: [1] }] }))
    const result = await (await request()).json()
    expect(result.llm.ok).toBe(false)
    expect(result.embeddings).toMatchObject({ ok: false, error: expect.stringContaining('EMBEDDING_DIM') })
  })

  it('rejects a vector with no usable signal', async () => {
    fetchEmbedding.mockResolvedValue(Response.json({ data: [{ embedding: Array(8).fill(0) }] }))
    expect((await (await request()).json()).embeddings.ok).toBe(false)
  })

  it('keeps provider bodies and exception text private', async () => {
    complete.mockRejectedValue(Object.assign(new Error('private key'), { status: 401 }))
    fetchEmbedding.mockResolvedValue(new Response('private key', { status: 429 }))
    const result = await (await request()).json()
    expect(result.llm.error).toContain('Access denied')
    expect(result.embeddings.error).toContain('limit')
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it('returns the working result if a provider hangs', async () => {
    vi.useFakeTimers()
    complete.mockImplementation(() => new Promise(() => {}))
    const pending = request()
    await vi.advanceTimersByTimeAsync(30_001)
    const result = await (await pending).json()
    expect(result.llm.error).toContain('timed out')
    expect(result.embeddings.ok).toBe(true)
    expect(complete.mock.calls[0][0].signal.aborted).toBe(true)
  })
})
