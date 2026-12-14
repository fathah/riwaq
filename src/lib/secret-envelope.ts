import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const SECRET_ENVELOPE_PREFIX = 'enc:v1:'

/** Explicit keys let offline maintenance run without loading application env. */
export function parseSecretEncryptionKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32 || !/^[A-Za-z0-9+/]{43}=?$/.test(value) || key.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, ''))
    throw new Error('Encryption key must be a canonical base64-encoded 32-byte value')
  return key
}

export function sealSecretWithKey(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error('Encryption key must contain 32 bytes')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return SECRET_ENVELOPE_PREFIX + [iv, cipher.getAuthTag(), ciphertext].map(value => value.toString('base64')).join(':')
}

export function openSecretWithKey(stored: string, key: Buffer): string {
  if (key.length !== 32) throw new Error('Encryption key must contain 32 bytes')
  if (!stored.startsWith(SECRET_ENVELOPE_PREFIX)) throw new Error('Encrypted secret has an unsupported format')
  const pieces = stored.slice(SECRET_ENVELOPE_PREFIX.length).split(':')
  if (pieces.length !== 3) throw new Error('Malformed encrypted secret')
  const values = pieces.map(value => Buffer.from(value, 'base64'))
  if (values.some((value, index) => value.toString('base64') !== pieces[index]) || values[0]!.length !== 12 || values[1]!.length !== 16)
    throw new Error('Malformed encrypted secret')
  const decipher = createDecipheriv('aes-256-gcm', key, values[0]!)
  decipher.setAuthTag(values[1]!)
  return Buffer.concat([decipher.update(values[2]!), decipher.final()]).toString('utf8')
}
