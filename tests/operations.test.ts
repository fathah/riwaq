import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { AppEnv } from '../src/types'

let operations: typeof import('../src/middleware/operations')['operations']
let metrics: typeof import('../src/middleware/operations')['operationalMetrics']
let clock = 0
let log: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.resetModules()
  const module = await import('../src/middleware/operations')
  operations = module.operations
  metrics = module.operationalMetrics
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

function metric(name: string): number {
  const line = metrics().split('\n').find(value => value.startsWith(name + ' '))
  if (!line) throw new Error(`Missing metric ${name}`)
  return Number(line.slice(name.length + 1))
}
function app() { return new Hono<AppEnv>().use('*', operations) }

describe('HTTP operational measurements', () => {
  it('records bounded cumulative duration buckets and logs the route pattern without request data', async () => {
    const service = app().get('/users/:customerId', c => {
      clock = 250
      return c.json({ value: 'PRIVATE_BODY' })
    })
    const response = await service.request('/users/PRIVATE_CUSTOMER?token=PRIVATE_QUERY', {
      headers: { authorization: 'Bearer PRIVATE_AUTH', 'x-admin-token': 'PRIVATE_ADMIN', 'x-request-id': 'PRIVATE_REQUEST_HEADER' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('x-request-id')).toMatch(/^[a-f0-9-]{36}$/)
    expect(metric('riwaq_http_requests_total')).toBe(1)
    expect(metric('riwaq_http_requests_active')).toBe(0)
    expect(metric('riwaq_http_request_duration_seconds_count')).toBe(1)
    expect(metric('riwaq_http_request_duration_seconds_sum')).toBe(0.25)
    expect(metric('riwaq_http_request_duration_seconds_bucket{le="0.1"}')).toBe(0)
    expect(metric('riwaq_http_request_duration_seconds_bucket{le="0.25"}')).toBe(1)
    expect(metric('riwaq_http_request_duration_seconds_bucket{le="+Inf"}')).toBe(1)
    expect(log).toHaveBeenCalledOnce()
    const event = JSON.parse(log.mock.calls[0]![0])
    expect(event).toMatchObject({ path: '/users/:customerId', method: 'GET', status: 200, outcome: 'complete', durationMs: 250 })
    expect(event.requestId).toBe(response.headers.get('x-request-id'))
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_/)
    expect(metrics()).not.toMatch(/PRIVATE_|customerId|\/users|method=|path=/)
  })

  it('counts handled server failures once without logging the exception message', async () => {
    const service = app()
    service.onError((_, c) => c.text('failed', 500))
    service.get('/error/:customer', () => { clock = 1000; throw new Error('PRIVATE_ERROR') })
    const response = await service.request('/error/PRIVATE_CUSTOMER')
    expect(response.status).toBe(500)
    expect(metric('riwaq_http_errors_total')).toBe(1)
    expect(metric('riwaq_http_requests_active')).toBe(0)
    expect(metric('riwaq_http_request_duration_seconds_count')).toBe(1)
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_/)
  })

  it('keeps real Hono SSE active until completion and measures the complete stream lifetime', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const service = app().get('/events', c => streamSSE(c, async stream => {
      await stream.writeSSE({ data: 'PRIVATE_STREAM_CONTENT' })
      await gate
    }))
    const response = await service.request('/events')
    expect(metric('riwaq_http_requests_active')).toBe(1)
    expect(metric('riwaq_http_request_duration_seconds_count')).toBe(0)
    expect(log).not.toHaveBeenCalled()
    const reader = response.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    clock = 12_000
    finish()
    while (!(await reader.read()).done) { /* drain the finite stream */ }
    expect(metric('riwaq_http_requests_active')).toBe(0)
    expect(metric('riwaq_http_request_duration_seconds_count')).toBe(1)
    expect(metric('riwaq_http_request_duration_seconds_sum')).toBe(12)
    expect(metric('riwaq_http_request_duration_seconds_bucket{le="10"}')).toBe(0)
    expect(metric('riwaq_http_request_duration_seconds_bucket{le="30"}')).toBe(1)
    expect(log).toHaveBeenCalledOnce()
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_STREAM_CONTENT')
  })

  it('releases active SSE requests and records cancellation without logging its reason', async () => {
    const cancelled = vi.fn()
    const service = app().get('/events/:customer', () => new Response(new ReadableStream({ cancel: cancelled }), {
      headers: { 'content-type': 'text/event-stream' },
    }))
    const response = await service.request('/events/PRIVATE_CUSTOMER')
    expect(metric('riwaq_http_requests_active')).toBe(1)
    clock = 2500
    await response.body!.cancel('PRIVATE_CANCEL_REASON')
    expect(cancelled).toHaveBeenCalledWith('PRIVATE_CANCEL_REASON')
    expect(metric('riwaq_http_requests_active')).toBe(0)
    expect(metric('riwaq_http_stream_cancellations_total')).toBe(1)
    expect(metric('riwaq_http_errors_total')).toBe(0)
    expect(metric('riwaq_http_request_duration_seconds_sum')).toBe(2.5)
    expect(log).toHaveBeenCalledOnce()
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ outcome: 'cancelled', path: '/events/:customer' })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_/)
  })

  it('records stream failures and releases active capacity once', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const service = app().get('/events', () => new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller } }), {
      headers: { 'content-type': 'text/event-stream' },
    }))
    const response = await service.request('/events')
    clock = 5000
    source.error(new Error('PRIVATE_PROVIDER_FAILURE'))
    await expect(response.text()).rejects.toThrow('PRIVATE_PROVIDER_FAILURE')
    expect(metric('riwaq_http_requests_active')).toBe(0)
    expect(metric('riwaq_http_errors_total')).toBe(1)
    expect(metric('riwaq_http_request_duration_seconds_count')).toBe(1)
    expect(log).toHaveBeenCalledOnce()
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_/)
  })
})
