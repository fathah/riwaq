import type { Sql } from 'postgres'
import { CLOUDFLARE_MODEL, cloudflareEmbed, EMBEDDING_DIM, systemEmbeddingConfig } from '../lib/embeddings'

export async function checkEmbeddingIndex(sql: Sql) {
  const config = systemEmbeddingConfig()
  const [index] = await sql`SELECT model, dimensions FROM embedding_index_state`
  if (index) {
    if (config.provider !== 'cloudflare' || index.model !== config.model || index.dimensions !== config.dimensions) {
      throw new Error('Embedding configuration does not match the recorded Cloudflare index')
    }
    return
  }
  if (config.provider !== 'cloudflare') return
  const [state] = await sql`SELECT EXISTS(
    SELECT 1 FROM chunks UNION ALL SELECT 1 FROM memories UNION ALL SELECT 1 FROM question_logs
    UNION ALL SELECT 1 FROM learned_answers UNION ALL SELECT 1 FROM topics
  ) AS populated`
  if (state?.populated) throw new Error('Existing vectors must be reindexed before enabling Cloudflare')
  await sql`INSERT INTO embedding_index_state (model, dimensions) VALUES (${CLOUDFLARE_MODEL}, ${EMBEDDING_DIM}) ON CONFLICT DO NOTHING`
}

// Offline maintenance. Never batch texts from different businesses together.
// Provider failures roll back every vector and the model marker together.
export async function rebuildCloudflareIndex(sql: Sql, encode = cloudflareEmbed) {
  return sql.begin(async tx => {
    await tx`LOCK TABLE chunks, memories, learned_answers, question_logs, topics, learning_jobs, embedding_index_state IN SHARE ROW EXCLUSIVE MODE NOWAIT`
    const columns = await tx`SELECT atttypmod AS dim FROM pg_attribute
      WHERE attrelid IN ('chunks'::regclass, 'memories'::regclass, 'learned_answers'::regclass, 'topics'::regclass, 'question_logs'::regclass)
      AND attname IN ('embedding','centroid') AND NOT attisdropped`
    if (columns.length !== 5 || columns.some(row => row.dim !== EMBEDDING_DIM)) throw new Error('Embedding dimension differs from database')
    const orgs = await tx`SELECT id FROM organizations ORDER BY id`
    let count = 0
    for (const org of orgs) {
      const sources = [
        ['chunks', tx`SELECT c.id, c.content AS text FROM chunks c JOIN knowledge_bases k ON k.id = c.knowledge_base_id WHERE k.org_id = ${org.id}`],
        ['memories', tx`SELECT id, fact AS text FROM memories WHERE org_id = ${org.id}`],
        ['learned_answers', tx`SELECT id, question AS text FROM learned_answers WHERE org_id = ${org.id}`],
        ['question_logs', tx`SELECT q.id, m.content AS text FROM question_logs q JOIN agents a ON a.id = q.agent_id
          JOIN messages m ON m.id = q.message_id JOIN conversations c ON c.id = m.conversation_id
          WHERE a.org_id = ${org.id} AND c.agent_id = a.id`],
        ['topics', tx`SELECT t.id, t.label AS text FROM topics t JOIN agents a ON a.id = t.agent_id
          WHERE a.org_id = ${org.id} AND NOT EXISTS (SELECT 1 FROM question_logs q WHERE q.topic_id = t.id AND q.agent_id = t.agent_id)`],
      ] as const
      for (const [table, source] of sources) {
        const column = table === 'topics' ? 'centroid' : 'embedding'
        const mode = table === 'question_logs' || table === 'topics' ? 'query' : 'document'
        let cursor: string | null = null
        while (true) {
          const rows: { id: string; text: string }[] = await tx`
            SELECT id, text FROM (${source}) AS source
            WHERE (${cursor}::uuid IS NULL OR id > ${cursor}::uuid) ORDER BY id LIMIT 16`
          if (!rows.length) break
          const vectors = await encode(rows.map(row => row.text), mode)
          if (vectors.length !== rows.length) throw new Error('Missing embedding')
          for (const [i, row] of rows.entries()) {
            await tx`UPDATE ${tx(table)} SET ${tx(column)} = ${JSON.stringify(vectors[i])}::vector WHERE id = ${row.id}`
            count++
          }
          cursor = rows.at(-1)!.id
        }
      }
    }
    // Preserve the original topic memberships and recompute each centroid.
    const topics = await tx`UPDATE topics t SET centroid = q.center FROM
      (SELECT agent_id, topic_id, avg(embedding) AS center FROM question_logs WHERE topic_id IS NOT NULL GROUP BY agent_id, topic_id) q
      WHERE q.topic_id = t.id AND q.agent_id = t.agent_id`
    count += topics.count
    const [total] = await tx`SELECT (SELECT count(*) FROM chunks) + (SELECT count(*) FROM memories)
      + (SELECT count(*) FROM learned_answers) + (SELECT count(*) FROM question_logs) + (SELECT count(*) FROM topics) AS n`
    if (count !== Number(total?.n)) throw new Error('Incomplete coverage, aborting reindex')
    await tx`UPDATE learning_jobs SET payload = (payload - 'questionEmbedding') ||
      jsonb_build_object('skipTopicClassification', coalesce((payload->>'skipTopicClassification')::boolean, false))
      WHERE completed_at IS NULL AND payload ? 'questionEmbedding'`
    await tx`INSERT INTO embedding_index_state (model, dimensions) VALUES (${CLOUDFLARE_MODEL}, ${EMBEDDING_DIM})
      ON CONFLICT (singleton) DO UPDATE SET model = excluded.model, dimensions = excluded.dimensions`
    // A saved provider would otherwise override the CLI's deployment setting
    // after restart. The old API key stays bound to its original destination.
    await tx`UPDATE system_settings SET revision = revision + 1,
      overrides = overrides - 'EMBEDDINGS_PROVIDER' - 'EMBEDDINGS_BASE_URL' - 'EMBEDDINGS_MODEL'
      WHERE overrides ?| ARRAY['EMBEDDINGS_PROVIDER','EMBEDDINGS_BASE_URL','EMBEDDINGS_MODEL']
        AND overrides->>'EMBEDDINGS_PROVIDER' IS DISTINCT FROM 'cloudflare'`
    return count
  })
}
