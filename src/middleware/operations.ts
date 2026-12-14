import { randomUUID } from 'node:crypto'
import { createMiddleware } from 'hono/factory'
import { routePath } from 'hono/route'
import type { AppEnv } from '../types'
import { releaseAfterStream, type StreamOutcome } from '../lib/stream-lifecycle'

const startedAt = Date.now()
let requests = 0
let errors = 0
let active = 0
let cancellations = 0
const durationBounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300]
const durationBuckets = durationBounds.map(() => 0)
let durationCount = 0
let durationSum = 0
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'])

export const operations = createMiddleware<AppEnv>(async (c, next) => {
  // Generate the correlation ID server-side. Arbitrary request headers may
  // contain credentials or customer identifiers and must not enter logs.
  const requestId = randomUUID()
  c.set('requestId', requestId)
  c.header('X-Request-Id', requestId)
  const start = performance.now()
  requests++
  active++
  let streamOwnsLifecycle = false
  let finished = false
  let threw = false
  let matchedPath = '[unmatched]'
  const finish = (outcome: StreamOutcome = 'complete') => {
    if (finished) return
    finished = true
    active--
    if (threw || c.res.status >= 500 || outcome === 'error') errors++
    if (outcome === 'cancelled') cancellations++
    const seconds = Math.max(0, (performance.now() - start) / 1000)
    durationCount++
    durationSum += seconds
    for (let index = 0; index < durationBounds.length; index++) if (seconds <= durationBounds[index]!) durationBuckets[index]!++
    console.log(JSON.stringify({
      level: 'info', event: 'request', requestId,
      method: methods.has(c.req.method) ? c.req.method : 'OTHER',
      path: matchedPath, status: c.res.status, outcome,
      durationMs: Math.round(seconds * 100_000) / 100,
    }))
  }
  try {
    await next()
    // Only registered patterns are logged; raw paths may contain customer IDs.
    matchedPath = routePath(c) || '[unmatched]'
    if (c.res.headers.get('content-type')?.startsWith('text/event-stream') && c.res.body) {
      c.res = releaseAfterStream(c.res, finish)
      streamOwnsLifecycle = true
    }
  } catch (err) {
    threw = true
    matchedPath = routePath(c) || '[unmatched]'
    throw err
  } finally {
    if (!streamOwnsLifecycle) finish()
  }
})

export function operationalMetrics(): string {
  return [
    '# HELP riwaq_http_requests_total Requests started by this process.',
    '# TYPE riwaq_http_requests_total counter',
    `riwaq_http_requests_total ${requests}`,
    '# HELP riwaq_http_errors_total Requests ending in HTTP 5xx or a response stream failure.',
    '# TYPE riwaq_http_errors_total counter',
    `riwaq_http_errors_total ${errors}`,
    '# TYPE riwaq_http_requests_active gauge',
    `riwaq_http_requests_active ${active}`,
    '# TYPE riwaq_http_stream_cancellations_total counter',
    `riwaq_http_stream_cancellations_total ${cancellations}`,
    '# HELP riwaq_http_request_duration_seconds Request lifetime including SSE consumption until completion, cancellation or error.',
    '# TYPE riwaq_http_request_duration_seconds histogram',
    ...durationBounds.map((bound, index) => `riwaq_http_request_duration_seconds_bucket{le="${bound}"} ${durationBuckets[index]}`),
    `riwaq_http_request_duration_seconds_bucket{le="+Inf"} ${durationCount}`,
    `riwaq_http_request_duration_seconds_sum ${durationSum}`,
    `riwaq_http_request_duration_seconds_count ${durationCount}`,
    '# TYPE riwaq_process_uptime_seconds gauge',
    `riwaq_process_uptime_seconds ${Math.floor((Date.now() - startedAt) / 1000)}`,
    '',
  ].join('\n')
}
