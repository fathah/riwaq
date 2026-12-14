import { Hono } from 'hono'
import { z } from 'zod'
import { and, asc, desc, eq, isNull, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { organizations } from '../db/schema'
import { orgAuth } from '../middleware/auth'
import { randomBytes } from 'node:crypto'
import { generateApiKey, hashApiKey, apiKeyPrefix } from '../lib/api-key'
import { assertPublicUrl, UnsafeUrlError } from '../lib/url-guard'
import { encryptSecret, encryptionEnabled } from '../lib/crypto'
import { checkRateLimit } from '../lib/rate-limit'
import { invalidateLlmConfig } from '../services/llm-config'
import { env } from '../env'
import { clearLlmClientCache } from '../lib/llm'
import type { AppEnv } from '../types'
import { getUsageSnapshot } from '../services/usage'
import { adminAuth, hasValidAdminToken } from '../lib/admin-auth'
import { InvalidProviderApiKeyError, normalizeProviderApiKey } from '../lib/provider-api-key'

export const organizationsRoute = new Hono<AppEnv>()

const createSchema = z.object({ name: z.string().min(1).max(200) })

function clientIp(c: { req: { header: (n: string) => string | undefined } }): string {
  const xff = c.req.header('x-forwarded-for')
  return (xff ? xff.split(',')[0]!.trim() : '') || 'unknown'
}

// Bootstrap an org. Gated by ADMIN_TOKEN when set (admin-provisioned signup);
// otherwise open but per-IP rate-limited. Returns the API key ONCE — the DB keeps
// only its hash, so this is the sole moment the raw key exists.
organizationsRoute.post('/organizations', async (c) => {
  // Admin gate: in production set ADMIN_TOKEN so signup isn't a public free-for-all.
  if (env.ADMIN_TOKEN) {
    if (!hasValidAdminToken(c)) return c.json({ error: 'admin token required to create organizations' }, 401)
  } else {
    // Open signup → cap abuse per IP.
    const rl = await checkRateLimit(`signup:${clientIp(c)}`, env.RATE_LIMIT_SIGNUP_PER_IP, env.RATE_LIMIT_WINDOW_SECONDS)
    if (!rl.allowed) {
      c.header('Retry-After', String(rl.retryAfter))
      return c.json({ error: 'too many signups from this address' }, 429)
    }
  }

  const body = await c.req.json().catch(() => ({}))
  const parsed = createSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  const apiKey = generateApiKey()
  const [org] = await db
    .insert(organizations)
    .values({ name: parsed.data.name, apiKeyHash: hashApiKey(apiKey), apiKeyPrefix: apiKeyPrefix(apiKey) })
    .returning({ id: organizations.id, name: organizations.name, createdAt: organizations.createdAt })

  return c.json({ ...org!, apiKey }, 201)
})

// ADMIN: list and rename organizations without exposing API-key hashes or LLM
// credentials. Admin-scoped organization selection is handled by orgAuth using
// X-Riwaq-Organization-ID, so switching never rotates an integration's API key.
organizationsRoute.get('/admin/organizations', adminAuth, async (c) => {
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      createdAt: organizations.createdAt,
      apiKeyPrefix: organizations.apiKeyPrefix,
      llmProvider: organizations.llmProvider,
      llmModel: organizations.llmModel,
    })
    .from(organizations)
    .orderBy(organizations.createdAt)
  return c.json(rows.map((org) => ({
    id: org.id,
    name: org.name,
    createdAt: org.createdAt,
    apiKeyPrefix: org.apiKeyPrefix,
    llm: { provider: org.llmProvider, model: org.llmModel },
  })))
})

