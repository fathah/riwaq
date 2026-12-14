import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { organizations } from '../db/schema'
import { env } from '../env'
import { decryptSecret } from '../lib/crypto'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { DEFAULT_MODEL, type LlmConfig, type Provider } from '../lib/llm'
import { assertPublicUrl } from '../lib/url-guard'
import { normalizeStoredProviderApiKey } from '../lib/provider-api-key'

// Legacy organization keys without an explicit provider belong to the deployment
// provider at startup. A dashboard edit must never redirect those keys.
const startupProvider = env.LLM_DEFAULT_PROVIDER
const startupUrls = { openai: env.OPENAI_BASE_URL, anthropic: env.ANTHROPIC_BASE_URL }

type AgentOverride = { provider: string | null; model: string | null }
type OrgLlmRow = {
  provider: string | null
  baseUrl: string | null
  apiKey: string | null
  apiKeyEncrypted: boolean
  model: string | null
}

const orgCacheKey = (orgId: string) => `llmcfg:${orgId}`

/** Drop the cached org LLM row (call after any write to it). */
export async function invalidateLlmConfig(orgId: string): Promise<void> {
  await cacheDel(orgCacheKey(orgId))
}

// The org's LLM row is read on every chat turn but changes rarely — cache it in
// DragonflyDB. Only the encrypted apiKey is cached (never plaintext); decryption
// happens after, in-process.
async function loadOrgLlm(orgId: string): Promise<OrgLlmRow | undefined> {
  const cached = await cacheGet<OrgLlmRow>(orgCacheKey(orgId))
  if (cached) return cached
  const [org] = await db
    .select({
      provider: organizations.llmProvider,
      baseUrl: organizations.llmBaseUrl,
      apiKey: organizations.llmApiKey,
      apiKeyEncrypted: organizations.llmApiKeyEncrypted,
      model: organizations.llmModel,
    })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1)
  if (org) await cacheSet(orgCacheKey(orgId), org)
  return org
}

/**
 * Resolve the effective LLM config in this order.
 *
 *   agent override  →  org config  →  system settings  →  deployment defaults
 */
export async function resolveLlmConfig(orgId: string, agent?: AgentOverride): Promise<LlmConfig> {
  return resolveConfig(await loadOrgLlm(orgId), agent)
}

export function resolveSystemLlmConfig(): Promise<LlmConfig> {
  return resolveConfig()
}

async function resolveConfig(org?: OrgLlmRow, agent?: AgentOverride): Promise<LlmConfig> {
  const envProvider = env.LLM_DEFAULT_PROVIDER as Provider
  const orgIntendedProvider = (org?.provider as Provider) || (org?.apiKey ? startupProvider : envProvider)
  const provider = (agent?.provider || orgIntendedProvider) as Provider

  // The org's (baseUrl, apiKey, model) form one coherent bundle tied to the org's
  // chosen provider (or the env default if the org didn't set one). They only apply
  // when the call's provider matches — otherwise an agent that overrides the provider
  // would wrongly inherit credentials/endpoint meant for a different backend.
  const orgApplies = provider === orgIntendedProvider

  const model =
    agent?.model ||
    (orgApplies ? org?.model : null) ||
    (provider === envProvider ? env.LLM_DEFAULT_MODEL : '') ||
    DEFAULT_MODEL[provider]

  const tenantBaseUrl = orgApplies ? org?.baseUrl || null : null

  // The org's stored LLM key is encrypted at rest — decrypt it here, in-process,
  // only when it actually applies to this call.
  const orgApiKey =
    orgApplies && org?.apiKey ? decryptSecret(org.apiKey, org.apiKeyEncrypted) : null
  // A business can choose a provider endpoint, but cannot redirect the host's
  // shared provider credentials. Custom endpoints use the business's own key.
  const hostEndpoint = provider === 'openai' ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL
  // An organization key without its own URL stays on the original deployment
  // endpoint even after an administrator moves the system to another provider.
  const baseURL = tenantBaseUrl || (orgApiKey ? startupUrls[provider] : hostEndpoint)
  const guardEgress = !!tenantBaseUrl || (!orgApiKey && (provider === 'openai' ? env.guardOpenAIUrl : env.guardAnthropicUrl))
  const inheritsHostKey = !tenantBaseUrl || tenantBaseUrl.replace(/\/+$/, '') === hostEndpoint.replace(/\/+$/, '')
  const rawApiKey = orgApiKey || (inheritsHostKey ? (provider === 'openai' ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY) : '')
  const apiKey = rawApiKey ? normalizeStoredProviderApiKey(rawApiKey) : rawApiKey

  // Re-resolve and revalidate tenant-controlled destinations immediately before
  // every provider call. This closes the stored-DNS drift window; production's
  // mandatory hostname allowlist remains the primary application-layer policy.
  // The guarded fetch (wired below via guardEgress) re-checks again at connect
  // time and refuses redirects.
  if (tenantBaseUrl) {
    await assertPublicUrl(baseURL!, {
      allowInsecure: env.ALLOW_INSECURE_LLM_URLS,
      allowedHosts: env.LLM_ALLOWED_HOSTS,
    })
  }

  return {
    provider,
    model,
    apiKey,
    ...(baseURL ? { baseURL } : {}),
    ...(guardEgress ? { guardEgress: true } : {}),
  }
}
