import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'

/** Whole-database maintenance tests must never share the suite's fixture DB. */
export async function createIsolatedTestDatabase(prefix = 'riwaq_rotation_test', options: { migrate?: boolean } = {}) {
  const configured = process.env.TEST_DATABASE_URL
  if (!configured) throw new Error('TEST_DATABASE_URL must be explicit for isolated database fixtures')
  const parent = new URL(configured)
  const parentName = parent.pathname.slice(1)
  if (!['postgres:', 'postgresql:'].includes(parent.protocol)
    || !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(parentName) || !/(^|_)test($|_)/.test(parentName))
    throw new Error('Isolated fixtures require an ASCII test database name')
  if (!/^[a-z_][a-z0-9_]{0,29}$/.test(prefix) || !/(^|_)test($|_)/.test(prefix))
    throw new Error('Invalid isolated test database prefix')
  const name = `${prefix}_${randomUUID().replaceAll('-', '')}`
  const maintenanceUrl = new URL(parent)
  maintenanceUrl.pathname = '/postgres'
  const admin = postgres(maintenanceUrl.toString(), { max: 1, onnotice: () => {} })
  let created = false
  let client: ReturnType<typeof postgres> | undefined
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      try { await client?.end({ timeout: 5 }) }
      finally {
        if (created) {
          // This name is generated here, ASCII validated, and never the parent
          // DB. Force affects only fixture-owned connections if a test failed.
          await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`)
        }
      }
    } finally { await admin.end({ timeout: 5 }) }
  }
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`)
    created = true
    const fixtureUrl = new URL(parent)
    fixtureUrl.pathname = `/${name}`
    client = postgres(fixtureUrl.toString(), { max: 5, onnotice: () => {} })
    if (options.migrate !== false) {
      const migrations = new URL('../../src/db/migrations/', import.meta.url)
      for (const filename of (await readdir(migrations)).filter(value => value.endsWith('.sql')).sort()) {
        const ddl = (await readFile(new URL(filename, migrations), 'utf8')).replaceAll('__EMBED_DIM__', '8')
        await client.begin(async transaction => { await transaction.unsafe(ddl) })
      }
    }
    return { db: drizzle(client), sql: client, url: fixtureUrl.toString(), dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