const directoryQuery = z.object({
  page: z.coerce.number().int().min(1).max(20_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).default(''),
  provider: z.enum(['all', 'default', 'anthropic', 'openai']).default('all'),
  sort: z.enum(['name', 'createdAt']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  id: z.string().uuid().optional(),
})

// Keep the original array response for integrations using /admin/organizations.
organizationsRoute.get('/admin/organization-directory', adminAuth, async c => {
  const parsed = directoryQuery.safeParse(c.req.query())
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const { page, limit, search, provider, sort, order, id } = parsed.data
  const where = and(
    id ? eq(organizations.id, id) : undefined,
    search ? or(
      sql`strpos(lower(${organizations.name}), lower(${search})) > 0`,
      sql`strpos(${organizations.id}::text, lower(${search})) > 0`,
    ) : undefined,
    provider === 'all' ? undefined : provider === 'default'
      ? isNull(organizations.llmProvider) : eq(organizations.llmProvider, provider),
  )
  const direction = order === 'asc' ? asc : desc
  const column = sort === 'name' ? sql`lower(${organizations.name})` : organizations.createdAt
  const [total, rows] = await Promise.all([
    db.$count(organizations, where),
    db.select({
      id: organizations.id, name: organizations.name, createdAt: organizations.createdAt,
      llmProvider: organizations.llmProvider, llmModel: organizations.llmModel,
    }).from(organizations).where(where)
      .orderBy(direction(column), direction(organizations.id)).limit(limit).offset((page - 1) * limit),
  ])
  c.header('Cache-Control', 'no-store')
  return c.json({
    total, page, limit,
    rows: rows.map(({ llmProvider, llmModel, ...org }) => ({
      ...org, llm: { provider: llmProvider, model: llmModel },
    })),
  })
})

const renameSchema = z.object({ name: z.string().min(1).max(200) })

organizationsRoute.patch('/admin/organizations/:id', adminAuth, async (c) => {
  const parsed = renameSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)
  const [org] = await db
    .update(organizations)
    .set({ name: parsed.data.name })
    .where(eq(organizations.id, c.req.param('id')))
    .returning({ id: organizations.id, name: organizations.name, createdAt: organizations.createdAt })
  if (!org) return c.json({ error: 'organization not found' }, 404)
  return c.json(org)
})

// AUTHED: who am I? (Never echoes secrets — the org API key or the LLM key.)
organizationsRoute.get('/organizations/me', orgAuth, async (c) => {
  const orgId = c.get('orgId')
  const [org] = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      createdAt: organizations.createdAt,
      llmProvider: organizations.llmProvider,
      llmBaseUrl: organizations.llmBaseUrl,
      llmModel: organizations.llmModel,
      llmApiKey: organizations.llmApiKey,
    })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1)

  return c.json({
    id: org!.id,
    name: org!.name,
    createdAt: org!.createdAt,
    llm: {
      provider: org!.llmProvider,
      baseUrl: org!.llmBaseUrl,
      model: org!.llmModel,
      hasApiKey: !!org!.llmApiKey, // never return the key itself
    },
  })
})

organizationsRoute.get('/organizations/usage', orgAuth, async (c) => {
  return c.json(await getUsageSnapshot(c.get('orgId')))
})

// Compatibility endpoint: raw user conversations always require explicit review.
const learningSchema = z.object({ autoPromoteThreshold: z.literal(0) })

organizationsRoute.put('/organizations/learning', orgAuth, async (c) => {
  const orgId = c.get('orgId')
  const parsed = learningSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: 'Automatic publication is disabled. Set autoPromoteThreshold to 0 and review the exact shared text before publishing.' }, 400)

  const [org] = await db
    .update(organizations)
    .set({ learnedAutoPromoteThreshold: parsed.data.autoPromoteThreshold })
    .where(eq(organizations.id, orgId))
    .returning({ threshold: organizations.learnedAutoPromoteThreshold })
  return c.json({ autoPromoteThreshold: org!.threshold })
})

// AUTHED: configure the webhook the reminder scheduler posts fired reminders to.
// `url` is SSRF-validated; a signing secret is generated (or you may supply one)
// and returned ONCE — store it to verify the X-Riwaq-Signature header. Send
// url:null to disable.
const webhookSchema = z.object({
  url: z.string().url().nullable(),
  secret: z.string().min(16).max(200).optional(),
})

