import { eq, gt } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/client'
import { systemSettings } from '../db/schema'
import { env, envSchema } from '../env'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../lib/crypto'
import { normalizeProviderApiKey } from '../lib/provider-api-key'

// This allowlist is also the form schema. Never serialize the environment.
const groups = {
  'Chat models': {
    LLM_DEFAULT_PROVIDER: 'Default provider',
    LLM_DEFAULT_MODEL: 'Default model',
    OPENAI_API_KEY: 'OpenAI-compatible API key',
    ANTHROPIC_API_KEY: 'Anthropic API key',
    AGENT_ROUTING_ENABLED: 'Route messages automatically',
    AGENT_ROUTER_MODEL: 'Routing model',
  },
  'Organization limits': {
    ORG_MAX_TOTAL_TOKENS: 'Total tokens',
    ORG_MAX_ESTIMATED_COST_MICROS: 'Estimated cost limit (micros)',
    ORG_MAX_DOCUMENTS: 'Documents',
    ORG_MAX_STORED_CHARS: 'Stored characters',
    COST_PER_MILLION_INPUT_TOKENS_MICROS: 'Cost per million input tokens (micros)',
    COST_PER_MILLION_OUTPUT_TOKENS_MICROS: 'Cost per million output tokens (micros)',
  },
  'Knowledge & memory': {
    MEMORY_MAX_PER_USER: 'Facts per customer',
    HISTORY_CHAR_BUDGET: 'Chat history (characters)',
    RETRIEVAL_MIN_SIMILARITY: 'Minimum similarity (0–1)',
    RETRIEVAL_CHAR_BUDGET: 'Retrieved context (characters)',
    RETRIEVAL_HNSW_EF_SEARCH: 'Vector search candidates',
  },
  'Agent tools': {
    AGENT_TOOLS_ENABLED: 'Enable agent tools',
    AGENT_MAX_TOOL_ROUNDS: 'Tool rounds per turn',
    API_TOOL_ALLOWED_HOSTS: 'Allowed API hosts',
    API_TOOL_TIMEOUT_MS: 'Request timeout (ms)',
    API_TOOL_MAX_RESPONSE_BYTES: 'Response limit (bytes)',
  },
  'Messaging': {
    TELEGRAM_POLLING_ENABLED: 'Telegram polling',
    TELEGRAM_API_TIMEOUT_MS: 'Telegram timeout (ms)',
    CHANNEL_SESSION_IDLE_MINUTES: 'Session idle limit (minutes)',
    CHANNEL_SESSION_MAX_TURNS: 'Turns per session',
  },
  'Reminders': {
    REMINDER_SCHEDULER_ENABLED: 'Deliver reminders',
    REMINDER_AUTO_EXTRACT: 'Detect reminders in chat',
    REMINDER_MAX_PER_USER: 'Active reminders per customer',
    REMINDER_MAX_HORIZON_DAYS: 'Detection horizon (days)',
    REMINDER_POLL_INTERVAL_MS: 'Poll interval (ms)',
    REMINDER_BATCH: 'Batch size',
    REMINDER_MAX_ATTEMPTS: 'Delivery attempts',
    REMINDER_WEBHOOK_TIMEOUT_MS: 'Webhook timeout (ms)',
    REMINDER_CLAIM_LEASE_MS: 'Delivery lease (ms)',
  },
  'Workflows': {
    SCHEDULE_SCHEDULER_ENABLED: 'Run scheduled workflows',
    SCHEDULE_MAX_PER_USER: 'Active workflows per customer',
    SCHEDULE_MIN_INTERVAL_MINUTES: 'Minimum interval (minutes)',
    SCHEDULE_POLL_INTERVAL_MS: 'Poll interval (ms)',
    SCHEDULE_BATCH: 'Batch size',
    SCHEDULE_MAX_ATTEMPTS: 'Run attempts',
    SCHEDULE_CLAIM_LEASE_MS: 'Run lease (ms)',
  },
  'Requests': {
    MAX_CONCURRENT_REQUESTS_PER_ORG: 'Concurrent requests per organization',
    RATE_LIMIT_PER_ORG: 'Requests per organization',
    RATE_LIMIT_SIGNUP_PER_IP: 'Signups per IP',
    RATE_LIMIT_WINDOW_SECONDS: 'Rate limit window (seconds)',
    MAX_BODY_BYTES: 'Request size limit (bytes)',
  },
} as const satisfies Record<string, Partial<Record<keyof typeof env, string>>>

type Row = typeof systemSettings.$inferSelect
type Key = { [G in keyof typeof groups]: keyof typeof groups[G] }[keyof typeof groups]
type Secret = 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY'
type Credentials = Partial<Record<Secret, { endpoint: string; key: string }>>
const fields = Object.entries(groups).flatMap(([group, items]) =>
  Object.entries(items).map(([key, label]) => ({ group, key: key as Key, label })))
const startup = { ...env }
const isSecret = (key: Key): key is Secret => key === 'OPENAI_API_KEY' || key === 'ANTHROPIC_API_KEY'
const endpoint = (key: Secret) => key === 'OPENAI_API_KEY' ? startup.OPENAI_BASE_URL : 'https://api.anthropic.com'
const workerSwitches = new Set<Key>(['TELEGRAM_POLLING_ENABLED', 'SCHEDULE_SCHEDULER_ENABLED', 'REMINDER_SCHEDULER_ENABLED', 'AGENT_TOOLS_ENABLED'])
const locked = (key: Key) => isSecret(key) ? !encryptionEnabled() : workerSwitches.has(key) && startup[key] === false
const edit = z.strictObject({
  revision: z.int().nonnegative(),
  changes: z.record(z.string(), z.union([z.boolean(), z.number(), z.string().max(2048), z.null()])),
})

