import type { Key } from './cms.ts'
import { smime } from './smime.i18n.ts'
import { WrittenError } from '../written.ts'

/**
 * The private key at rest in the browser: PKCS#8 bytes encrypted with AES-256-GCM under a key derived from the
 * user's passphrase (PBKDF2-SHA-256). Only this sealed form is stored; the passphrase and the derived key stay in
 * memory, and nothing of it is sent to the server.
 */

/** OWASP's 2023 figure for PBKDF2-HMAC-SHA256. */
export const ITERATIONS = 600_000

export interface Sealed {
  readonly salt: Uint8Array
  readonly iv: Uint8Array
  readonly iterations: number
  readonly data: Uint8Array
}

export class WrongPassphrase extends WrittenError {
  constructor() {
    super(smime.t('error.wrongPassphrase'))
  }
}

async function derive(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  use: 'encrypt' | 'decrypt',
): Promise<Key> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as Uint8Array<ArrayBuffer>, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    [use],
  )
}

export async function lock(secret: Uint8Array, passphrase: string, iterations = ITERATIONS): Promise<Sealed> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await derive(passphrase, salt, iterations, 'encrypt')
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secret as Uint8Array<ArrayBuffer>),
  )
  return { salt, iv, iterations, data }
}

export async function unlock(sealed: Sealed, passphrase: string): Promise<Uint8Array> {
  const key = await derive(passphrase, sealed.salt, sealed.iterations, 'decrypt')
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: sealed.iv as Uint8Array<ArrayBuffer> },
        key,
        sealed.data as Uint8Array<ArrayBuffer>,
      ),
    )
  } catch {
    // GCM's tag fails for a wrong key: the passphrase is checked without storing anything derived from it
    throw new WrongPassphrase()
  }
}
