import { readSystemSettings, updateSystemSettings, SettingsError } from '../services/system-settings'
import { CatalogError, listProviderModels } from '../services/provider-models'
import { Hono } from 'hono'
import { env } from '../env'
import { adminAuth } from '../lib/admin-auth'
import { cloudflareConfigIssue, embedOne, EmbeddingDimensionError, EmbeddingProviderError, systemEmbeddingConfig } from '../lib/embeddings'
import { complete, DEFAULT_MODEL } from '../lib/llm'
import { InvalidProviderApiKeyError } from '../lib/provider-api-key'
import { resolveSystemLlmConfig } from '../services/llm-config'
import type { AppEnv } from '../types'

export const systemRoute = new Hono<AppEnv>()

// Provider errors can include credentials, request bodies or internal URLs.
// Only return our own messages, including for malformed provider responses.
function failure(error: unknown) {
  if (error instanceof InvalidProviderApiKeyError) return 'Check the format of the system API key.'
  if (error instanceof EmbeddingDimensionError) return 'Vector size does not match EMBEDDING_DIM. Check the embedding model.'
  if (error instanceof Error && /timeout|abort/i.test(error.name)) return 'Request timed out. Try again.'
  const status = error instanceof EmbeddingProviderError ? error.providerStatus : (error as { status?: number })?.status
  switch (status) {
    case 401:
    case 403: return 'Access denied. Check the API key and model permissions.'
    case 400:
    case 404: return 'Check the configured endpoint and model name.'
    case 429: return 'Provider limit reached. Check quota or retry later.'
    default: return 'Request failed. Check the model, connection and provider availability.'
  }
}

async function check(
  { provider, model, dimensions }: { provider: string; model: string; dimensions?: number },
  run: (signal: AbortSignal) => Promise<string | null>,
) {
  const started = performance.now()
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let error: string | null
  try {
    // The local embedding model may still be downloading on first use.
    error = await Promise.race([
      run(controller.signal),
      new Promise<string>(resolve => {
        timer = setTimeout(() => {
          resolve('Request timed out after 30 seconds. Try again.')
          controller.abort()
        }, 30_000)
      }),
    ])
  } catch (cause) {
    error = failure(cause)
  } finally {
    clearTimeout(timer)
  }
  return { provider, model, dimensions, ok: error === null, error, durationMs: Math.round(performance.now() - started) }
}

function systemModels() {
  const provider = env.LLM_DEFAULT_PROVIDER
  const model = env.LLM_DEFAULT_MODEL || DEFAULT_MODEL[provider]
  return { llm: { provider, model }, embeddings: systemEmbeddingConfig() }
}

systemRoute.post('/admin/system/models', adminAuth, async c => {
  c.header('Cache-Control', 'no-store')
  try {
    return c.json({ models: await listProviderModels(await c.req.json().catch(() => null)) })
  } catch (error) {
    if (error instanceof CatalogError) return c.json({ error: error.message }, 400)
    throw error
  }
})

systemRoute.get('/admin/system/ai', adminAuth, c => {
  c.header('Cache-Control', 'no-store')
  return c.json(systemModels())
})

function checkEmbeddings(embedding: ReturnType<typeof systemEmbeddingConfig>) {
  return check(embedding, async () => {
    if (embedding.provider === 'cloudflare') {
      const issue = cloudflareConfigIssue()
      if (issue) return issue
    } else if (embedding.provider !== 'local' && !env.EMBEDDINGS_API_KEY) return 'Set EMBEDDINGS_API_KEY on the API server.'
    const vector = await embedOne('Riwaq connection test')
    return Array.isArray(vector) && vector.length === embedding.dimensions && vector.every(Number.isFinite) && vector.some(n => n !== 0)
      ? null : 'The model returned an unusable embedding.'
  })
}

// A sample check must never write vectors or change the provider serving queries.
systemRoute.post('/admin/system/test-embeddings', adminAuth, async c => {
  c.header('Cache-Control', 'no-store')
  return c.json(await checkEmbeddings(systemEmbeddingConfig()))
})

systemRoute.post('/admin/system/test-ai', adminAuth, async c => {
  const { llm: { provider, model }, embeddings: embedding } = systemModels()
  const [llm, embeddings] = await Promise.all([
    check({ provider, model }, async signal => {
      const config = await resolveSystemLlmConfig()
      if (!config.apiKey) return `Add a key in AI connections or set ${provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'} on the server.`
      const result = await complete({
        config, signal, maxTokens: 64,
        system: 'This is a connection test.',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      })
      return typeof result.text === 'string' && result.text.trim() ? null : 'The model returned no text.'
    }),
    checkEmbeddings(embedding),
  ])
  c.header('Cache-Control', 'no-store')
  return c.json({ llm, embeddings })
})

systemRoute.get('/admin/system/settings', adminAuth, async c => {
  c.header('Cache-Control', 'no-store')
  return c.json(await readSystemSettings())
})

systemRoute.patch('/admin/system/settings', adminAuth, async c => {
  c.header('Cache-Control', 'no-store')
  try {
    return c.json(await updateSystemSettings(await c.req.json().catch(() => null)))
  } catch (error) {
    if (error instanceof SettingsError) return c.json({ error: error.message }, error.status)
    throw error
  }
})
