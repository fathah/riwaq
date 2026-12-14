import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { app } from '../src/index'
import { migrate } from '../src/db/migrate'
import { sql } from '../src/db/client'
import { resolvePlatformUser } from '../src/services/users'

vi.mock('../src/lib/embeddings', () => ({
  EMBEDDING_DIM: 8,
  embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]),
  embedOne: async () => [1, 0, 0, 0, 0, 0, 0, 0],
}))

async function api(method: string, path: string, key?: string, body?: unknown) {
  const response = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: response.status, json: await response.json().catch(() => null) as any }
}

async function organization(name: string) {
  const created = await api('POST', '/organizations', 'test-admin-token', { name })
  const agent = await api('POST', '/agents', created.json.apiKey, { name: `${name}-agent` })
  return { orgId: created.json.id as string, key: created.json.apiKey as string, agentId: agent.json.agent.id as string }
}

beforeAll(async () => { await migrate() })
afterAll(async () => { await sql.end({ timeout: 5 }) })

describe('organization users', () => {
  it('rejects unreachable messaging identifiers instead of claiming a successful connection', async () => {
    const { key } = await organization('channel-identifiers')
    for (const link of [
      { provider: 'telegram', externalUserId: '@someone' },
      { provider: 'telegram', externalUserId: '88', namespace: 'wrong-namespace' },
      { provider: 'whatsapp', externalUserId: '919876543210' },
      { provider: 'whatsapp', externalUserId: 'not-a-number', namespace: '600000000000001' },
    ]) {
      expect((await api('POST', '/users/connect', key, { userId: 'customer', ...link })).status).toBe(400)
    }
    expect((await api('GET', '/users/customer', key)).status).toBe(404)
  })

  it('searches only the selected business, ranks exact IDs first and treats wildcard characters literally', async () => {
    const first = await organization('directory-a')
    const second = await organization('directory-b')
    for (const [key, userId, displayName] of [
      [first.key, 'order-17', 'Customer 1'],
      [first.key, 'another-customer', 'Order-17 %_ returns'],
      [second.key, 'other-store', 'Order-17 private'],
    ] as const) {
      expect((await api('POST', '/users/connect', key, { userId, displayName })).status).toBe(200)
    }
    expect((await api('GET', '/users?search=order-17&limit=1', first.key)).json).toMatchObject([{id:'order-17'}])
    expect((await api('GET', '/users?search=order-17&offset=1', first.key)).json).toMatchObject([{id:'another-customer'}])
    expect((await api('GET', '/users?search=%25_', first.key)).json).toMatchObject([{id:'another-customer'}])
  })

  it('does not silently claim a business ID, a detached account, or an ID retired by merging', async () => {
    const first = await organization('collision-a')
    const second = await organization('collision-b')
    const linked = { provider: 'telegram', externalUserId: '7888' }
    const lookup = (orgId: string) => resolvePlatformUser({ orgId, ...linked, fallbackUserId: 'telegram:7888' })
    await api('POST', '/users/connect', first.key, { userId: 'telegram:7888', displayName: 'An existing customer' })
    const [actor, concurrent] = await Promise.all([lookup(first.orgId), lookup(first.orgId)])
    expect(actor).toEqual(concurrent)
    expect(actor).not.toBe('telegram:7888')
    expect((await api('GET', '/users/telegram%3A7888', first.key)).json.identities).toHaveLength(0)
    const original = await lookup(second.orgId)
    expect(original).toEqual('telegram:7888')
    const merge = await api('POST', '/users/connect', second.key, { userId: 'crm-888', ...linked, mergeExisting: true })
    expect(merge.status).toBe(200)
    expect(await lookup(second.orgId)).toBe('crm-888')
    expect((await api('DELETE', '/users/crm-888/identities/'+merge.json.identity.id, second.key)).status).toBe(200)
    const newOwner = await lookup(second.orgId)
    expect(newOwner).not.toBe('crm-888')
    expect(newOwner).not.toBe(original)
    expect(await lookup(first.orgId)).toBe(actor)
  })

  it('idempotently connects a business user to an external identity', async () => {
    const first = await organization('users-connect')
    const input = {
      userId: 'customer_4821',
      displayName: 'Amina Rahman',
      provider: 'shopify',
      namespace: 'store_in',
      externalUserId: 'gid://shopify/Customer/42',
    }
    expect(await api('POST', '/users/connect', first.key, input)).toMatchObject({
      status: 200,
      json: { userId: 'customer_4821', mergedFrom: null, identity: { provider: 'shopify', namespace: 'store_in' } },
    })
    expect((await api('POST', '/users/connect', first.key, input)).status).toBe(200)
    expect(await resolvePlatformUser({
      orgId: first.orgId,
      provider: 'shopify',
      namespace: 'store_in',
      externalUserId: 'gid://shopify/Customer/42',
      fallbackUserId: 'shopify:42',
    })).toBe('customer_4821')

    const detail = await api('GET', '/users/customer_4821', first.key)
    expect(detail.json.user).toMatchObject({ id: 'customer_4821', displayName: 'Amina Rahman', identityCount: 1 })
    expect(detail.json.identities).toHaveLength(1)
    expect((await api('GET', '/users', first.key)).json).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'customer_4821', identityCount: 1 }),
    ]))

    const second = await organization('users-connect-other')
    expect((await api('GET', '/users/customer_4821', second.key)).status).toBe(404)
    // The same provider identity is valid in another organization.
    expect((await api('POST', '/users/connect', second.key, input)).status).toBe(200)
  })

  it('migrates an auto-created platform user and durable memories when linked later', async () => {
    const { key, agentId } = await organization('users-merge')
    await api('POST', '/users/connect', key, {
      userId: 'telegram:99',
      provider: 'telegram',
      externalUserId: '99',
    })
    const memory = await api('POST', `/agents/${agentId}/memories`, key, {
      endUserId: 'telegram:99',
      fact: 'Prefers delivery after 6 PM',
    })
    expect(memory.status).toBe(201)

    const conflict = await api('POST', '/users/connect', key, {
      userId: 'customer_99',
      provider: 'telegram',
      externalUserId: '99',
    })
    expect(conflict.status).toBe(409)

    const merged = await api('POST', '/users/connect', key, {
      userId: 'customer_99',
      displayName: 'Telegram Customer',
      provider: 'telegram',
      externalUserId: '99',
      mergeExisting: true,
    })
    expect(merged).toMatchObject({ status: 200, json: { userId: 'customer_99', mergedFrom: 'telegram:99' } })
    expect((await api('GET', '/users/telegram%3A99', key)).status).toBe(404)

    const memories = await api('GET', '/users/customer_99/memories', key)
    expect(memories.status).toBe(200)
    expect(memories.json).toEqual([
      expect.objectContaining({ agentId, agentName: 'users-merge-agent', endUserId: 'customer_99', fact: 'Prefers delivery after 6 PM' }),
    ])
    expect(JSON.stringify(memories.json)).not.toContain('embedding')
  })

  it('fills missing profile fields on merge and preserves existing business choices', async () => {
    const { key, orgId } = await organization('channel-profiles')
    for (const externalUserId of ['107', '108']) {
      const displayName = 'Sender ' + externalUserId
      const link = { provider: 'telegram', externalUserId }
      await api('POST', '/users/connect', key, { userId: externalUserId, displayName, ...link })
      const timezone = externalUserId === '107' ? 'Asia/Kolkata' : 'UTC'
      await sql`UPDATE end_users SET timezone = ${timezone} WHERE id = ${externalUserId} AND org_id = ${orgId}`
      expect((await api('POST', '/users/connect', key, { userId: 'customer', mergeExisting: true, ...link })).status).toBe(200)
      expect(await sql`SELECT display_name, timezone FROM end_users WHERE id = 'customer' AND org_id = ${orgId}`)
        .toEqual([{ display_name: 'Sender 107', timezone: 'Asia/Kolkata' }])
    }
  })

  it('auto-registers canonical users when memory is created directly', async () => {
    const { key, agentId } = await organization('users-auto-register')
    expect((await api('POST', `/agents/${agentId}/memories`, key, {
      endUserId: 'commerce-user-7',
      fact: 'Usually orders medium shirts',
    })).status).toBe(201)
    expect((await api('GET', '/users/commerce-user-7', key)).json.user).toMatchObject({
      id: 'commerce-user-7', memoryCount: 1,
    })
  })
})
