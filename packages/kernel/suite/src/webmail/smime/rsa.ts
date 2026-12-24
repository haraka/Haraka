import type * as pkijs from 'pkijs'
import { smime } from './smime.i18n.ts'
import { WrittenError } from '../written.ts'

/**
 * RSAES-PKCS1-v1_5 (RFC 8017 §7.2), the key transport every S/MIME client sends and the one RFC 8551 §2.3 requires.
 * WebCrypto has only RSA-OAEP, so this is BigInt arithmetic. Timing is not constant; that matters for a server
 * answering many attackers' queries (Bleichenbacher), not for a client opening its user's own mail, where a padding
 * failure shows the same "cannot decrypt" whatever went wrong.
 */

export const RSA_ENCRYPTION = '1.2.840.113549.1.1.1'

export interface RsaPublicKey {
  readonly n: bigint
  readonly e: bigint
  /** The modulus length in bytes. */
  readonly size: number
}

export interface RsaPrivateKey extends RsaPublicKey {
  readonly p: bigint
  readonly q: bigint
  readonly dp: bigint
  readonly dq: bigint
  readonly qinv: bigint
}

const toBig = (bytes: Uint8Array): bigint => bytes.reduce((n, b) => (n << 8n) | BigInt(b), 0n)

function toBytes(n: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size)
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn)
    n >>= 8n
  }
  return out
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  let b = base % mod
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % mod
    b = (b * b) % mod
  }
  return result
}

const int = (i: { valueBlock: { valueHexView: Uint8Array } }): bigint => toBig(i.valueBlock.valueHexView)

function sizeOf(n: bigint): number {
  return Math.ceil(n.toString(16).length / 2)
}

/** The RSA key of a certificate; throws for any other key type. */
export function rsaPublicKey(cert: pkijs.Certificate): RsaPublicKey {
  const spki = cert.subjectPublicKeyInfo
  if (spki.algorithm.algorithmId !== RSA_ENCRYPTION) throw new WrittenError(smime.t('error.notRsa'))
  const key = spki.parsedKey as pkijs.RSAPublicKey
  const n = int(key.modulus)
  return { n, e: int(key.publicExponent), size: sizeOf(n) }
}

/** The RSA key in a PKCS#8 PrivateKeyInfo. */
export function rsaPrivateKey(info: pkijs.PrivateKeyInfo): RsaPrivateKey {
  if (info.privateKeyAlgorithm.algorithmId !== RSA_ENCRYPTION) throw new Error('not an RSA key')
  const k = info.parsedKey as pkijs.RSAPrivateKey
  const n = int(k.modulus)
  return {
    n,
    e: int(k.publicExponent),
    size: sizeOf(n),
    p: int(k.prime1),
    q: int(k.prime2),
    dp: int(k.exponent1),
    dq: int(k.exponent2),
    qinv: int(k.coefficient),
  }
}

/** EM = 00 02 PS 00 M with PS non-zero random bytes, then m^e mod n. */
export function rsaEncrypt(key: RsaPublicKey, message: Uint8Array): Uint8Array {
  const ps = key.size - message.length - 3
  if (ps < 8) throw new Error('the message is too long for the key')
  const em = new Uint8Array(key.size)
  em[1] = 2
  const pad = em.subarray(2, 2 + ps)
  crypto.getRandomValues(pad)
  for (let i = 0; i < pad.length; i++) {
    while (pad[i] === 0) pad[i] = crypto.getRandomValues(new Uint8Array(1))[0] as number
  }
  em.set(message, 3 + ps)
  return toBytes(modPow(toBig(em), key.e, key.n), key.size)
}

/** c^d mod n by the CRT (RFC 8017 §5.1.2), then the padding checked and removed. */
export function rsaDecrypt(key: RsaPrivateKey, cipher: Uint8Array): Uint8Array {
  const c = toBig(cipher)
  if (cipher.length !== key.size || c >= key.n) throw new Error('decryption error')
  const m1 = modPow(c, key.dp, key.p)
  const m2 = modPow(c, key.dq, key.q)
  const h = (key.qinv * (((m1 - m2) % key.p) + key.p)) % key.p
  const em = toBytes(m2 + h * key.q, key.size)
  const sep = em.indexOf(0, 2)
  if (em[0] !== 0 || em[1] !== 2 || sep < 10) throw new Error('decryption error')
  return em.slice(sep + 1)
}
