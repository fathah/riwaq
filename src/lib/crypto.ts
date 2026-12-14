import { env } from '../env'
import { openSecretWithKey, parseSecretEncryptionKey, sealSecretWithKey, SECRET_ENVELOPE_PREFIX } from './secret-envelope'

// Authenticated encryption for secrets stored at rest (tenant LLM API keys). When
// a master key is configured (SECRET_ENCRYPTION_KEY), values are sealed with
// AES-256-GCM; otherwise they are stored as-is (development). Decryption detects
// the format, so plaintext legacy values keep working after the key is introduced.
//
// This protects a stolen database dump. It cannot hide the key from the process
// that must present it to the provider — the raw key exists in memory only at
// call time, never logged, never returned by the API.

const PREFIX = SECRET_ENVELOPE_PREFIX

function masterKey(): Buffer | null {
  if (!env.SECRET_ENCRYPTION_KEY) return null
  return parseSecretEncryptionKey(env.SECRET_ENCRYPTION_KEY)
}

export const encryptionEnabled = () => {
  const key = masterKey()
  if (!key) return false
  key.fill(0)
  return true
}

/** Seal a secret for storage. Returns plaintext unchanged if no master key is set. */
export function encryptSecret(plaintext: string): string {
  const key = masterKey()
  if (!key) return plaintext
  try { return sealSecretWithKey(plaintext, key) } finally { key.fill(0) }
}

/** Open a stored secret whose encrypted state comes from an explicit DB column. */
export function decryptSecret(stored: string, encrypted = stored.startsWith(PREFIX)): string {
  if (!encrypted) return stored
  if (!stored.startsWith(PREFIX)) throw new Error('encrypted secret has an unsupported format')
  const key = masterKey()
  if (!key) throw new Error('encrypted secret found but SECRET_ENCRYPTION_KEY is not set')
  try { return openSecretWithKey(stored, key) } finally { key.fill(0) }
}
