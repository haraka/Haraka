import * as pkijs from 'pkijs'
import { importPrivateKey, keyMatches, type PrivateKey } from './cms.ts'
import { smime } from './smime.i18n.ts'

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

export class P12Error extends Error {
  /** The message is catalog text in the user's language already: `errorText` shows it as it is. */
  readonly written = true
}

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
    throw new P12Error(smime.t('p12.notPkcs12'))
  }
  try {
    await pfx.parseInternalValues({ password: pwd, checkIntegrity: true })
  } catch (err) {
    throw /integrity/i.test(String((err as Error).message))
      ? new P12Error(smime.t('p12.password'))
      : new P12Error(smime.t('p12.unreadable', { detail: (err as Error).message }))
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
    throw new P12Error(smime.t('p12.encryption', { detail: (err as Error).message }))
  }
  for (const info of keys) {
    const key = await importPrivateKey(new Uint8Array(info.toSchema().toBER(false)))
    const cert = certs.find((c) => keyMatches(key, c))
    if (cert !== undefined) return { cert, chain: certs.filter((c) => c !== cert), key }
  }
  throw new P12Error(smime.t(keys.length === 0 ? 'p12.noKey' : 'p12.noCertificate'))
}
