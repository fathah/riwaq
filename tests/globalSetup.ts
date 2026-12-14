import postgres from 'postgres'

// Create a clean `riwaq_test` database before the suite and drop it after. We
// connect to the maintenance `postgres` database to issue CREATE/DROP DATABASE.
const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://fathah@localhost:5432/riwaq_test'

function adminUrlAndName(url: string): { adminUrl: string; dbName: string } {
  const u = new URL(url)
  const dbName = u.pathname.replace(/^\//, '')
  // Safety rail: we DROP this database. Refuse anything not clearly a test database,
  // so a misconfigured TEST_DATABASE_URL can never destroy a real one.
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(dbName) || !/(^|_)test($|_)/.test(dbName)) {
    throw new Error(`refusing to use non-test database '${dbName}' — its name must contain "test"`)
  }
  u.pathname = '/postgres'
  return { adminUrl: u.toString(), dbName }
}

export async function setup() {
  const { adminUrl, dbName } = adminUrlAndName(TEST_DB_URL)
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} })
  try {
    // Terminate stragglers, then recreate for a pristine schema each run.
    await admin.unsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`,
    )
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName}`)
    await admin.unsafe(`CREATE DATABASE ${dbName}`)
  } finally {
    await admin.end()
  }
  // Every test file starts from the same complete schema, independent of file
  // ordering. Never load developer credentials while preparing fixtures.
  Object.assign(process.env, { NODE_ENV:'test',DATABASE_URL:TEST_DB_URL,EMBEDDING_DIM:'8',
    SECRET_ENCRYPTION_KEY:'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    END_USER_SIGNING_SECRET:'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=' })
  const {migrate}=await import('../src/db/migrate')
  const {sql}=await import('../src/db/client')
  try {await migrate()} finally {await sql.end({timeout:5})}
}

export async function teardown() {
  const { adminUrl, dbName } = adminUrlAndName(TEST_DB_URL)
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} })
  try {
    await admin.unsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`,
    )
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName}`)
  } finally {
    await admin.end()
  }
}