organizationsRoute.put('/organizations/webhook', orgAuth, async (c) => {
  const orgId = c.get('orgId')
  const parsed = webhookSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  if (parsed.data.url === null) {
    await db.update(organizations).set({ webhookUrl: null }).where(eq(organizations.id, orgId))
    return c.json({ webhook: { url: null } })
  }

  try {
    await assertPublicUrl(parsed.data.url, {
      allowInsecure: env.ALLOW_INSECURE_LLM_URLS,
    })
  } catch (err) {
    if (err instanceof UnsafeUrlError) return c.json({ error: `webhook url rejected: ${err.message}` }, 400)
    throw err
  }

  // Generate a signing secret if the caller didn't supply one. Stored encrypted.
  const secret = parsed.data.secret ?? randomBytes(24).toString('base64url')
  await db
    .update(organizations)
    .set({
      webhookUrl: parsed.data.url,
      webhookSecret: encryptSecret(secret),
      webhookSecretEncrypted: encryptionEnabled(),
    })
    .where(eq(organizations.id, orgId))

  // Returned once so the org can verify signatures; never echoed again.
  return c.json({ webhook: { url: parsed.data.url, secret } })
})

// AUTHED: configure this org's LLM. Each field is optional; send a field to set it,
// send null to clear it (falling back to the .env default). Unspecified fields keep
// their current value.
const llmSchema = z.object({
  provider: z.enum(['anthropic', 'openai']).nullable().optional(),
  baseUrl: z.string().url().nullable().optional(),
  apiKey: z.string().min(1).nullable().optional(),
  model: z.string().min(1).nullable().optional(),
})

organizationsRoute.put('/organizations/llm', orgAuth, async (c) => {
  const orgId = c.get('orgId')
  const parsed = llmSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

  // SSRF: a tenant-supplied baseUrl becomes server-side egress, so validate it
  // before storing — reject loopback/private/link-local/metadata and non-https.
  if (parsed.data.baseUrl) {
    try {
      await assertPublicUrl(parsed.data.baseUrl, {
        allowInsecure: env.ALLOW_INSECURE_LLM_URLS,
        allowedHosts: env.LLM_ALLOWED_HOSTS,
      })
    } catch (err) {
      if (err instanceof UnsafeUrlError) return c.json({ error: `baseUrl rejected: ${err.message}` }, 400)
      throw err
    }
  }

  const patch: Record<string, string | boolean | null | SQL> = {}
  if ('provider' in parsed.data) patch.llmProvider = parsed.data.provider ?? null
  if ('baseUrl' in parsed.data) patch.llmBaseUrl = parsed.data.baseUrl ?? null
  // Encrypt the tenant LLM key at rest (no-op passthrough when no master key is set).
  if ('apiKey' in parsed.data) {
    let apiKey = parsed.data.apiKey
    try {
      apiKey = apiKey ? normalizeProviderApiKey(apiKey) : null
    } catch (err) {
      if (err instanceof InvalidProviderApiKeyError) return c.json({ error: err.message }, 400)
      throw err
    }
    patch.llmApiKey = apiKey ? encryptSecret(apiKey) : null
    patch.llmApiKeyEncrypted = parsed.data.apiKey ? encryptionEnabled() : false
  }
  if ('model' in parsed.data) patch.llmModel = parsed.data.model ?? null

  if (Object.keys(patch).length === 0) return c.json({ error: 'no fields to update' }, 400)

  // Bind new credentials to the selected provider, including when inherited.
  if (patch.llmApiKey && !patch.llmProvider) {
    patch.llmProvider = parsed.data.provider === null ? env.LLM_DEFAULT_PROVIDER
      : sql`coalesce(${organizations.llmProvider}, ${env.LLM_DEFAULT_PROVIDER})`
  } else if (parsed.data.provider === null && parsed.data.apiKey === undefined) {
    // Keep the binding until the organization removes or replaces its key.
    patch.llmProvider = sql`case when ${organizations.llmApiKey} is null then null else ${organizations.llmProvider} end`
  }

  const [org] = await db
    .update(organizations)
    .set(patch)
    .where(eq(organizations.id, orgId))
    .returning({
      llmProvider: organizations.llmProvider,
      llmBaseUrl: organizations.llmBaseUrl,
      llmModel: organizations.llmModel,
      llmApiKey: organizations.llmApiKey,
    })

  // Drop cached config + provider clients so rotated credentials leave memory and
  // the next chat turn sees the change immediately.
  clearLlmClientCache()
  await invalidateLlmConfig(orgId)

  return c.json({
    llm: {
      provider: org!.llmProvider,
      baseUrl: org!.llmBaseUrl,
      model: org!.llmModel,
      hasApiKey: !!org!.llmApiKey,
    },
  })
})
