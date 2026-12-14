import { z } from 'zod'
import { env } from '../env'
import { guardedFetch } from '../lib/guarded-fetch'
import { normalizeProviderApiKey } from '../lib/provider-api-key'
import { providerBase } from '../lib/provider-base'
import { UnsafeUrlError } from '../lib/url-guard'

const request = z.strictObject({
  provider: z.enum(['openai', 'anthropic']),
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: z.string().max(512).optional(),
})

export class CatalogError extends Error {}

// Some catalogs include extensive model descriptions. Limit the decoded body
// before parsing and return only model identifiers to the console.
async function readPage(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if ([401, 403].includes(response.status)) throw new CatalogError('Access denied. Check the API key.')
    throw new Error('Unavailable catalog')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.length
      if (bytes > 8 * 1024 * 1024) throw new Error('Catalog too large')
      chunks.push(part.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return z.object({
    data: z.array(z.object({ id: z.string() })),
    has_more: z.boolean().optional(), last_id: z.string().nullish(),
  }).parse(JSON.parse(Buffer.concat(chunks).toString()))
}

export async function listProviderModels(body: unknown) {
  const parsed = request.safeParse(body)
  if (!parsed.success) throw new CatalogError('Check the provider and base URL.')
  const { provider, baseUrl, apiKey } = parsed.data
  const anthropic = provider === 'anthropic'
  const configured = anthropic ? env.ANTHROPIC_BASE_URL : env.OPENAI_BASE_URL
  let base: string
  try { base = providerBase(baseUrl, provider) }
  catch { throw new CatalogError('Enter an HTTPS base URL without credentials or an API method.') }
  // Never use saved credentials for a different provider, origin or path.
  const saved = base === configured.replace(/\/+$/, '') ? (anthropic ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY) : ''
  let key: string
  try { key = normalizeProviderApiKey(apiKey || saved) }
  catch { throw new CatalogError('Enter a valid API key for this endpoint.') }

  const headers: Record<string, string> = anthropic
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { Authorization: 'Bearer ' + key }
  const url = new URL(base + (anthropic ? '/v1/models' : '/models'))
  const signal = AbortSignal.timeout(9000)
  const ids = new Set<string>()
  try {
    for (let page = 0; page < 10; page++) {
      const response = await guardedFetch(url.href, { headers, signal, redirect: 'error' })
      const { data, has_more, last_id } = await readPage(response)
      for (const { id } of data) {
        if (/^[\x21-\x7e]{1,200}$/.test(id) && !id.includes(key)) ids.add(id)
        if (ids.size === 2000) break
      }
      if (!anthropic || !has_more || !last_id || ids.size === 2000 || url.searchParams.get('after_id') === last_id) break
      url.searchParams.set('after_id', last_id)
    }
  } catch (error) {
    if (error instanceof CatalogError) throw error
    if (error instanceof UnsafeUrlError) throw new CatalogError('Use a public HTTPS endpoint permitted by LLM_ALLOWED_HOSTS.')
    throw new CatalogError('Could not load models. Check the URL or enter a model ID manually.')
  }
  return [...ids].sort()
}
