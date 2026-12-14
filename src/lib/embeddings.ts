import { env } from '../env'
import { guardedFetch } from './guarded-fetch'

// Embedding dimension — locked to the DB columns at migration time.
export const EMBEDDING_DIM = env.EMBEDDING_DIM

export type EmbeddingsProvider = NonNullable<typeof env.EMBEDDINGS_PROVIDER>
type InputType = 'document' | 'query'

// Auto-resolve: explicit provider wins; else use Voyage if a key is set; else the
// offline in-process model (no key, no network, no extra service).
function resolveProvider(config = env): EmbeddingsProvider {
  if (config.EMBEDDINGS_PROVIDER) return config.EMBEDDINGS_PROVIDER
  return config.EMBEDDINGS_API_KEY ? 'voyage' : 'local'
}

export const CLOUDFLARE_MODEL = '@cf/qwen/qwen3-embedding-0.6b'
export const DEFAULT_MODEL: Record<EmbeddingsProvider, string> = {
  cloudflare: CLOUDFLARE_MODEL,
  voyage: 'voyage-3',
  openai: 'text-embedding-3-small',
  local: 'Xenova/all-MiniLM-L6-v2', // 384-dim, ~23MB; the canonical transformers.js embedder
}

function modelFor(provider: EmbeddingsProvider, config = env): string {
  if (provider === 'cloudflare') return DEFAULT_MODEL.cloudflare
  return config.EMBEDDINGS_MODEL || DEFAULT_MODEL[provider]
}

export function systemEmbeddingConfig(config = env) {
  const provider = resolveProvider(config)
  return { provider, model: modelFor(provider, config), dimensions: EMBEDDING_DIM }
}

export class EmbeddingDimensionError extends Error {}

export class EmbeddingProviderError extends Error {
  constructor(provider: string, readonly providerStatus: number) {
    super(`${provider} embeddings error ${providerStatus}`)
  }
}

async function checkEmbeddingResponse(provider: string, response: Response) {
  if (response.ok) return
  // Release the connection without retaining potentially sensitive provider text.
  await response.body?.cancel().catch(() => {})
  throw new EmbeddingProviderError(provider, response.status)
}

/**
 * Embed texts. Use 'document' when storing, 'query' when searching. Returns
 * vectors whose length must equal EMBEDDING_DIM (enforced) so they fit the columns.
 */
export async function embed(texts: string[], inputType: InputType = 'document'): Promise<number[][]> {
  if (texts.length === 0) return []
  const provider = resolveProvider()

  let vectors: number[][]
  switch (provider) {
    case 'cloudflare':
      vectors = await cloudflareEmbed(texts, inputType)
      break
    case 'voyage':
      vectors = await voyageEmbed(texts, inputType)
      break
    case 'openai':
      vectors = await openaiEmbed(texts)
      break
    case 'local':
      vectors = await localEmbed(texts)
      break
  }

  const got = vectors[0]?.length ?? 0
  if (got !== EMBEDDING_DIM) {
    throw new EmbeddingDimensionError(
      `Embedding dim mismatch: ${provider}/${modelFor(provider)} returned ${got}, but EMBEDDING_DIM=${EMBEDDING_DIM}. ` +
        `Set EMBEDDING_DIM to ${got} (and re-migrate) or choose a model that outputs ${EMBEDDING_DIM} dims.`,
    )
  }
  return vectors
}

export async function embedOne(text: string, inputType: InputType = 'query'): Promise<number[]> {
  const [v] = await embed([text], inputType)
  if (!v) throw new Error('embedding failed: empty response')
  return v
}

// Bound every remote embedding call so a slow/hanging provider can't wedge an
// ingest or chat turn indefinitely.
const FETCH_TIMEOUT_MS = 30_000

// Cloudflare Workers AI returns the full Qwen3-0.6B vector. Its Matryoshka
// representation supports shorter prefixes. Normalize after truncation, before
// storing, so documents, queries and topic centroids share the same scale.
export function cloudflareConfigIssue(): string | undefined {
  if (!/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID)) return 'Set a valid CLOUDFLARE_ACCOUNT_ID on the API server.'
  if (!env.CLOUDFLARE_API_TOKEN) return 'Set CLOUDFLARE_API_TOKEN on the API server.'
  if (EMBEDDING_DIM < 32 || EMBEDDING_DIM > 1024) return 'Qwen3 requires EMBEDDING_DIM between 32 and 1024.'
}

