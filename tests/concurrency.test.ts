import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../src/types'
import { releaseAfterStream } from '../src/lib/stream-lifecycle'

const mocks = vi.hoisted(() => ({ rateLimit: vi.fn(async () => ({ allowed: true, remaining: 100 })) }))
vi.mock('../src/db/client', () => ({ db: {} }))
vi.mock('../src/lib/cache', () => ({ cacheGet: async () => 'stream-org', cacheSet: async () => {} }))
vi.mock('../src/lib/rate-limit', () => ({ checkRateLimit: mocks.rateLimit }))
vi.mock('../src/env', () => ({ env: { MAX_CONCURRENT_REQUESTS_PER_ORG: 1, RATE_LIMIT_PER_ORG: 100, RATE_LIMIT_WINDOW_SECONDS: 60, EMBEDDING_DIM: 8 } }))

import { orgAuth } from '../src/middleware/auth'

describe('streaming request capacity', () => {
  it('charges auth, rate limit and capacity once across overlapping mounted subrouters', async () => {
    const first = new Hono<AppEnv>().use('*', orgAuth).get('/first', c => c.json({ ok: true }))
    const second = new Hono<AppEnv>().use('*', orgAuth).get('/second', c => c.json({ ok: true }))
    const app = new Hono<AppEnv>().route('/', first).route('/', second)
    const calls = mocks.rateLimit.mock.calls.length
    const response = await app.request('/second', { headers: { authorization: 'Bearer test-key' } })
    expect(response.status).toBe(200)
    expect(mocks.rateLimit.mock.calls.length - calls).toBe(1)
  })

  it('holds the organization slot while generation is open and releases it after completion', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const app = new Hono<AppEnv>()
    app.use('*', orgAuth)
    app.get('/stream', () => new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller } }), {
      headers: { 'content-type': 'text/event-stream' },
    }))
    app.get('/check', c => c.json({ ok: true }))
    const request = (path: string) => app.request(path, { headers: { authorization: 'Bearer test-key' } })

    const response = await request('/stream')
    expect((await request('/check')).status).toBe(429)
    source.enqueue(new TextEncoder().encode('data: hello\n\n'))
    source.close()
    expect(await response.text()).toBe('data: hello\n\n')
    expect((await request('/check')).status).toBe(200)
  })

  it('releases capacity and cancels the original stream when the client disconnects', async () => {
    const cancelled = vi.fn()
    const release = vi.fn()
    const response = releaseAfterStream(new Response(new ReadableStream({ cancel: cancelled })), release)
    await response.body!.cancel('disconnected')
    expect(cancelled).toHaveBeenCalledWith('disconnected')
    expect(release).toHaveBeenCalledOnce()
  })

  it('releases capacity after a stream failure', async () => {
    const release = vi.fn()
    const response = releaseAfterStream(new Response(new ReadableStream({ start(controller) { controller.error(new Error('provider failed')) } })), release)
    await expect(response.text()).rejects.toThrow('provider failed')
    expect(release).toHaveBeenCalledOnce()
  })
})
