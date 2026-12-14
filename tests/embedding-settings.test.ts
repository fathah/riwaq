import { afterAll, expect, it, vi } from 'vitest'
import { createScenarioDatabase } from './helpers/scenario-db'

// Use a real, supported dimension for both MiniLM and Workers AI.
vi.stubEnv('EMBEDDING_DIM', '384')
const fixture = await createScenarioDatabase()
const { app } = await import('../src/index')
const { env } = await import('../src/env')
const { sql } = await import('../src/db/client')
const { systemEmbeddingConfig, embedOne } = await import('../src/lib/embeddings')
const { checkEmbeddingIndex } = await import('../src/services/embedding-index')
const { refreshSystemSettings } = await import('../src/services/system-settings')
const key = 'private-embedding-secret'
const account = 'a'.repeat(32)
const vector = [1, ...Array(383).fill(0)]

afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await sql.end()
  await fixture.dispose()
})

async function edit(revision: number, changes: object, status = 200) {
  const response = await app.request('/admin/system/settings', {
    method: 'PATCH', headers: { 'x-admin-token': env.ADMIN_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ revision, changes }),
  })
  const text = await response.text()
  expect(text).not.toContain(key)
  expect(response.status, text.slice(0, 160)).toBe(status)
  return JSON.parse(text)
}

it('binds keys to the selected provider and endpoint, and protects populated indexes', async () => {
  const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [{ embedding: vector }] }))
  vi.stubGlobal('fetch', request)
  const openai = { EMBEDDINGS_API_KEY: key, EMBEDDINGS_PROVIDER: 'openai', EMBEDDINGS_MODEL: 'test-model' }
  for (const url of ['http://example.com', 'https://127.0.0.1', 'https://user:pass@example.com', 'https://example.com/v1?key=x', 'https://example.com/v1/embeddings']) {
    await edit(0, { ...openai, EMBEDDINGS_BASE_URL: url }, 400)
  }
  await edit(0, { EMBEDDINGS_MODEL: '/tmp/model' }, 400)
  await edit(0, { EMBEDDINGS_PROVIDER: 'openai' }, 400)
  await edit(0, { EMBEDDINGS_PROVIDER: 'cloudflare', CLOUDFLARE_ACCOUNT_ID: 'bad', CLOUDFLARE_API_TOKEN: key }, 400)
  // Public literal avoids a DNS lookup. All transport is mocked.
  const url = 'https://1.1.1.1/v1'
  const saved = await edit(0, { ...openai, EMBEDDINGS_BASE_URL: url + '/' })
  expect(saved.fields).toContainEqual(expect.objectContaining({ key: 'EMBEDDINGS_API_KEY', configured: true, value: null }))
  expect(request).not.toHaveBeenCalled()
  await embedOne('sample')
  expect(request.mock.calls[0]?.[0]).toBe(url + '/embeddings')
  expect(request.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', dispatcher: expect.anything(), headers: { Authorization: 'Bearer ' + key } })
  expect(JSON.parse(String(request.mock.calls[0]?.[1].body))).toMatchObject({ model: 'test-model', dimensions: 384 })
  await edit(1, { EMBEDDINGS_BASE_URL: 'https://1.1.1.1/other' }, 400)
  await edit(1, { EMBEDDINGS_PROVIDER: 'voyage' }, 400)
  await edit(1, { EMBEDDINGS_PROVIDER: null })
  expect(systemEmbeddingConfig().provider).toBe('local')
  expect(env.EMBEDDINGS_API_KEY).toBe('')
  const cf = { CLOUDFLARE_API_TOKEN: key, EMBEDDINGS_PROVIDER: 'cloudflare', CLOUDFLARE_ACCOUNT_ID: account }
  await edit(2, cf)
  await checkEmbeddingIndex(sql)
  await embedOne('sample')
  expect(request.mock.calls[1]?.[0]).toBe('https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/v1/embeddings')
  expect(request.mock.calls[1]?.[1].headers).toMatchObject({ Authorization: 'Bearer ' + key })
  await edit(3, { CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32) }, 400)
  await edit(3, { EMBEDDINGS_PROVIDER: 'local' })
  await checkEmbeddingIndex(sql)
  expect(await sql`SELECT * FROM embedding_index_state`).toHaveLength(0)
  await edit(4, cf)
  const [org] = await sql`INSERT INTO organizations (name, api_key_hash) VALUES ('Fixture', 'hash') RETURNING id`
  await sql`INSERT INTO end_users(org_id, id) VALUES (${org!.id}, 'customer')`
  await sql`INSERT INTO memories (org_id, fact, end_user_id, embedding)
    VALUES (${org!.id}, 'example', 'customer', ${JSON.stringify(vector)}::vector)`
  await edit(5, openai, 409)
  await edit(5, { EMBEDDINGS_PROVIDER: null }, 409)
  const rotated = await edit(5, { CLOUDFLARE_API_TOKEN: key + '-2' })
  expect(rotated.fields).toContainEqual(expect.objectContaining({ key: 'EMBEDDINGS_PROVIDER', value: 'cloudflare', locked: true }))
  const [row] = await sql`SELECT * FROM system_settings`
  expect(JSON.stringify(row)).not.toContain(key)
  expect(row!.provider_keys).toMatch(/^enc:v1:/)
  await sql`UPDATE system_settings SET revision = revision + 1`
  await refreshSystemSettings()
  await checkEmbeddingIndex(sql)
  expect(env.CLOUDFLARE_API_TOKEN).toBe(key + '-2')
  expect(request).toHaveBeenCalledTimes(2)
})
