import { afterAll, expect, it } from 'vitest'
import { createScenarioDatabase } from './helpers/scenario-db'

const fixture = await createScenarioDatabase()
const { app } = await import('../src/index')
const { env } = await import('../src/env')
const { sql } = await import('../src/db/client')
const { refreshSystemSettings } = await import('../src/services/system-settings')
const { resolveSystemLlmConfig, resolveLlmConfig } = await import('../src/services/llm-config')
const { rotateStoredSecrets } = await import('../src/services/secret-rotation')
const url = '/admin/system/settings'

afterAll(async () => {
  await sql.end()
  await fixture.dispose()
})

async function settings(changes?: unknown, revision = 0, status = 200) {
  const response = await app.request(url, {
    method: changes ? 'PATCH' : 'GET', headers: { 'x-admin-token': env.ADMIN_TOKEN, 'content-type': 'application/json' },
    body: changes ? JSON.stringify({ revision, changes }) : undefined,
  })
  expect(response.status).toBe(status)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const text = await response.text()
  expect(text).not.toContain('new-private-key')
  expect(text).not.toContain(env.ADMIN_TOKEN)
  expect(text).not.toContain('enc:v1:')
  return JSON.parse(text)
}

it('restricts the settings endpoint to host admins and rejects unsafe or invalid edits atomically', async () => {
  for (const method of ['GET', 'PATCH']) {
    expect((await app.request(url, { method, headers: { authorization: 'Bearer org-key' } })).status).toBe(401)
  }
  const initial = await settings()
  expect(initial.fields).toContainEqual(expect.objectContaining({ key: 'AGENT_MAX_TOOL_ROUNDS', value: 4, overridden: false }))
  for (const invalid of [
    { ADMIN_TOKEN: 'replacement' }, { EMBEDDING_DIM: 128 }, { DATABASE_URL: 'postgres://other' },
    { RATE_LIMIT_PER_ORG: '1' }, { AGENT_TOOLS_ENABLED: 1 }, { AGENT_MAX_TOOL_ROUNDS: 9 },
    { OPENAI_API_KEY: 'bad key' }, { API_TOOL_ALLOWED_HOSTS: 'https://example.com' },
    { RETRIEVAL_MIN_SIMILARITY: 1.1 }, { MAX_BODY_BYTES: 1 }, { SCHEDULE_POLL_INTERVAL_MS: 0 },
  ]) await settings({ ORG_MAX_DOCUMENTS: 72, ...invalid }, 0, 400)
  expect(await settings()).toEqual(initial)
})

it('applies live overrides, encrypts keys, handles stale edits and restores deployment defaults', async () => {
  const original = { ...env }
  const changes = {
    LLM_DEFAULT_PROVIDER: 'openai', LLM_DEFAULT_MODEL: 'user-configured', OPENAI_API_KEY: 'new-private-key',
    AGENT_ROUTING_ENABLED: true, API_TOOL_ALLOWED_HOSTS: 'a.example.com, b.example.com',
    ORG_MAX_DOCUMENTS: 500, MAX_BODY_BYTES: 65536, RETRIEVAL_MIN_SIMILARITY: 0.45,
  }
  const [legacy] = await sql`INSERT INTO organizations(name, api_key_hash, llm_api_key)
    VALUES ('Legacy', 'test-hash', 'legacy-credential') RETURNING id`
  const saved = await settings(changes)
  expect(await resolveLlmConfig(legacy!.id)).toMatchObject({ provider: original.LLM_DEFAULT_PROVIDER, apiKey: 'legacy-credential' })
  expect(saved.revision).toBe(1)
  expect(saved.fields).toContainEqual(expect.objectContaining({ key: 'OPENAI_API_KEY', configured: true, value: null }))
  expect(await resolveSystemLlmConfig()).toMatchObject({ model: 'user-configured', apiKey: 'new-private-key' })
  expect(env.API_TOOL_ALLOWED_HOSTS).toEqual(['a.example.com', 'b.example.com'])
  expect(env.AGENT_ROUTING_ENABLED).toBe(true)
  expect(env.ORG_MAX_DOCUMENTS).toBe(500)
  const [stored] = await sql`SELECT * FROM system_settings`
  expect(stored!.provider_keys).toMatch(/^enc:v1:/)
  expect(JSON.stringify(stored)).not.toContain('new-private-key')
  const [business] = await sql`INSERT INTO organizations(name, api_key_hash)
    VALUES ('New', 'new-test-hash') RETURNING id`
  const response = await app.request('/organizations/llm', {
    method: 'PUT', headers: { 'x-admin-token': env.ADMIN_TOKEN, 'x-riwaq-organization-id': business!.id, 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'business-credential' }),
  })
  expect(response.status).toBe(200)
  const counts = await rotateStoredSecrets(sql, { oldKey: env.SECRET_ENCRYPTION_KEY, newKey: Buffer.alloc(32, 9).toString('base64'), dryRun: true })
  expect(counts.systemProviderKeys).toBe(1)
  const oversized = () => app.request(url, { method: 'PATCH', body: ' '.repeat(65537), headers: { 'x-admin-token': env.ADMIN_TOKEN } })
  expect((await oversized()).status).toBe(413)
  await settings({ ORG_MAX_DOCUMENTS: 10 }, 0, 409)
  expect(await settings()).toEqual(saved)
  // Simulate a committed edit on a second replica.
  await sql`UPDATE system_settings SET revision=2, overrides=overrides || '{"ORG_MAX_DOCUMENTS":77}'::jsonb`
  await refreshSystemSettings()
  expect(env.ORG_MAX_DOCUMENTS).toBe(77)
  await settings(Object.fromEntries(Object.keys(changes).map(key => [key, null])), 2)
  expect(env).toEqual(original)
  expect(await resolveLlmConfig(business!.id)).toMatchObject({ provider: 'openai', apiKey: 'business-credential' })
  expect((await oversized()).status).toBe(400)
})

it('uses the selected chat URL, isolates organization keys and resets endpoints with their keys', async () => {
  const original = { ...env }
  const { revision } = await settings()
  const [org] = await sql`INSERT INTO organizations(name, api_key_hash, llm_provider, llm_api_key)
    VALUES ('Private key', 'own-key', 'openai', 'owned-by-org') RETURNING id`
  await settings({ OPENAI_BASE_URL: 'https://1.1.1.1/v1' }, revision, 400)
  const openai = { LLM_DEFAULT_PROVIDER: 'openai', OPENAI_API_KEY: 'new-private-key', OPENAI_BASE_URL: 'https://1.1.1.1/v1' }
  await settings(openai, revision)
  expect(await resolveSystemLlmConfig()).toMatchObject({ baseURL: openai.OPENAI_BASE_URL, apiKey: openai.OPENAI_API_KEY, guardEgress: true })
  expect(await resolveLlmConfig(org!.id)).toMatchObject({ baseURL: original.OPENAI_BASE_URL, apiKey: 'owned-by-org' })
  await settings({ OPENAI_BASE_URL: 'https://1.1.1.1/other' }, revision + 1, 400)
  const anthropic = { LLM_DEFAULT_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'new-private-key-2', ANTHROPIC_BASE_URL: 'https://8.8.8.8/v1' }
  await settings(anthropic, revision + 1)
  expect(await resolveSystemLlmConfig()).toMatchObject({ baseURL: 'https://8.8.8.8', apiKey: anthropic.ANTHROPIC_API_KEY, guardEgress: true })
  await settings(Object.fromEntries(Object.keys({ ...openai, ...anthropic }).map(key => [key, null])), revision + 2)
  expect(env).toEqual(original)
})
