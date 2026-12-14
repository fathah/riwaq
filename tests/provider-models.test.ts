import { afterEach, expect, it, vi } from 'vitest'
import { systemRoute } from '../src/routes/system'
import { env } from '../src/env'

const path = '/admin/system/models'
const token = 'catalog-private-key'
const headers = { 'x-admin-token': env.ADMIN_TOKEN, 'content-type': 'application/json' }
const baseUrl = 'https://1.1.1.1/v1'
const original = { ...env }
const request = (body: object) => systemRoute.request(path, { method: 'POST', headers, body: JSON.stringify(body) })

afterEach(() => {
  vi.unstubAllGlobals()
  Object.assign(env, original)
})

it('only lists IDs for admins and scopes stored keys to an exact endpoint', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => Response.json({
    data: [{ id: 'beta', owner: token }, { id: 'alpha' }, { id: 'alpha' }, { id: token }],
  }))
  vi.stubGlobal('fetch', fetch)
  Object.assign(env, { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: token })
  expect((await systemRoute.request(path, { method: 'POST' })).status).toBe(401)
  const query = { provider: 'openai', baseUrl }
  const response = await request(query)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ models: ['alpha', 'beta'] })
  expect(fetch.mock.calls[0]?.[0]).toBe(baseUrl + '/models')
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ headers: { Authorization: 'Bearer ' + token }, redirect: 'error', dispatcher: expect.anything() })
  expect((await request({ ...query, baseUrl: baseUrl + '/other' })).status).toBe(400)
  expect((await request({ ...query, apiKey: token, baseUrl: 'https://127.0.0.1' })).status).toBe(400)
  expect((await request({ ...query, apiKey: token, baseUrl: baseUrl + '?key=secret' })).status).toBe(400)
  env.LLM_ALLOWED_HOSTS = ['allowed.example']
  expect((await request(query)).status).toBe(400)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('loads paginated Anthropic models with a draft key without persisting it', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-one' }], has_more: true, last_id: 'claude-one' }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-two' }], has_more: false }))
    .mockResolvedValueOnce(new Response(token, { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  const query = { provider: 'anthropic', baseUrl, apiKey: token }
  expect(await (await request(query)).json()).toEqual({ models: ['claude-one', 'claude-two'] })
  expect(fetch.mock.calls[0]?.[0]).toBe(baseUrl + '/models')
  expect(fetch.mock.calls[1]?.[0]).toBe(baseUrl + '/models?after_id=claude-one')
  expect(fetch.mock.calls[0]?.[1].headers).toEqual({ 'x-api-key': token, 'anthropic-version': '2023-06-01' })
  expect(env.ANTHROPIC_API_KEY).toBe(original.ANTHROPIC_API_KEY)
  const error = await request(query)
  expect(error.status).toBe(400)
  expect(await error.text()).not.toContain(token)
})
