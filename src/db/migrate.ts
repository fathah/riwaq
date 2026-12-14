import { logError } from '../lib/log-error'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { sql } from './client'
import { env } from '../env'

const here = dirname(fileURLToPath(import.meta.url))
const migrationsDir = join(here, 'migrations')

// A constant key for a Postgres advisory lock. Serializes migration runs so that
// several API replicas booting at once can't apply the same DDL concurrently.
const MIGRATION_LOCK_KEY = 40_719_2026 // arbitrary but fixed

/**
 * Migration 0003 predates explicit private-KB ownership. Its backfill is safe only
 * when every legacy private KB has exactly one link and no agent is linked to more
 * than one private KB. Refuse ambiguous data instead of letting UPDATE ... FROM
 * choose an arbitrary owner or fail later with a less useful unique violation.
 */
export async function assertLegacyPrivateKbOwnershipIsUnambiguous(connection: typeof sql = sql) {
  const ambiguousKbs = await connection<{ id: string; link_count: number }[]>`
    SELECT kb.id, count(akb.agent_id)::int AS link_count
    FROM knowledge_bases kb
    LEFT JOIN agent_knowledge_bases akb ON akb.knowledge_base_id = kb.id
    WHERE kb.is_default = true
    GROUP BY kb.id
    HAVING count(akb.agent_id) <> 1
    LIMIT 10
  `
  const ambiguousAgents = await connection<{ agent_id: string; kb_count: number }[]>`
    SELECT akb.agent_id, count(DISTINCT kb.id)::int AS kb_count
    FROM agent_knowledge_bases akb
    JOIN knowledge_bases kb ON kb.id = akb.knowledge_base_id
    WHERE kb.is_default = true
    GROUP BY akb.agent_id
    HAVING count(DISTINCT kb.id) > 1
    LIMIT 10
  `

  if (ambiguousKbs.length === 0 && ambiguousAgents.length === 0) return

  throw new Error(
    '[migrate] cannot infer private knowledge-base ownership safely before 0003_kb_ownership.sql. ' +
      `Ambiguous KBs=${JSON.stringify(ambiguousKbs)}; agents linked to multiple private KBs=${JSON.stringify(ambiguousAgents)}. ` +
      'Repair these legacy links explicitly, then rerun migrations.',
  )
}

/**
 * Ledgered, locked migration runner. Each `*.sql` file is applied exactly once,
 * inside a transaction, and recorded in `schema_migrations` with a checksum. A
 * file whose contents changed after being applied is a hard error — history is
 * immutable; write a new forward migration instead of editing an old one.
 */
export async function migrate() {
  // Session-level locks must stay on one physical connection. Pool queries can
  // otherwise unlock a different session or lose ownership when an idle peer closes.
  const connection = await sql.reserve()
  let locked = false
  try {
    await connection`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`
    locked = true
    await connection`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `

    const rows = await connection<{ filename: string; checksum: string }[]>`
      SELECT filename, checksum FROM schema_migrations
    `
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]))

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()
    for (const file of files) {
      const raw = await readFile(join(migrationsDir, file), 'utf-8')
      // Vector columns are templated so the dimension follows EMBEDDING_DIM.
      const ddl = raw.replaceAll('__EMBED_DIM__', String(env.EMBEDDING_DIM))
      const checksum = createHash('sha256').update(ddl).digest('hex')

      const prior = applied.get(file)
      if (prior) {
        if (prior !== checksum) {
          throw new Error(
            `[migrate] ${file} was already applied with a different checksum — migrations are immutable. ` +
              `Add a new forward migration instead of editing ${file}.`,
          )
        }
        continue
      }

      if (file === '0003_kb_ownership.sql') {
        await assertLegacyPrivateKbOwnershipIsUnambiguous(connection)
      }

      // Apply the whole file atomically, then record it in the same transaction.
      // DDL (e.g. a large index build) can legitimately run long, so the app-wide
      // statement_timeout is lifted for the migration transaction only.
      // postgres.js reserved clients expose tagged queries/unsafe/release, but
      // no runtime begin() method. Manage each transaction on the reserved session.
      await connection.unsafe('BEGIN')
      try {
        await connection.unsafe('SET LOCAL statement_timeout = 0')
        await connection.unsafe(ddl)
        await connection`INSERT INTO schema_migrations (filename, checksum) VALUES (${file}, ${checksum})`
        await connection.unsafe('COMMIT')
      } catch (error) {
        await connection.unsafe('ROLLBACK').catch(() => {})
        throw error
      }
      console.log(`[migrate] applied ${file}`)
    }
    console.log('[migrate] up to date')
  } finally {
    try {
      if (locked) await connection`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`
    } finally {
      connection.release()
    }
  }
}

// Allow running standalone: `npm run migrate`.
if (import.meta.url === `file://${process.argv[1]}`) {
  migrate()
    .then(() => {
      console.log('[migrate] done')
      return sql.end()
    })
    .catch((err) => {
      logError('migration.failed', err)
      process.exit(1)
    })
}
