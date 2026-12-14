import { sql } from '../db/client'
import { getAgentInOrg } from '../db/guards'
import { checkAnswer } from './answer-check'

export type Correction =
  | { text: string; source: 'customer' }
  | { text: string; source: 'knowledge'; documentName: string; documentId: string; chunkId: string }

type FeedbackTarget = {
  id: string
  agentId: string
  endUserId: string
  completed: boolean
  answer: string
  question: string | null
  queryKey: string | null
  previous: 'up' | 'down' | null
  revision: string | null
  canCheck: boolean
}
type FeedbackInput = {
  orgId: string
  endUserId?: string
  messageId: string
  rating: 'up' | 'down'
  correction?: string | null
}

// Lock the message and its owner only for the local state transition. A duplicate
// downvote is a read of the current decision. An explicit edit or clear always
// creates a new revision, fencing any outstanding model response.
export async function saveFeedback(input: FeedbackInput) {
  return sql.begin(async (tx) => {
    const [row] = await tx<FeedbackTarget[]>`
      SELECT m.id, m.content AS answer, m.completed, m.feedback AS previous,
        c.agent_id AS "agentId", c.end_user_id AS "endUserId", q.content AS question,
        CASE WHEN c.visibility = 'private' AND q.id IS NOT NULL THEN m.private_query_key END AS "queryKey",
        m.private_feedback_revision AS revision,
        (m.routing->>'route' = 'knowledge' OR
          (m.routing->>'route' IS NULL AND q.content ~ '[?？؟][[:space:]]*$') OR
          (m.routing->>'route' <> 'action' AND m.actions @> '[{"name":"search_knowledge"}]'::jsonb))
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(m.actions) item
            WHERE item->>'name' IS DISTINCT FROM 'search_knowledge') AS "canCheck"
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN agents a ON a.id = c.agent_id
      LEFT JOIN messages q ON q.id = m.reply_to_message_id AND q.conversation_id = c.id AND q.role = 'user'
      WHERE m.id = ${input.messageId} AND m.role = 'assistant' AND a.org_id = ${input.orgId}
        AND (${input.endUserId ?? null}::text IS NULL OR c.end_user_id = ${input.endUserId ?? null})
      FOR UPDATE OF m, c`
    if (!row?.completed || (input.correction !== undefined && !row.queryKey))
      return { row, checkRevision: null }

    const change =
      row.queryKey &&
      (input.rating === 'down'
        ? row.previous !== 'down' || input.correction !== undefined
        : row.previous === 'down')
    if (!change) {
      if (row.previous !== input.rating)
        await tx`UPDATE messages SET feedback = ${input.rating} WHERE id = ${row.id}`
      return { row, checkRevision: null }
    }

    const [decision] = await tx<{ revision: string }[]>`
      UPDATE messages SET feedback = ${input.rating}, private_feedback_revision = nextval('private_feedback_order')
      WHERE id = ${row.id} RETURNING private_feedback_revision AS revision`
    await tx`DELETE FROM answer_corrections WHERE message_id = ${row.id}`
    if (input.rating === 'down' && input.correction) {
      await tx`INSERT INTO answer_corrections (message_id, content) VALUES (${row.id}, ${input.correction})`
    }
    const auto =
      input.rating === 'down' && input.correction === undefined && row.canCheck && row.revision === null
    return { row, checkRevision: auto ? decision!.revision : null }
  })
}

// Both insertion and recall require the source to remain in the agent's current
// business scope or the current customer's private scope for that agent.
const readableSource = (agentId: string, endUserId: string) => sql`
  d.status = 'ready' AND kb.org_id = a.org_id AND (
    (kb.end_user_id IS NULL AND (NOT kb.is_default OR kb.agent_id = ${agentId}))
    OR kb.end_user_id = ${endUserId}
  ) AND (d.source <> 'learned' OR EXISTS (
    SELECT 1 FROM learned_answers la WHERE la.promoted_document_id = d.id
      AND la.status = 'approved' AND la.reviewed_at IS NOT NULL
      AND kb.is_default AND la.org_id = kb.org_id AND la.agent_id = kb.agent_id
  )
  )`

export async function checkFeedback(orgId: string, row: FeedbackTarget, revision: string) {
  if (!row.queryKey || !row.question) return
  const agent = await getAgentInOrg(row.agentId, orgId)
  if (!agent) return
  // Feedback was committed already. Missing quota, a provider outage, or
  // insufficient evidence leave the user free to supply their own correction.
  const quote = await checkAnswer({
    agent,
    endUserId: row.endUserId,
    question: row.question,
    answer: row.answer,
  }).catch(() => null)
  if (!quote) return
  await sql.begin(async (tx) => {
    const [current] = await tx`SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = ${row.id} AND m.feedback = 'down' AND m.private_feedback_revision = ${revision}
        AND m.private_query_key = ${row.queryKey} AND m.completed AND c.visibility = 'private'
        AND c.agent_id = ${row.agentId} AND c.end_user_id = ${row.endUserId} FOR UPDATE OF m, c`
    if (!current) return
    await tx`INSERT INTO answer_corrections (message_id, content, chunk_id)
      SELECT ${row.id}, ${quote.text}, ch.id FROM chunks ch
      JOIN documents d ON d.id = ch.document_id AND d.knowledge_base_id = ch.knowledge_base_id
      JOIN knowledge_bases kb ON kb.id = d.knowledge_base_id
      JOIN agents a ON a.id = ${row.agentId}
      WHERE ch.id = ${quote.chunkId} AND d.id = ${quote.documentId} AND strpos(ch.content, ${quote.text}) > 0
        AND ${readableSource(row.agentId, row.endUserId)}
      FOR SHARE OF ch, d, kb ON CONFLICT (message_id) DO NOTHING`
  })
}

/** Check the most recent decision first, including an explicit clear or a deleted
 * source. Never fall through to an older correction when the latest expires. */
export async function getCorrection(
  agentId: string,
  endUserId: string,
  queryKey: string,
  messageId?: string,
): Promise<Correction | null> {
  const [row] = await sql<{ text: string; chunkId: string | null; documentId: string; documentName: string }[]>`
    WITH recent AS (
      SELECT m.id, m.feedback, m.reply_to_message_id FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.agent_id = ${agentId} AND c.end_user_id = ${endUserId} AND c.visibility = 'private'
        AND m.private_query_key = ${queryKey} AND m.private_feedback_revision IS NOT NULL
        AND m.role = 'assistant' AND m.completed
      ORDER BY m.private_feedback_revision DESC LIMIT 1
    )
    SELECT fix.content AS text, fix.chunk_id AS "chunkId", d.id AS "documentId", d.name AS "documentName"
    FROM recent r JOIN answer_corrections fix ON fix.message_id = r.id
    JOIN agents a ON a.id = ${agentId}
    LEFT JOIN chunks ch ON ch.id = fix.chunk_id
    LEFT JOIN documents d ON d.id = ch.document_id AND d.knowledge_base_id = ch.knowledge_base_id
    LEFT JOIN knowledge_bases kb ON kb.id = d.knowledge_base_id
    WHERE r.feedback = 'down' AND r.reply_to_message_id IS NOT NULL
      AND (${messageId ?? null}::uuid IS NULL OR r.id = ${messageId ?? null})
      AND (fix.chunk_id IS NULL OR (strpos(ch.content, fix.content) > 0 AND ${readableSource(agentId, endUserId)}))`
  if (!row) return null
  return row.chunkId
    ? { ...row, source: 'knowledge', chunkId: row.chunkId }
    : { text: row.text, source: 'customer' }
}
