import { timingSafeEqual } from 'node:crypto'
import type { Sql } from 'postgres'
import { openSecretWithKey, parseSecretEncryptionKey, sealSecretWithKey } from '../lib/secret-envelope'

export type SecretRotationOptions = { oldKey: string; newKey: string; dryRun: boolean }
export type SecretRotationCounts = { systemProviderKeys: number; organizationLlm: number; organizationWebhooks: number; channelCredentials: number;
  integrationSecrets: number; ingestionSources: number; legacyPlaintext: number }

function rotationKeys(oldValue: string, newValue: string): { oldKey: Buffer; newKey: Buffer } {
  const oldKey = parseSecretEncryptionKey(oldValue)
  let newKey: Buffer
  try { newKey = parseSecretEncryptionKey(newValue) } catch (error) { oldKey.fill(0); throw error }
  if (timingSafeEqual(oldKey, newKey)) { oldKey.fill(0); newKey.fill(0); throw new Error('Old and new encryption keys must differ') }
  return { oldKey, newKey }
}

/** Pure envelope migration; keys are explicit and never inferred from prefixes. */
export function rotateSecretEnvelope(stored: string, oldValue: string, newValue: string): string {
  const { oldKey, newKey } = rotationKeys(oldValue, newValue)
  try { return sealSecretWithKey(openSecretWithKey(stored, oldKey), newKey) }
  finally { oldKey.fill(0); newKey.fill(0) }
}

const tables: Array<{ table: string; id: string; batch: number; columns: Array<{ value: string; flag?: string; count: keyof SecretRotationCounts }> }> = [
  { table: 'system_settings', id: 'id', batch: 1, columns: [{ value: 'provider_keys', count: 'systemProviderKeys' }] },
  { table: 'organizations', id: 'id', batch: 25, columns: [
    { value: 'llm_api_key', flag: 'llm_api_key_encrypted', count: 'organizationLlm' },
    { value: 'webhook_secret', flag: 'webhook_secret_encrypted', count: 'organizationWebhooks' },
  ] },
  { table: 'agent_channels', id: 'id', batch: 25, columns: [{ value: 'credential', flag: 'credential_encrypted', count: 'channelCredentials' }] },
  { table: 'integration_secrets', id: 'id', batch: 25, columns: [{ value: 'value', count: 'integrationSecrets' }] },
  { table: 'ingestion_jobs', id: 'document_id', batch: 1, columns: [{ value: 'source_text', flag: 'source_encrypted', count: 'ingestionSources' }] },
]

/** Stop all writers and back up first. The transaction validates every envelope;
 * one wrong key, malformed record, or failed update rolls back all columns. */
export async function rotateStoredSecrets(connection: Sql, options: SecretRotationOptions): Promise<SecretRotationCounts> {
  const { oldKey, newKey } = rotationKeys(options.oldKey, options.newKey)
  const counts: SecretRotationCounts = { systemProviderKeys: 0, organizationLlm: 0, organizationWebhooks: 0, channelCredentials: 0, integrationSecrets: 0, ingestionSources: 0, legacyPlaintext: 0 }
  try {
    return await connection.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(407192027)`
      await tx.unsafe('LOCK TABLE system_settings, organizations, agent_channels, integration_secrets, ingestion_jobs IN SHARE ROW EXCLUSIVE MODE')
      for (const specification of tables) {
        let cursor: string | null = null
        for (;;) {
          const columns = [...new Set(specification.columns.flatMap(column => [column.value, ...(column.flag ? [column.flag] : [])]))]
          // Identifiers are fixed constants above; only the UUID cursor is data.
          const rows: Array<Record<string, unknown>> = await tx.unsafe<Array<Record<string, unknown>>>(`SELECT "${specification.id}" AS rotation_id, ${columns.map(column => `"${column}"`).join(', ')}
            FROM "${specification.table}" WHERE ($1::uuid IS NULL OR "${specification.id}" > $1::uuid)
              AND (${specification.columns.map(column => `"${column.value}" IS NOT NULL`).join(' OR ')})
            ORDER BY "${specification.id}" LIMIT ${specification.batch} FOR UPDATE`, [cursor])
          if (!rows.length) break
          for (const row of rows) {
            cursor = String(row.rotation_id)
            for (const column of specification.columns) {
              const value = row[column.value]
              if (value === null || value === undefined) continue
              if (typeof value !== 'string') throw new Error('Unexpected encrypted storage type')
              if (column.flag && row[column.flag] !== true) { counts.legacyPlaintext++; continue }
              const plaintext = openSecretWithKey(value, oldKey)
              if (!options.dryRun) {
                const replacement = sealSecretWithKey(plaintext, newKey)
                await tx.unsafe(`UPDATE "${specification.table}" SET "${column.value}" = $1 WHERE "${specification.id}" = $2::uuid`, [replacement, cursor])
              }
              counts[column.count]++
            }
          }
          if (rows.length < specification.batch) break
        }
      }
      return counts
    })
  } catch {
    // Neither database diagnostics nor cryptographic input are safe CLI output.
    throw new Error('Secret rotation validation failed; no changes were committed. Verify keys, encrypted records, and schema.')
  } finally { oldKey.fill(0); newKey.fill(0) }
}