export async function cloudflareEmbed(texts: string[], inputType: InputType): Promise<number[][]> {
  const issue = cloudflareConfigIssue()
  if (issue) throw new Error(issue)
  const output: number[][] = []
  for (let i = 0; i < texts.length; i += 16) {
    const text = texts.slice(i, i + 16).map(value => inputType === 'query'
      ? 'Instruct: Given a search query, retrieve relevant passages that answer the query.\nQuery:' + value
      : value)
    const vectors = await openaiEmbed(text, 'cloudflare')
    for (const vector of vectors) {
      if (!Array.isArray(vector) || (vector.length !== 1024 && vector.length !== EMBEDDING_DIM) || !vector.every(Number.isFinite)) {
        throw new Error('Invalid Qwen3 embedding vector')
      }
      const prefix: number[] = vector.slice(0, EMBEDDING_DIM)
      const norm = Math.hypot(...prefix)
      if (!Number.isFinite(norm) || !norm) throw new Error('Unusable Qwen3 embedding vector')
      output.push(prefix.map(n => n / norm))
    }
  }
  return output
}

// ---- voyage (REST) ----
const VOYAGE_URL = 'https://api.voyageai.com/v1/embeddings'
const VOYAGE_BATCH = 128

async function voyageEmbed(texts: string[], inputType: InputType): Promise<number[][]> {
  if (!env.EMBEDDINGS_API_KEY) throw new Error('EMBEDDINGS_API_KEY is not set — cannot use the voyage provider.')
  const key = env.EMBEDDINGS_API_KEY
  const model = modelFor('voyage')
  const out: number[][] = []
  for (let i = 0; i < texts.length; i += VOYAGE_BATCH) {
    const slice = texts.slice(i, i + VOYAGE_BATCH)
    const res = await fetch(VOYAGE_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: slice, input_type: inputType }),
      redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    await checkEmbeddingResponse('Voyage', res)
    const json = (await res.json()) as { data: { embedding: number[] }[] }
    for (const d of json.data) out.push(d.embedding)
  }
  return out
}

// ---- openai-compatible (REST: OpenAI, Ollama, LM Studio, …) ----
async function openaiEmbed(texts: string[], provider: 'openai' | 'cloudflare' = 'openai'): Promise<number[][]> {
  const cloudflare = provider === 'cloudflare'
  const key = cloudflare ? env.CLOUDFLARE_API_TOKEN : env.EMBEDDINGS_API_KEY
  if (!key) throw new Error('Missing embedding credentials')
  const base = cloudflare
    ? `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/v1`
    : env.EMBEDDINGS_BASE_URL.replace(/\/$/, '')
  const request = !cloudflare && env.guardEmbeddingUrl ? guardedFetch : fetch
  const res = await request(`${base}/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelFor(provider), input: texts, dimensions: EMBEDDING_DIM }),
    redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  await checkEmbeddingResponse(cloudflare ? 'Cloudflare' : 'OpenAI', res)
  const json = await res.json() as { success?: boolean; data: { embedding: number[]; index?: number }[] }
  if (json.success === false || !Array.isArray(json.data) || json.data.length !== texts.length) {
    throw new Error('Unexpected embedding response')
  }
  if (json.data.some(row => row.index !== undefined)) {
    json.data.sort((a, b) => a.index! - b.index!)
    if (json.data.some((row, i) => row.index !== i)) throw new Error('Invalid embedding order')
  }
  return json.data.map(row => row.embedding)
}

// ---- local (in-process, transformers.js — offline, no key) ----
let extractorPromise: Promise<(input: string[], opts: object) => Promise<{ tolist(): number[][] }>> | null = null

async function getExtractor() {
  if (!extractorPromise) {
    // Imported lazily so the heavy runtime only loads when the local provider is used.
    const loading = import('@huggingface/transformers').then(({ env: transformersEnv, pipeline }) => {
      // Transformers.js does not read HF_HOME itself. Point its filesystem cache
      // at the writable, persistent container path instead of node_modules/.cache.
      if (process.env.HF_HOME) transformersEnv.cacheDir = process.env.HF_HOME
      return pipeline('feature-extraction', modelFor('local'))
    }) as Promise<(input: string[], opts: object) => Promise<{ tolist(): number[][] }>>
    // A transient first-download failure must not poison the process forever.
    extractorPromise = loading.catch((error) => {
      extractorPromise = null
      throw error
    })
  }
  return extractorPromise
}

async function localEmbed(texts: string[]): Promise<number[][]> {
  const extractor = await getExtractor()
  const output = await extractor(texts, { pooling: 'mean', normalize: true })
  return output.tolist()
}
