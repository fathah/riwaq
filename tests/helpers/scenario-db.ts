import { createIsolatedTestDatabase } from './isolated-db'

/** Call before importing application modules so their singleton client binds to
 * this file's database. Global workers can then see only this file's fixtures. */
export async function createScenarioDatabase() {
  const originalUrl = process.env.DATABASE_URL
  const fixture = await createIsolatedTestDatabase('riwaq_scenario_test', { migrate: false })
  process.env.DATABASE_URL = fixture.url
  const restoreUrl = () => {
    if (originalUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalUrl
  }
  try {
    // Use the real migration runner, including its lock and checksum journal.
    const { migrate } = await import('../../src/db/migrate')
    await migrate()
  } catch (error) {
    try {
      const { sql } = await import('../../src/db/client')
      await sql.end({ timeout: 5 })
    } finally {
      try { await fixture.dispose() } finally { restoreUrl() }
    }
    throw error
  }
  return {
    async dispose() {
      // The scenario's application client must be closed by its afterAll first.
      try { await fixture.dispose() } finally { restoreUrl() }
    },
  }
}
