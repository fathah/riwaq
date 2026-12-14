import { isUuid } from './uuid'

const events = [
  'system.settings_refresh_failed', 'chat.embedding_failed',
  'http.request_failed', 'chat.model_failed', 'learn.topic_failed', 'learn.memory_failed',
  'learn.reminder_failed', 'learn.metering_failed', 'reminder.claim_failed', 'reminder.fire_failed',
  'reminder.compose_failed', 'reminder.poll_failed', 'telegram.auth_failed', 'telegram.poll_retry',
  'telegram.poll_crashed', 'telegram.reconcile_failed', 'ingestion.index_failed', 'ingestion.poll_failed',
  'learning.job_failed', 'learning.poll_failed', 'learning.publication_failed', 'learning.publication_poll_failed',
  'whatsapp.recovery_failed', 'queue.ingest_failed', 'queue.channel_failed', 'queue.learn_failed',
  'redis.connection_failed', 'migration.failed', 'ingestion.mark_failed', 'ingestion.enqueue_failed',
  'process.recovery_failed', 'process.http_drain_failed', 'process.worker_drain_failed',
  'process.db_drain_failed', 'process.start_failed', 'schedule.run_failed', 'schedule.poll_failed',
] as const
export type ErrorEvent = typeof events[number]
type ErrorContext = {
  requestId?: string; resourceId?: string; relatedResourceId?: string; orgId?: string; agentId?: string
  status?: number; method?: string; retryInMs?: number; level?: 'error' | 'warn'
}
const networkCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'EPIPE', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'])

// Read only own data properties: even an error getter must not be able to throw
// from the logger or execute a second failure path.
function field(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch { return undefined }
}
const numericCode = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000
const httpStatus = (value: unknown): value is number => numericCode(value) && value >= 400 && value <= 599

/** Operational logs deliberately exclude error messages, stacks, causes, URLs,
 * headers, bodies and customer IDs. Providers and databases can reflect secrets
 * in all of those fields. Only fixed events, safe codes and internal UUIDs pass. */
export function safeErrorRecord(event: ErrorEvent, error?: unknown, context: ErrorContext = {}): Record<string, unknown> {
  const rawCode = field(error, 'code')
  const providerCode = field(error, 'errorCode') ?? field(error, 'providerCode')
  const name = field(error, 'name')
  const status = httpStatus(context.status) ? context.status : httpStatus(field(error, 'status')) ? field(error, 'status') as number : undefined
  const code = numericCode(rawCode) ? rawCode : numericCode(providerCode) ? providerCode
    : typeof rawCode === 'string' && networkCodes.has(rawCode) ? rawCode
    : typeof rawCode === 'string' && /^[0-9]{5}$/.test(rawCode) ? Number(rawCode) : undefined
  const category = name === 'AbortError' || code === 'ABORT_ERR' ? 'cancelled'
    : name === 'TimeoutError' || typeof code === 'string' && /TIMEOUT|TIMEDOUT/.test(code) ? 'timeout'
    : typeof rawCode === 'string' && /^[0-9]{5}$/.test(rawCode) ? 'database'
    : typeof code === 'string' && networkCodes.has(code) ? 'network'
    : name === 'ZodError' || error instanceof SyntaxError ? 'validation'
    : status !== undefined || numericCode(providerCode) ? 'upstream' : 'unknown'
  const record: Record<string, unknown> = {
    level: context.level === 'warn' ? 'warn' : 'error',
    event: (events as readonly string[]).includes(event) ? event : 'operational.error', category,
  }
  if (status !== undefined) record.status = status
  if (code !== undefined) record.code = code
  for (const key of ['requestId', 'resourceId', 'relatedResourceId', 'orgId', 'agentId'] as const) {
    if (isUuid(context[key])) record[key] = context[key]
  }
  if (context.method) record.method = methods.has(context.method) ? context.method : 'OTHER'
  if (numericCode(context.retryInMs)) record.retryInMs = context.retryInMs
  return record
}

export function logError(event: ErrorEvent, error?: unknown, context: ErrorContext = {}): void {
  const record = safeErrorRecord(event, error, context)
  const output = JSON.stringify(record)
  if (record.level === 'warn') console.warn(output)
  else console.error(output)
}
