import postgres from 'postgres'
import { fileURLToPath } from 'node:url'
import { rotateStoredSecrets } from '../src/services/secret-rotation'
import { parseSecretEncryptionKey } from '../src/lib/secret-envelope'

/** Maintenance entrypoint deliberately does not import app env or read .env. */
export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length !== 1 || !['--dry-run', '--apply'].includes(args[0]!))
    throw new Error('Usage: npm run secrets:rotate -- --dry-run|--apply (keys must be supplied through environment variables)')
  const databaseUrl = process.env.DATABASE_URL
  const oldKey = process.env.OLD_SECRET_ENCRYPTION_KEY ?? ''
  const newKey = process.env.NEW_SECRET_ENCRYPTION_KEY ?? ''
  parseSecretEncryptionKey(oldKey).fill(0)
  parseSecretEncryptionKey(newKey).fill(0)
  if (oldKey.replace(/=+$/, '') === newKey.replace(/=+$/, '')) throw new Error('Old and new encryption keys must differ')
  if (!databaseUrl || !['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol))
    throw new Error('DATABASE_URL must identify the maintenance database')
  const connection = postgres(databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const dryRun = args[0] === '--dry-run'
    const counts = await rotateStoredSecrets(connection, { oldKey, newKey, dryRun })
    console.log(JSON.stringify({ dryRun, counts }))
  } finally { await connection.end({ timeout: 5 }) }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => { console.error('Secret rotation failed; verify arguments, environment keys, database, and encrypted records. No keys or plaintext were logged.'); process.exitCode = 1 })
}
