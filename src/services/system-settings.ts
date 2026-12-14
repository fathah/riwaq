import { eq, gt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/client'
import { systemSettings } from '../db/schema'
import { env, envSchema } from '../env'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../lib/crypto'
import { DEFAULT_MODEL, systemEmbeddingConfig } from '../lib/embeddings'
import { assertPublicUrl } from '../lib/url-guard'
import { clearLlmClientCache } from '../lib/llm'
import { providerBase } from '../lib/provider-base'
import { normalizeProviderApiKey } from '../lib/provider-api-key'

// This allowlist is also the form schema. Never serialize the environment.
const groups = {
  'Chat models': {
    LLM_DEFAULT_PROVIDER: 'Default provider',
    LLM_DEFAULT_MODEL: 'Default model',
    OPENAI_BASE_URL: 'OpenAI base URL',
    ANTHROPIC_BASE_URL: 'Anthropic base URL',
    OPENAI_API_KEY: 'OpenAI-compatible API key',
    ANTHROPIC_API_KEY: 'Anthropic API key',
  },
  Embeddings: {
    EMBEDDINGS_PROVIDER: 'Provider',
    EMBEDDING_DIM: 'Dimensions',
    EMBEDDINGS_MODEL: 'Model',
    EMBEDDINGS_BASE_URL: 'Base URL',
    EMBEDDINGS_API_KEY: 'Embedding API key',
    CLOUDFLARE_ACCOUNT_ID: 'Account ID',
    CLOUDFLARE_API_TOKEN: 'Workers AI token',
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
    AGENT_ROUTING_ENABLED: 'Route messages automatically',
    AGENT_ROUTER_MODEL: 'Routing model',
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
const secrets = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'EMBEDDINGS_API_KEY', 'CLOUDFLARE_API_TOKEN'] as const
type Secret = typeof secrets[number]
type Credentials = Partial<Record<Secret, { endpoint: string; key: string }>>
const fields = Object.entries(groups).flatMap(([group, items]) =>
  Object.entries(items).map(([key, label]) => ({ group, key: key as Key, label })))
const startup = { ...env }
const isSecret = (key: Key): key is Secret => secrets.some(name => name === key)
function endpoint(key: Secret, config: typeof env) {
  switch (key) {
    case 'OPENAI_API_KEY': return config.OPENAI_BASE_URL
    case 'ANTHROPIC_API_KEY': return config.ANTHROPIC_BASE_URL
    case 'CLOUDFLARE_API_TOKEN': return 'https://api.cloudflare.com/client/v4/accounts/' + config.CLOUDFLARE_ACCOUNT_ID
    case 'EMBEDDINGS_API_KEY': return systemEmbeddingConfig(config).provider === 'openai'
      ? 'openai:' + config.EMBEDDINGS_BASE_URL.replace(/\/+$/, '') : 'voyage:https://api.voyageai.com/v1'
  }
}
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
  if (key === 'EMBEDDING_DIM') return invalid()
  if (key === 'EMBEDDINGS_PROVIDER') {
    const provider = envSchema.shape.EMBEDDINGS_PROVIDER.safeParse(value)
    if (!provider.success || !provider.data) return invalid()
    return provider.data
  }
  if (typeof value !== typeof startup[key]) return invalid()
  if (key === 'CLOUDFLARE_ACCOUNT_ID' && !/^[a-f0-9]{32}$/i.test(String(value))) return invalid()
  if (key === 'EMBEDDINGS_BASE_URL' || key === 'OPENAI_BASE_URL' || key === 'ANTHROPIC_BASE_URL') {
    try { return providerBase(String(value), key === 'ANTHROPIC_BASE_URL' ? 'anthropic' : 'openai') }
    catch { throw new SettingsError('Enter an HTTPS base URL without credentials or an API method.') }
  }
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

// Resolve destinations before credentials, independently of PATCH property order.
function snapshot(overrides: Row['overrides'], keys: Credentials) {
  const next = { ...startup }
  for (const { key } of fields) {
    if (!isSecret(key) && !locked(key) && Object.hasOwn(overrides, key)) {
      Object.assign(next, { [key]: parse(key, overrides[key]) })
    }
  }
  const provider = systemEmbeddingConfig(next).provider
  if (provider === 'local') next.EMBEDDINGS_MODEL = startup.EMBEDDINGS_MODEL
  if (provider !== systemEmbeddingConfig(startup).provider && (provider === 'local' || !Object.hasOwn(overrides, 'EMBEDDINGS_MODEL'))) {
    next.EMBEDDINGS_MODEL = ''
  }
  next.guardEmbeddingUrl = Object.hasOwn(overrides, 'EMBEDDINGS_BASE_URL')
  for (const key of secrets) {
    const target = endpoint(key, next)
    if (target !== endpoint(key, startup)) next[key] = ''
    if (keys[key]?.endpoint === target) next[key] = keys[key].key
  }
  return next
}

let applied = -1
function apply(row: Row) {
  if (row.revision <= applied) return
  const next = snapshot(row.overrides, credentials(row))
  // Publish only a complete, validated snapshot to request handlers and workers.
  if (next.OPENAI_API_KEY !== env.OPENAI_API_KEY || next.ANTHROPIC_API_KEY !== env.ANTHROPIC_API_KEY ||
      next.OPENAI_BASE_URL !== env.OPENAI_BASE_URL || next.ANTHROPIC_BASE_URL !== env.ANTHROPIC_BASE_URL) clearLlmClientCache()
  for (const { key } of fields) Object.assign(env, { [key]: next[key] })
  env.guardEmbeddingUrl = next.guardEmbeddingUrl
  env.guardOpenAIUrl = next.OPENAI_BASE_URL !== startup.OPENAI_BASE_URL
  env.guardAnthropicUrl = next.ANTHROPIC_BASE_URL !== startup.ANTHROPIC_BASE_URL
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

const indexInUse = sql`SELECT EXISTS(
  SELECT 1 FROM chunks UNION ALL SELECT 1 FROM memories UNION ALL SELECT 1 FROM question_logs
  UNION ALL SELECT 1 FROM learned_answers UNION ALL SELECT 1 FROM topics
  UNION ALL SELECT 1 FROM learning_jobs WHERE completed_at IS NULL
  UNION ALL SELECT 1 FROM ingestion_jobs WHERE completed_at IS NULL
) AS populated`

async function describe(row: Row) {
  const [state] = await db.execute(indexInUse)
  const keys = credentials(row)
  const config = snapshot(row.overrides, keys)
  const { provider, model } = systemEmbeddingConfig(config)
  const deployment = systemEmbeddingConfig(startup)
  return {
    revision: row.revision,
    embeddingModels: { ...DEFAULT_MODEL, [deployment.provider]: deployment.model },
    fields: fields.map(({ key, label, group }) => {
      if (isSecret(key)) {
        const saved = keys[key]
        return { key, label, group, value: null, secret: true, locked: locked(key),
          overridden: !!saved, configured: !!config[key], endpoint: new URL(endpoint(key, config).replace(/^(openai|voyage):/, '')).host,
          mismatch: !!saved && saved.endpoint !== endpoint(key, config) }
      }
      const fixed = key === 'EMBEDDING_DIM' || !!state?.populated &&
        (key === 'EMBEDDINGS_PROVIDER' || key === 'EMBEDDINGS_MODEL' || key === 'EMBEDDINGS_BASE_URL')
      let value = config[key]
      if (key === 'EMBEDDINGS_PROVIDER') value = provider
      if (key === 'EMBEDDINGS_MODEL') value = model
      if (key === 'EMBEDDINGS_BASE_URL' || key === 'OPENAI_BASE_URL' || key === 'ANTHROPIC_BASE_URL') {
        const url = new URL(config[key])
        if (url.username || url.password || url.search || url.hash) value = url.origin
      }
      return { key, label, group, value: Array.isArray(value) ? value.join(', ') : value,
        locked: fixed || locked(key), overridden: Object.hasOwn(row.overrides, key) }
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
  const before = snapshot(row.overrides, keys)
  const embeddingEdit = Object.keys(changes).some(name => Object.hasOwn(groups.Embeddings, name))
  let keysChanged = false
  if (Object.hasOwn(changes, 'EMBEDDINGS_PROVIDER') &&
      changes.EMBEDDINGS_PROVIDER !== systemEmbeddingConfig(before).provider) {
    // A provider change (including reset) discards the previous provider's overrides.
    for (const name of Object.keys(groups.Embeddings)) delete overrides[name]
    delete keys.EMBEDDINGS_API_KEY
    delete keys.CLOUDFLARE_API_TOKEN
    keysChanged = true
  }
  for (const [name, raw] of Object.entries(changes)) {
    const field = fields.find(f => f.key === name)
    if (!field) throw new SettingsError('Unknown setting.')
    const { key } = field
    if (key === 'EMBEDDING_DIM' || locked(key) && raw !== null) throw new SettingsError(field.label + ' is managed by the server.')
    if (isSecret(key)) continue
    if (raw === null) delete overrides[key]
    else {
      const value = typeof raw === 'string' ? raw.trim() : raw
      parse(key, value)
      overrides[key] = value
    }
  }
  const target = snapshot(overrides, keys)
  for (const key of secrets) {
    if (!Object.hasOwn(changes, key)) continue
    keysChanged = true
    const raw = changes[key]
    if (raw === null) delete keys[key]
    else {
      if (typeof raw !== 'string') throw new SettingsError('Enter a valid provider key.')
      try { keys[key] = { endpoint: endpoint(key, target), key: normalizeProviderApiKey(raw) } }
      catch { throw new SettingsError('Enter a valid provider key.') }
    }
  }
  const next = snapshot(overrides, keys)
  for (const prefix of ['OPENAI', 'ANTHROPIC'] as const) {
    const url = `${prefix}_BASE_URL` as const
    const key = `${prefix}_API_KEY` as const
    if (next[url] === before[url] || changes[url] === null) continue
    if (!next[key]) throw new SettingsError('Enter an API key for the new endpoint.')
    try { await assertPublicUrl(next[url], { allowedHosts: startup.LLM_ALLOWED_HOSTS }) }
    catch { throw new SettingsError('Use a public HTTPS endpoint permitted by LLM_ALLOWED_HOSTS.') }
  }
  const previous = systemEmbeddingConfig(before)
  const { provider, model, dimensions } = systemEmbeddingConfig(next)
  const indexChange = provider !== previous.provider || model !== previous.model ||
    (provider === 'openai' && next.EMBEDDINGS_BASE_URL !== before.EMBEDDINGS_BASE_URL)
  if (embeddingEdit) {
    const remote = provider === 'openai' || provider === 'voyage'
    if ((!remote && ('EMBEDDINGS_MODEL' in changes || 'EMBEDDINGS_API_KEY' in changes)) ||
        (provider !== 'openai' && 'EMBEDDINGS_BASE_URL' in changes) ||
        (provider !== 'cloudflare' && ('CLOUDFLARE_ACCOUNT_ID' in changes || 'CLOUDFLARE_API_TOKEN' in changes))) {
      throw new SettingsError('Check the fields for the selected embedding provider.')
    }
    if (indexChange && provider === 'local' && model === DEFAULT_MODEL.local && dimensions !== 384) {
      throw new SettingsError('Local MiniLM requires 384 dimensions.')
    }
    if (indexChange && provider === 'voyage' && model === DEFAULT_MODEL.voyage && dimensions !== 1024) {
      throw new SettingsError('Voyage 3 requires 1024 dimensions. Choose a compatible model.')
    }
    if (remote && !next.EMBEDDINGS_API_KEY) throw new SettingsError('Enter an API key for this embedding endpoint.')
    if (provider === 'cloudflare') {
      if (!/^[a-f0-9]{32}$/i.test(next.CLOUDFLARE_ACCOUNT_ID) || !next.CLOUDFLARE_API_TOKEN) {
        throw new SettingsError('Enter the Cloudflare account ID and a token for this account.')
      }
      if (dimensions < 32 || dimensions > 1024) throw new SettingsError('Qwen3 requires 32–1024 dimensions.')
    }
    if (provider === 'openai' && next.guardEmbeddingUrl && indexChange) {
      try { await assertPublicUrl(next.EMBEDDINGS_BASE_URL, { allowedHosts: startup.LLM_ALLOWED_HOSTS }) }
      catch { throw new SettingsError('Use a public HTTPS endpoint permitted by LLM_ALLOWED_HOSTS.') }
    }
  }
  const providerKeys = !keysChanged ? row.providerKeys : Object.keys(keys).length ? encryptSecret(JSON.stringify(keys)) : null
  const saved = await db.transaction(async tx => {
    if (indexChange) {
      await tx.execute(sql`LOCK TABLE chunks, memories, learned_answers, question_logs, topics,
        learning_jobs, ingestion_jobs, embedding_index_state IN SHARE ROW EXCLUSIVE MODE`)
      const [state] = await tx.execute(indexInUse)
      if (state?.populated) throw new SettingsError('Reindex stored data offline before changing the embedding provider, model or URL.', 409)
      if (provider === 'cloudflare') {
        await tx.execute(sql`INSERT INTO embedding_index_state (model, dimensions) VALUES (${model}, ${dimensions})
          ON CONFLICT (singleton) DO UPDATE SET model = excluded.model, dimensions = excluded.dimensions`)
      } else {
        await tx.execute(sql`DELETE FROM embedding_index_state`)
      }
    }
    const [updated] = await tx.update(systemSettings).set({ overrides, providerKeys, revision: revision + 1 })
      .where(eq(systemSettings.revision, revision)).returning()
    if (!updated) throw conflict()
    return updated
  })
  apply(saved)
  return describe(saved)
}
