import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { DirectoryError } from './errors.ts'

const PREFIX = 'enc1:'

/** A 256-bit key from any configured string (`auth.ini [main] secret_key`). */
export const sealKey = (secret: string): Buffer => createHash('sha256').update(`haraka-auth-seal:${secret}`).digest()

/** AES-256-GCM: `enc1:<iv>.<tag>.<ciphertext>` (base64url). */
export function seal(key: Uint8Array, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return `${PREFIX}${[iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64url')).join('.')}`
}

/** A value without the prefix was stored before a key was set and is returned as is. */
export function unseal(key: Uint8Array | null, stored: string): string {
  if (!stored.startsWith(PREFIX)) return stored
  if (!key) throw new DirectoryError('DIRECTORY_UNAVAILABLE', 'a sealed secret needs auth.ini [main] secret_key')
  const [iv, tag, ct] = stored
    .slice(PREFIX.length)
    .split('.')
    .map((p) => Buffer.from(p, 'base64url'))
  try {
    // without a length, GCM takes any tag from 4 bytes up: a forged short tag needs far fewer tries
    const decipher = createDecipheriv('aes-256-gcm', key, iv as Buffer, { authTagLength: 16 })
    decipher.setAuthTag(tag as Buffer)
    return Buffer.concat([decipher.update(ct as Buffer), decipher.final()]).toString('utf8')
  } catch (err) {
    throw new DirectoryError('DIRECTORY_UNAVAILABLE', 'a sealed secret does not open with this secret_key', {
      cause: err,
    })
  }
}
