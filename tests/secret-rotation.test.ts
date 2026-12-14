import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { createIsolatedTestDatabase } from './helpers/isolated-db'
import { agentChannels, agents, documents, knowledgeBases, organizations } from '../src/db/schema'
import { integrationSecrets } from '../src/db/api-tools-schema'
import { ingestionJobs } from '../src/db/ingestion-schema'
import { encryptSecret, decryptSecret } from '../src/lib/crypto'
import { openSecretWithKey, parseSecretEncryptionKey, sealSecretWithKey } from '../src/lib/secret-envelope'
import { rotateSecretEnvelope, rotateStoredSecrets } from '../src/services/secret-rotation'

const oldKey = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='
const newKey = Buffer.from('abcdef0123456789abcdef0123456789').toString('base64')
const orgIds: string[] = []
let fixtureDatabase: Awaited<ReturnType<typeof createIsolatedTestDatabase>> | undefined
let db: NonNullable<typeof fixtureDatabase>['db']
let sql: NonNullable<typeof fixtureDatabase>['sql']
beforeAll(async () => {
  fixtureDatabase = await createIsolatedTestDatabase()
  db = fixtureDatabase.db
  sql = fixtureDatabase.sql
})
afterEach(async () => { if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds.splice(0))) })
afterAll(async () => { await fixtureDatabase?.dispose() })

async function fixture(corruptChannel = false) {
  const [org] = await db.insert(organizations).values({ name: 'rotation-fixture', apiKeyHash: randomUUID(),
    llmApiKey: encryptSecret('private LLM credential'), llmApiKeyEncrypted: true,
    webhookSecret: encryptSecret('private webhook credential'), webhookSecretEncrypted: true }).returning()
  orgIds.push(org!.id)
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name: 'rotation agent' }).returning()
  const [channel] = await db.insert(agentChannels).values({ orgId: org!.id, agentId: agent!.id, provider: 'telegram',
    externalId: randomUUID(), displayName: 'rotation bot', credential: corruptChannel ? 'enc:v1:corrupt-fixture' : encryptSecret('private bot credential'), credentialEncrypted: true }).returning()
  const [secret] = await db.insert(integrationSecrets).values({ orgId: org!.id, name: 'crm', value: encryptSecret('private CRM credential') }).returning()
  const [kb] = await db.insert(knowledgeBases).values({ orgId: org!.id, agentId: agent!.id, name: 'private documents', isDefault: true }).returning()
  const [document] = await db.insert(documents).values({ knowledgeBaseId: kb!.id, name: 'source', source: 'text' }).returning()
  await db.insert(ingestionJobs).values({ documentId: document!.id, knowledgeBaseId: kb!.id,
    sourceText: encryptSecret(JSON.stringify('private accepted source')), sourceEncrypted: true })
  return { org: org!, channel: channel!, secret: secret!, document: document! }
}
async function values(data: Awaited<ReturnType<typeof fixture>>) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, data.org.id))
  const [channel] = await db.select().from(agentChannels).where(eq(agentChannels.id, data.channel.id))
  const [secret] = await db.select().from(integrationSecrets).where(eq(integrationSecrets.id, data.secret.id))
  const [job] = await db.select().from(ingestionJobs).where(eq(ingestionJobs.documentId, data.document.id))
  return { llm: org!.llmApiKey!, webhook: org!.webhookSecret!, channel: channel!.credential, integration: secret!.value, source: job!.sourceText! }
}

describe('operator master-key rotation', () => {
  it('rewraps an existing application envelope with explicit keys and rejects tampering and invalid keys', () => {
    const applicationCiphertext = encryptSecret('Existing production-format fixture')
    const rotated = rotateSecretEnvelope(applicationCiphertext, oldKey, newKey)
    expect(rotated).not.toContain('Existing production-format fixture')
    expect(openSecretWithKey(rotated, parseSecretEncryptionKey(newKey))).toBe('Existing production-format fixture')
    expect(() => decryptSecret(rotated)).toThrow()
    expect(() => rotateSecretEnvelope(applicationCiphertext, oldKey, oldKey)).toThrow('must differ')
    expect(() => rotateSecretEnvelope(applicationCiphertext, 'invalid-key', newKey)).toThrow('32-byte')
    expect(() => rotateSecretEnvelope(applicationCiphertext + ':unexpected', oldKey, newKey)).toThrow()
    const empty = sealSecretWithKey('', parseSecretEncryptionKey(oldKey))
    expect(openSecretWithKey(rotateSecretEnvelope(empty, oldKey, newKey), parseSecretEncryptionKey(newKey))).toBe('')
  })

  it('validates all encrypted columns in dry-run without changing ciphertext or exposing values', async () => {
    const data = await fixture()
    const before = await values(data)
    const counts = await rotateStoredSecrets(sql, { oldKey, newKey, dryRun: true })
    expect(counts).toEqual({ systemProviderKeys: 0, organizationLlm: 1, organizationWebhooks: 1, channelCredentials: 1, integrationSecrets: 1, ingestionSources: 1, legacyPlaintext: 0 })
    expect(await values(data)).toEqual(before)
    expect(JSON.stringify(counts)).not.toContain('private')
  })

  it('atomically rotates LLM, webhook, bot, integration and pending-ingestion ciphertext', async () => {
    const data = await fixture()
    const before = await values(data)
    const counts = await rotateStoredSecrets(sql, { oldKey, newKey, dryRun: false })
    expect(counts.ingestionSources).toBe(1)
    const after = await values(data)
    const expected = { llm: 'private LLM credential', webhook: 'private webhook credential', channel: 'private bot credential',
      integration: 'private CRM credential', source: JSON.stringify('private accepted source') }
    for (const name of Object.keys(after) as Array<keyof typeof after>) {
      expect(after[name]).not.toBe(before[name])
      expect(openSecretWithKey(after[name], parseSecretEncryptionKey(newKey))).toBe(expected[name])
      expect(() => openSecretWithKey(after[name], parseSecretEncryptionKey(oldKey))).toThrow()
    }
  })

  it('rolls back earlier table changes if a later envelope is malformed', async () => {
    const data = await fixture(true)
    const before = await values(data)
    await expect(rotateStoredSecrets(sql, { oldKey, newKey, dryRun: false })).rejects.toThrow('no changes were committed')
    expect(await values(data)).toEqual(before)
    expect(decryptSecret((await values(data)).llm)).toBe('private LLM credential')
  })

  it('refuses an incorrect old key and reports unencrypted legacy fields without guessing their format', async () => {
    const data = await fixture()
    await db.update(organizations).set({ webhookSecret: 'enc:v1:legacy-plaintext-value', webhookSecretEncrypted: false }).where(eq(organizations.id, data.org.id))
    const before = await values(data)
    const counts = await rotateStoredSecrets(sql, { oldKey, newKey, dryRun: true })
    expect(counts).toMatchObject({ organizationWebhooks: 0, legacyPlaintext: 1 })
    await expect(rotateStoredSecrets(sql, { oldKey: newKey, newKey: Buffer.alloc(32, 7).toString('base64'), dryRun: false })).rejects.toThrow('no changes were committed')
    expect(await values(data)).toEqual(before)
  })
})
