import { readdir, readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { createIsolatedTestDatabase } from './helpers/isolated-db'

it('upgrades existing publications without reviving or discarding customer records', async () => {
  const fixture = await createIsolatedTestDatabase('riwaq_upgrade_test', { migrate: false })
  const { sql } = fixture
  try {
    const dir = new URL('../src/db/migrations/', import.meta.url)
    const files = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()
    async function apply(names: string[]) {
      for (const name of names) {
        const ddl = (await readFile(new URL(name, dir), 'utf8')).replaceAll('__EMBED_DIM__', '8')
        await sql.begin(async (tx) => {
          await tx.unsafe(ddl)
        })
      }
    }
    await apply(files.filter((name) => name < '0035'))
    const [org] =
      await sql`INSERT INTO organizations(name,api_key_hash) VALUES ('Upgrade','fixture') RETURNING id`
    const [agent] = await sql`INSERT INTO agents(org_id,name) VALUES (${org!.id},'Agent') RETURNING id`
    const [kb] =
      await sql`INSERT INTO knowledge_bases(org_id,agent_id,name,is_default) VALUES (${org!.id},${agent!.id},'Policies',true) RETURNING id`
    const [conversation] =
      await sql`INSERT INTO conversations(agent_id,end_user_id) VALUES (${agent!.id},'customer') RETURNING id`
    await sql`INSERT INTO messages(conversation_id,role,content) VALUES (${conversation!.id},'assistant','Original')`
    await sql`INSERT INTO memories(agent_id,end_user_id,fact,embedding) VALUES (${agent!.id},'customer','Tea','[1,0,0,0,0,0,0,0]')`
    const [other] = await sql`INSERT INTO agents(org_id,name) VALUES (${org!.id},'Sales') RETURNING id`
    await sql`INSERT INTO memory_state(agent_id,end_user_id,revision) VALUES
      (${other!.id},'customer',5),(${agent!.id},'customer',2)`
    for (const name of ['deleted', 'empty', 'valid', 'in progress']) {
      const status = name === 'in progress' ? 'publishing' : 'approved'
      const [doc] = await sql`INSERT INTO documents(knowledge_base_id,name,status,source) VALUES
        (${kb!.id},${name},${status === 'publishing' ? 'processing' : 'ready'},'learned') RETURNING id`
      if (name === 'valid')
        await sql`INSERT INTO chunks(document_id,knowledge_base_id,content,embedding)
        VALUES (${doc!.id},${kb!.id},'Published answer','[1,0,0,0,0,0,0,0]')`
      await sql`INSERT INTO learned_answers(org_id,agent_id,question,answer,embedding,status,promoted_document_id,
        published_question,published_answer,reviewed_at) VALUES
        (${org!.id},${agent!.id},${name},'Answer','[1,0,0,0,0,0,0,0]',${status},${doc!.id},'Reviewed','Published answer',now())`
      if (name === 'deleted') await sql`DELETE FROM documents WHERE id=${doc!.id}`
    }
    await apply(files.filter((name) => name >= '0035' && name < '0042'))
    // A pending extraction at this agent's current revision must survive
    // the switch to a business-wide counter. A stale job must stay stale.
    for (const revision of [1, 2]) {
      const [message] = await sql`INSERT INTO messages(conversation_id, role, content)
        VALUES (${conversation!.id}, 'assistant', 'Pending') RETURNING id`
      const payload = { agentId: agent!.id, orgId: org!.id, endUserId: 'customer', memoryRevision: revision }
      await sql`INSERT INTO learning_jobs(message_id, payload) VALUES (${message!.id}, ${JSON.stringify(payload)}::text::jsonb)`
    }
    await apply(files.filter((name) => name >= '0042'))
    expect(
      await sql`SELECT payload->'memoryRevision' AS revision FROM learning_jobs ORDER BY revision`,
    ).toEqual([{ revision: 1 }, { revision: 5 }])
    expect(
      await sql`SELECT question,status,reviewed_at IS NOT NULL AS reviewed FROM learned_answers ORDER BY question`,
    ).toEqual([
      { question: 'deleted', status: 'pending', reviewed: false },
      { question: 'empty', status: 'pending', reviewed: false },
      { question: 'in progress', status: 'publishing', reviewed: true },
      { question: 'valid', status: 'approved', reviewed: true },
    ])
    expect(await sql`SELECT status FROM documents WHERE name='empty'`).toEqual([{ status: 'error' }])
    expect(await sql`SELECT org_id,agent_id,end_user_id,fact,source_message_id FROM memories`).toEqual([
      { org_id: org!.id, agent_id: agent!.id, end_user_id: 'customer', fact: 'Tea', source_message_id: null },
    ])
    expect(await sql`SELECT org_id,end_user_id,revision FROM customer_memory_state`).toEqual([
      { org_id: org!.id, end_user_id: 'customer', revision: 5 },
    ])
    expect(
      await sql`SELECT content,private_query_key,read_plan FROM messages WHERE content = 'Original'`,
    ).toEqual([{ content: 'Original', private_query_key: null, read_plan: null }])
  } finally {
    await fixture.dispose()
  }
})
