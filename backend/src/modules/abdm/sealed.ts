import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// ABDM request and callback bodies at rest. Same format as channel credentials (messaging/channel-secrets.ts):
// AES-256-GCM with a random 96-bit nonce, "v1.<iv>.<tag>.<ciphertext>" in base64url, so a tampered or wrongly keyed
// value fails to open instead of returning garbage.

export function sealJson(key: Buffer, value: unknown): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(value ?? null), 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.')
}

export function openJson<T = unknown>(key: Buffer, sealed: string): T {
  const [version, iv, tag, data] = sealed.split('.')
  if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('Unrecognised sealed value')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()])
  return JSON.parse(plain.toString('utf8')) as T
}
