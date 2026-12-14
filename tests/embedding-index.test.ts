import postgres from 'postgres'
import { expect, it } from 'vitest'
import { rebuildCloudflareIndex, checkEmbeddingIndex } from '../src/services/embedding-index'
import { env } from '../src/env'

it('rebuilds the index atomically in tenant-specific batches and protects it from model changes', async () => {
  const db = postgres(env.DATABASE_URL, { max: 1, idle_timeout: 0 })
  const provider = env.EMBEDDINGS_PROVIDER
  try {
    // Temporary tables shadow the shared test database on this connection only.
    for (const table of ['organizations','agents','knowledge_bases','messages','conversations','chunks','memories','learned_answers','topics','question_logs','learning_jobs','embedding_index_state','system_settings']) {
      await db`CREATE TEMP TABLE ${db(table)} (LIKE public.${db(table)} INCLUDING DEFAULTS INCLUDING INDEXES)`
    }
    await db`INSERT INTO system_settings (overrides) VALUES
      ('{"EMBEDDINGS_PROVIDER":"openai","EMBEDDINGS_MODEL":"old","LLM_DEFAULT_MODEL":"keep"}')`
    for (const name of ['first', 'second']) {
      const [org] = await db`INSERT INTO organizations (name, api_key_hash) VALUES (${name}, ${name}) RETURNING id`
      await db`INSERT INTO memories (org_id, fact, end_user_id, embedding)
        VALUES (${org!.id}, ${name}, 'customer', '[1,0,0,0,0,0,0,0]')`
    }
    env.EMBEDDINGS_PROVIDER = 'cloudflare'
    await expect(checkEmbeddingIndex(db)).rejects.toThrow('reindexed')
    let batch = 0
    const vector = [0,1,0,0,0,0,0,0]
    await expect(rebuildCloudflareIndex(db, async texts => {
      expect(texts).toHaveLength(1)
      if (++batch === 2) throw new Error('unavailable')
      return [vector]
    })).rejects.toThrow('unavailable')
    expect(await db`SELECT id FROM memories WHERE embedding = '[1,0,0,0,0,0,0,0]'`).toHaveLength(2)
    const [org] = await db`SELECT id FROM organizations LIMIT 1`
    const [agent] = await db`INSERT INTO agents (org_id, name) VALUES (${org!.id}, 'demo') RETURNING id`
    const [kb] = await db`INSERT INTO knowledge_bases (org_id, name) VALUES (${org!.id}, 'shared') RETURNING id`
    await db`INSERT INTO chunks (document_id, knowledge_base_id, content, embedding)
       VALUES (gen_random_uuid(), ${kb!.id}, 'document', '[1,0,0,0,0,0,0,0]')`
    await db`INSERT INTO learned_answers (org_id, agent_id, question, answer, embedding)
       VALUES (${org!.id}, ${agent!.id}, 'question', 'answer', '[1,0,0,0,0,0,0,0]')`
    const [conv] = await db`INSERT INTO conversations (agent_id,end_user_id) VALUES (${agent!.id},'customer') RETURNING id`
    const [msg] = await db`INSERT INTO messages (conversation_id,role,content) VALUES (${conv!.id},'user','query') RETURNING id`
    const [topic] = await db`INSERT INTO topics (agent_id,label,centroid) VALUES (${agent!.id},'query cluster','[1,0,0,0,0,0,0,0]') RETURNING id`
    await db`INSERT INTO question_logs (agent_id,message_id,topic_id,embedding)
       VALUES (${agent!.id}, ${msg!.id}, ${topic!.id}, '[1,0,0,0,0,0,0,0]')`
    await db`INSERT INTO learning_jobs (message_id,payload) VALUES (${msg!.id},'{"questionEmbedding":[1,0,0,0,0,0,0,0]}')`
    expect(await rebuildCloudflareIndex(db, async (texts, kind) => {
      expect(kind).toBe(texts[0] === 'query' ? 'query' : 'document')
      return texts.map(() => vector)
    })).toBe(6)
    expect(await db`SELECT id FROM topics WHERE centroid = '[0,1,0,0,0,0,0,0]'`).toHaveLength(1)
    expect(await db`SELECT message_id FROM learning_jobs WHERE payload ? 'questionEmbedding'`).toHaveLength(0)
    expect(await db`SELECT id FROM memories WHERE embedding = '[0,1,0,0,0,0,0,0]'`).toHaveLength(2)
    expect(await db`SELECT revision, overrides FROM system_settings`).toMatchObject([
      { revision: 1, overrides: { LLM_DEFAULT_MODEL: 'keep' } },
    ])
    expect((await db`SELECT overrides FROM system_settings`)[0]?.overrides).not.toHaveProperty('EMBEDDINGS_PROVIDER')
    await checkEmbeddingIndex(db)
    env.EMBEDDINGS_PROVIDER = 'local'
    await expect(checkEmbeddingIndex(db)).rejects.toThrow('does not match')
  } finally {
    env.EMBEDDINGS_PROVIDER = provider
    await db.end()
  }
})
