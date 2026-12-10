import * as pkijs from 'pkijs'
import { type PrivateKey, importPrivateKey, keyMatches } from './cms.ts'

const BAG = {
  key: '1.2.840.113549.1.12.10.1.1',
  shroudedKey: '1.2.840.113549.1.12.10.1.2',
  cert: '1.2.840.113549.1.12.10.1.3',
} as const

/** A certificate with its private key and the other certificates the file carried. */
export interface KeyPair {
  readonly cert: pkijs.Certificate
  readonly chain: readonly pkijs.Certificate[]
  readonly key: PrivateKey
}

interface ShroudedKeyBag {
  parseInternalValues(p: { password: ArrayBuffer }): Promise<void>
  readonly parsedValue?: pkijs.PrivateKeyInfo
}

export class P12Error extends Error {}

/**
 * Reads a PKCS#12 file (RFC 7292): checks its MAC with `password`, decrypts its bags, and pairs the key with its
 * certificate. WebCrypto has no 3DES or RC2, so files in the legacy encryption (older Windows and macOS exports,
 * `openssl pkcs12 -legacy`) cannot be read; the error says how to export one that can.
 */
export async function readP12(bytes: Uint8Array, password: string): Promise<KeyPair> {
  const pwd = new TextEncoder().encode(password).buffer as ArrayBuffer
  let pfx: pkijs.PFX
  try {
    pfx = pkijs.PFX.fromBER(bytes.slice().buffer as ArrayBuffer)
  } catch {
    throw new P12Error('This is not a PKCS#12 (.p12 or .pfx) file')
  }
  try {
    await pfx.parseInternalValues({ password: pwd, checkIntegrity: true })
  } catch (err) {
    throw /integrity/i.test(String((err as Error).message))
      ? new P12Error('Wrong password for this file')
      : new P12Error(`The file cannot be read: ${(err as Error).message}`)
  }
  const safe = pfx.parsedValue?.authenticatedSafe as pkijs.AuthenticatedSafe
  const keys: pkijs.PrivateKeyInfo[] = []
  const certs: pkijs.Certificate[] = []
  try {
    await safe.parseInternalValues({ safeContents: safe.safeContents.map(() => ({ password: pwd })) })
    for (const contents of safe.parsedValue.safeContents) {
      for (const bag of (contents.value as pkijs.SafeContents).safeBags) {
        if (bag.bagId === BAG.shroudedKey) {
          // PKI.js declares this protected, yet it is how its own PKCS#12 example decrypts a key bag
          const shrouded = bag.bagValue as unknown as ShroudedKeyBag
          await shrouded.parseInternalValues({ password: pwd })
          if (shrouded.parsedValue !== undefined) keys.push(shrouded.parsedValue)
        } else if (bag.bagId === BAG.key) keys.push(bag.bagValue as pkijs.PrivateKeyInfo)
        else if (bag.bagId === BAG.cert) {
          const parsed = (bag.bagValue as pkijs.CertBag).parsedValue
          if (parsed instanceof pkijs.Certificate) certs.push(parsed)
        }
      }
    }
  } catch (err) {
    throw new P12Error(
      `The file’s encryption is not supported (${(err as Error).message}). Export it again with AES, for example "openssl pkcs12 -export" from OpenSSL 3 without -legacy`,
    )
  }
  for (const info of keys) {
    const key = await importPrivateKey(new Uint8Array(info.toSchema().toBER(false)))
    const cert = certs.find((c) => keyMatches(key, c))
    if (cert !== undefined) return { cert, chain: certs.filter((c) => c !== cert), key }
  }
  throw new P12Error(keys.length === 0 ? 'The file has no private key' : 'The file has no certificate for its key')
}
