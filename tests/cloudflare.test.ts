import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/env', () => ({ env: {
  EMBEDDINGS_PROVIDER: 'cloudflare', EMBEDDING_DIM: 384,
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'fixture-token', EMBEDDINGS_API_KEY: 'other-key',
} }))
import { embed, embedOne, systemEmbeddingConfig } from '../src/lib/embeddings'

afterEach(() => vi.unstubAllGlobals())

describe('Cloudflare Qwen3 embeddings', () => {
  it('uses the Workers AI endpoint, preserves batch order and normalizes the selected prefix', async () => {
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      const {input} = JSON.parse(String(init.body))
      return Response.json({ data: input.map((_: string, i: number) => ({ index: i, embedding: [3 + i, 4, ...Array(1022).fill(0)] })).reverse() })
    })
    vi.stubGlobal('fetch', request)
    expect(systemEmbeddingConfig()).toMatchObject({ provider: 'cloudflare', model: '@cf/qwen/qwen3-embedding-0.6b', dimensions: 384 })
    const vectors = await embed(Array.from({ length: 17 }, (_, i) => 'document ' + i))
    expect(vectors.length).toBe(17)
    expect(vectors[0]).toHaveLength(384)
    expect(vectors[0]?.slice(0, 2)).toEqual([0.6, 0.8])
    expect(vectors[1]?.[0]).toBeGreaterThan(0.6)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0]?.[0]).toBe('https://api.cloudflare.com/client/v4/accounts/' + 'a'.repeat(32) + '/ai/v1/embeddings')
    expect(request.mock.calls[0]?.[1]).toMatchObject({redirect: 'error', headers: { Authorization: 'Bearer fixture-token' }})
    expect(JSON.parse(String(request.mock.calls[1]?.[1].body))).toEqual({model:'@cf/qwen/qwen3-embedding-0.6b',input:['document 16'],dimensions:384})
    await embedOne('question')
    expect(JSON.parse(String(request.mock.calls[2]?.[1].body)).input[0]).toContain('Query:question')
  })

  it('rejects bad sizes, missing results, zero vectors and unsuccessful envelopes', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    for (const data of [[{embedding:[1]}], [], [{embedding:Array(1024).fill(0)}], [{index:1,embedding:Array(1024).fill(1)}]]) {
      request.mockResolvedValueOnce(Response.json({data}))
      await expect(embedOne('sample')).rejects.toThrow()
    }
    request.mockResolvedValueOnce(Response.json({success:false, data:[{embedding:Array(1024).fill(1)}]}))
    await expect(embedOne('sample')).rejects.toThrow()
  })
})
