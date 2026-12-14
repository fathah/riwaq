import { createMiddleware } from 'hono/factory'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { organizations } from '../db/schema'
import { hashApiKey } from '../lib/api-key'
import { cacheGet, cacheSet } from '../lib/cache'
import { checkRateLimit } from '../lib/rate-limit'
import { env } from '../env'
import type { AppEnv } from '../types'
import { hasValidAdminToken } from '../lib/admin-auth'
import { releaseAfterStream } from '../lib/stream-lifecycle'
import { verifyEndUserToken, type EndUserClaims } from '../lib/end-user-token'
import { isUuid } from '../lib/uuid'

const inFlightByOrg = new Map<string, number>()

function customerRoute(method: string, path: string): boolean {
  if (method === 'GET' && /^\/knowledge-bases\/[^/]+$/.test(path)) return false
  if (method === 'GET' && /^\/agents\/[^/]+\/learned-skills$/.test(path)) return true
  if (method === 'DELETE' && /^\/agents\/[^/]+\/learned-skills\/[^/]+$/.test(path)) return true
  if (method === 'POST' && (/^\/agents\/[^/]+\/chat$/.test(path) || path === '/v1/chat/completions' || /^\/messages\/[^/]+\/feedback$/.test(path))) return true
  if (/^\/agents\/[^/]+\/(customer-knowledge-bases|knowledge-bases)$/.test(path)) return method === 'GET' || (method === 'POST' && path.endsWith('/customer-knowledge-bases'))
  if (path === '/knowledge-bases') return method === 'GET'
  if (/^\/knowledge-bases\/[^/]+(?:\/documents(?:\/[^/]+)?)?$/.test(path)) return ['GET', 'POST', 'DELETE'].includes(method)
  if (/^\/agents\/[^/]+\/schedules(?:\/[^/]+(?:\/(?:runs|retry))?)?$/.test(path)) return ['GET', 'POST', 'DELETE'].includes(method)
  return false
}

// Resolves the request's API key to an org and pins `orgId` on the context, then
// applies a per-org rate limit. Every protected route runs through this, so
// handlers can trust c.get('orgId') and every tenant is rate-limited by default.
export const orgAuth = createMiddleware<AppEnv>(async (c, next) => {
  // Mounted subrouters can contribute overlapping wildcard middleware. Only the
  // first trusted auth layer resolves identity and charges request capacity.
  if (c.get('orgId')) {
    await next()
    return
  }
  const selectedOrgId = c.req.header('x-riwaq-organization-id')?.trim()
  const header = c.req.header('authorization')
  const key = header?.startsWith('Bearer ') ? header.slice(7).trim() : c.req.header('x-api-key')
  let orgId: string | undefined
  let adminScoped = false
  let customer: EndUserClaims | undefined
  const explicitIdentity = c.req.header('x-end-user-token')
  const bearerIdentity = key?.split('.').length === 2 ? key : undefined
  if (explicitIdentity && bearerIdentity && explicitIdentity !== bearerIdentity) return c.json({error:'conflicting customer credentials'},401)
  const identityToken = explicitIdentity ?? bearerIdentity
  if (identityToken) {
    try { customer = verifyEndUserToken(identityToken) }
    catch { return c.json({ error: 'invalid end-user token' }, 401) }
    if (!customerRoute(c.req.method, c.req.path)) return c.json({ error: 'Operator access required' }, 403)
    if (selectedOrgId) return c.json({ error: 'End-user credentials cannot select an organization' }, 403)
    // Normalize bearer customer tokens for every existing route-level scope
    // guard. This also supports OpenAI SDK api_key without a tenant operator key.
    if (!explicitIdentity) c.req.raw.headers.set('x-end-user-token',identityToken)
  }

  if (selectedOrgId) {
    if (!hasValidAdminToken(c)) return c.json({ error: 'valid admin token required for organization selection' }, 401)
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, selectedOrgId)).limit(1)
    if (!org) return c.json({ error: 'organization not found' }, 404)
    orgId = org.id
    adminScoped = true
  } else if ((!key || key === identityToken) && customer) {
    if (!isUuid(customer.orgId)) return c.json({ error: 'invalid end-user organization' }, 401)
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, customer.orgId)).limit(1)
    if (!org) return c.json({ error: 'invalid end-user organization' }, 401)
    orgId = org.id
  } else if (!key) {
    return c.json({ error: 'missing API key (use Authorization: Bearer <key>)' }, 401)
  } else {
    // Resolve org by API-key hash. Cache the hash→orgId mapping in DragonflyDB so the
    // hot auth path skips a DB round-trip (short TTL bounds staleness of any revocation).
    const hash = hashApiKey(key)
    const cacheKey = `auth:${hash}`
    orgId = (await cacheGet<string>(cacheKey)) ?? undefined
    if (!orgId) {
      const [org] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.apiKeyHash, hash))
        .limit(1)
      if (!org) return c.json({ error: 'invalid API key' }, 401)
      orgId = org.id
      await cacheSet(cacheKey, orgId)
    }
  }

  if (customer && customer.orgId !== orgId) return c.json({ error: 'end-user token belongs to another organization' }, 401)

  // Per-org fixed-window rate limit.
  const rl = await checkRateLimit(`org:${orgId}`, env.RATE_LIMIT_PER_ORG, env.RATE_LIMIT_WINDOW_SECONDS)
  c.header('X-RateLimit-Limit', String(env.RATE_LIMIT_PER_ORG))
  c.header('X-RateLimit-Remaining', String(rl.remaining))
  if (!rl.allowed) {
    c.header('Retry-After', String(rl.retryAfter))
    return c.json({ error: 'rate limit exceeded' }, 429)
  }

  const inFlight = inFlightByOrg.get(orgId) ?? 0
  if (inFlight >= env.MAX_CONCURRENT_REQUESTS_PER_ORG) {
    c.header('Retry-After', '1')
    return c.json({ error: 'organization concurrency limit exceeded' }, 429)
  }

  c.set('orgId', orgId)
  c.set('adminScoped', adminScoped)
  if (customer) c.set('endUserId', customer.sub)
  inFlightByOrg.set(orgId, inFlight + 1)
  let streamOwnsSlot = false
  const release = () => {
    const remaining = (inFlightByOrg.get(orgId) ?? 1) - 1
    if (remaining <= 0) inFlightByOrg.delete(orgId)
    else inFlightByOrg.set(orgId, remaining)
  }
  try {
    await next()
    if (c.res.headers.get('content-type')?.startsWith('text/event-stream') && c.res.body) {
      c.res = releaseAfterStream(c.res, release)
      streamOwnsSlot = true
    }
  } finally {
    if (!streamOwnsSlot) release()
  }
})