export class SettingsError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) { super(message) }
}

// Reject coercion of malformed JSON before reusing the startup constraints.
function parse(key: Key, value: unknown) {
  if (isSecret(key)) throw new SettingsError('Invalid settings field.')
  const invalid = () => { throw new SettingsError('Invalid value for ' + fields.find(f => f.key === key)!.label + '.') }
  if (key === 'API_TOOL_ALLOWED_HOSTS') {
    if (typeof value !== 'string') return invalid()
    const hosts = envSchema.shape.API_TOOL_ALLOWED_HOSTS.parse(value)
    if ((value.trim() && !hosts.length) || hosts.some(host => !z.hostname().safeParse(host).success)) return invalid()
    return hosts
  }
  if (typeof value !== typeof startup[key]) return invalid()
  if (typeof value === 'string' && (value.length > 200 || /[\x00-\x1f\x7f]/.test(value))) return invalid()
  if (typeof value === 'number') {
    if (key.endsWith('_MS') && value > 2_147_483_647) return invalid()
    if (key.endsWith('_POLL_INTERVAL_MS') && value < 1000) return invalid()
    if (key === 'MAX_BODY_BYTES' && value < 65536) return invalid()
    if (key === 'RETRIEVAL_HNSW_EF_SEARCH' && value > 1000) return invalid()
    if (key === 'REMINDER_BATCH' && value > 1000) return invalid()
  }
  const result = envSchema.shape[key].safeParse(typeof value === 'boolean' ? String(value) : value)
  if (!result.success) return invalid()
  return result.data
}

function credentials(row: Row): Credentials {
  return row.providerKeys ? JSON.parse(decryptSecret(row.providerKeys, true)) : {}
}

let applied = -1
function apply(row: Row) {
  if (row.revision <= applied) return
  const keys = credentials(row)
  const next: Partial<typeof env> = {}
  for (const { key } of fields) {
    const saved = isSecret(key) ? keys[key] : undefined
    let value = startup[key]
    if (saved && isSecret(key)) {
      // Never forward a saved key to a different deployment endpoint.
      if (saved.endpoint === endpoint(key)) value = saved.key
    } else if (!locked(key) && Object.hasOwn(row.overrides, key)) {
      value = parse(key, row.overrides[key])
    }
    Object.assign(next, { [key]: value })
  }
  // Publish only a complete, validated snapshot to request handlers and workers.
  Object.assign(env, next)
  applied = row.revision
}

export async function refreshSystemSettings() {
  const [row] = await db.select().from(systemSettings).where(gt(systemSettings.revision, applied))
  if (row) apply(row)
  if (applied < 0) throw new Error('Missing system settings')
}

async function current() {
  const [row] = await db.select().from(systemSettings)
  if (!row) throw new Error('Missing system settings')
  return row
}

function describe(row: Row) {
  const keys = credentials(row)
  return {
    revision: row.revision,
    fields: fields.map(({ key, label, group }) => {
      if (isSecret(key)) {
        const saved = keys[key]
        return { key, label, group, value: null, secret: true, locked: locked(key),
          overridden: !!saved, configured: !!env[key], endpoint: new URL(endpoint(key)).host,
          mismatch: !!saved && saved.endpoint !== endpoint(key) }
      }
      const value = env[key]
      return { key, label, group, value: Array.isArray(value) ? value.join(', ') : value,
        locked: locked(key), overridden: Object.hasOwn(row.overrides, key) }
    }),
  }
}

export async function readSystemSettings() {
  const row = await current()
  apply(row)
  return describe(row)
}

export async function updateSystemSettings(body: unknown) {
  const input = edit.safeParse(body)
  if (!input.success || !Object.keys(input.data.changes).length) throw new SettingsError('Provide a revision and settings changes.')
  const { revision, changes } = input.data
  const conflict = () => new SettingsError('Settings changed elsewhere. Refresh and try again.', 409)
  const row = await current()
  if (row.revision !== revision) throw conflict()
  const overrides = { ...row.overrides }
  const keys = credentials(row)
  let keysChanged = false
  for (const [name, raw] of Object.entries(changes)) {
    const field = fields.find(f => f.key === name)
    if (!field) throw new SettingsError('Unknown setting.')
    const { key } = field
    if (locked(key) && raw !== null) throw new SettingsError(field.label + ' is managed by the server.')
    if (isSecret(key)) {
      keysChanged = true
      if (raw === null) delete keys[key]
      else {
        if (typeof raw !== 'string') throw new SettingsError('Enter a valid provider key.')
        try { keys[key] = { endpoint: endpoint(key), key: normalizeProviderApiKey(raw) } }
        catch { throw new SettingsError('Enter a valid provider key.') }
      }
    } else if (raw === null) delete overrides[key]
    else {
      const value = typeof raw === 'string' ? raw.trim() : raw
      parse(key, value)
      overrides[key] = value
    }
  }
  const providerKeys = !keysChanged ? row.providerKeys : Object.keys(keys).length ? encryptSecret(JSON.stringify(keys)) : null
  const [saved] = await db.update(systemSettings).set({ overrides, providerKeys, revision: revision + 1 })
    .where(eq(systemSettings.revision, revision)).returning()
  if (!saved) throw conflict()
  apply(saved)
  return describe(saved)
}
