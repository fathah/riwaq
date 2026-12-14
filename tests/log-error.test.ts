import { afterEach, describe, expect, it, vi } from 'vitest'
import { logError, safeErrorRecord } from '../src/lib/log-error'

afterEach(() => vi.restoreAllMocks())
const requestId = '00000000-0000-4000-8000-000000000001'
const resourceId = '00000000-0000-4000-8000-000000000002'

describe('safe operational error logging', () => {
  it('logs provider status and internal correlation IDs without reflected secrets or customer data', () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {})
    const error = Object.assign(new Error('PRIVATE_PROVIDER_MESSAGE Bearer PRIVATE_TOKEN'), {
      name: 'PRIVATE_ERROR_NAME', stack: 'PRIVATE_STACK', status: 502, code: 'PRIVATE_CODE',
      headers: { authorization: 'PRIVATE_TOKEN' }, body: { customer: 'PRIVATE_CUSTOMER' },
      cause: new Error('PRIVATE_CAUSE'), request: { url: 'https://example.com?token=PRIVATE_QUERY' },
    })
    logError('chat.model_failed', error, { requestId, resourceId, status: 502, method: 'POST' })
    expect(output).toHaveBeenCalledOnce()
    expect(output.mock.calls[0]).toHaveLength(1)
    const serialized = output.mock.calls[0]![0]
    expect(typeof serialized).toBe('string')
    expect(serialized).not.toMatch(/PRIVATE_|Bearer|https:/)
    expect(JSON.parse(serialized)).toEqual({ level: 'error', event: 'chat.model_failed', category: 'upstream', status: 502,
      requestId, resourceId, method: 'POST' })
  })

  it('keeps only recognized bounded error codes and server-owned identifiers', () => {
    expect(safeErrorRecord('redis.connection_failed', { code: 'ECONNREFUSED' })).toMatchObject({ category: 'network', code: 'ECONNREFUSED' })
    expect(safeErrorRecord('migration.failed', { code: '23505', detail: 'PRIVATE_DATABASE_ROW' })).toMatchObject({ category: 'database', code: 23505 })
    expect(safeErrorRecord('telegram.auth_failed', { errorCode: 401, message: 'PRIVATE_TOKEN' })).toMatchObject({ category: 'upstream', code: 401 })
    const record = safeErrorRecord('http.request_failed', { code: 'PRIVATE_SECRET', status: 'PRIVATE_STATUS' }, {
      requestId: 'PRIVATE_REQUEST', resourceId: 'PRIVATE_CUSTOMER', method: 'PRIVATE_METHOD', retryInMs: Number.POSITIVE_INFINITY,
    })
    expect(record).toEqual({ level: 'error', event: 'http.request_failed', category: 'unknown', method: 'OTHER' })
  })

  it('does not invoke error getters or serializers', () => {
    let reads = 0
    const error = { toJSON: () => { throw new Error('PRIVATE_SERIALIZER') } }
    for (const name of ['message', 'stack', 'name', 'code', 'status', 'errorCode', 'providerCode']) Object.defineProperty(error, name, {
      get() { reads++; throw new Error('PRIVATE_GETTER') },
    })
    const output = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => logError('process.start_failed', error)).not.toThrow()
    expect(reads).toBe(0)
    expect(output.mock.calls[0]![0]).not.toMatch(/PRIVATE_/)
  })

  it('uses controlled warning events and cannot log a runtime-supplied event string', () => {
    const output = vi.spyOn(console, 'warn').mockImplementation(() => {})
    logError('telegram.poll_retry', { code: 'ETIMEDOUT' }, { level: 'warn', resourceId, retryInMs: 1000 })
    expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ level: 'warn', category: 'timeout', code: 'ETIMEDOUT', resourceId, retryInMs: 1000 })
    expect(safeErrorRecord('PRIVATE_EVENT' as any, new Error('PRIVATE_ERROR')).event).toBe('operational.error')
  })
})
