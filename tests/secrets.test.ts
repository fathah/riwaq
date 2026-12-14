import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { db, sql } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import { organizations } from '../src/db/schema'
import { generateApiKey, hashApiKey } from '../src/lib/api-key'
import { decryptSecret, encryptSecret } from '../src/lib/crypto'
import { encryptLegacyWebhookSecrets } from '../src/services/secrets'

const createdIds: string[] = []

beforeAll(async () => { await migrate() })
afterAll(async () => {
  if (createdIds.length) await db.delete(organizations).where(inArray(organizations.id, createdIds))
  await sql.end({ timeout: 5 })
})

async function createOrganization(secret: string | null, encrypted: boolean) {
  const [org] = await db.insert(organizations).values({
    name: 'webhook-secret-upgrade',
    apiKeyHash: hashApiKey(generateApiKey()),
    webhookSecret: secret,
    webhookSecretEncrypted: encrypted,
  }).returning({ id: organizations.id })
  createdIds.push(org!.id)
  return org!.id
}

describe('legacy webhook secret encryption', () => {
  it('seals plaintext without changing existing ciphertext or disabled secrets, and is idempotent', async () => {
    // Explicit DB state must win even when plaintext resembles an encrypted value.
    const plaintext = 'enc:v1:legacy-plaintext-signing-secret'
    const legacyId = await createOrganization(plaintext, false)
    const ciphertext = encryptSecret('already-sealed-signing-secret')
    const sealedId = await createOrganization(ciphertext, true)
    const emptyId = await createOrganization(null, false)

    expect(await encryptLegacyWebhookSecrets()).toBeGreaterThanOrEqual(1)
    const rows = await db.select().from(organizations).where(inArray(organizations.id, createdIds))
    const legacy = rows.find(row => row.id === legacyId)!
    expect(legacy.webhookSecretEncrypted).toBe(true)
    expect(legacy.webhookSecret).not.toBe(plaintext)
    expect(decryptSecret(legacy.webhookSecret!, legacy.webhookSecretEncrypted)).toBe(plaintext)
    expect(rows.find(row => row.id === sealedId)?.webhookSecret).toBe(ciphertext)
    expect(rows.find(row => row.id === emptyId)?.webhookSecret).toBeNull()

    expect(await encryptLegacyWebhookSecrets()).toBe(0)
    const [afterRetry] = await db.select().from(organizations).where(eq(organizations.id, legacyId))
    expect(afterRetry?.webhookSecret).toBe(legacy.webhookSecret)
  })
})
