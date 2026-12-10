import { createHash, createHmac, pbkdf2 as pbkdf2Cb, randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { ScramSecrets } from '../directory.ts'
import { preparePassword } from '../password.ts'

const pbkdf2 = promisify(pbkdf2Cb)

/** RFC 7677 asks for at least 4096; the client pays this once per login. */
export const DEFAULT_SCRAM_ITERATIONS = 16384

const hmac = (key: Uint8Array, data: Uint8Array | string) => createHmac('sha256', key).update(data).digest()
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest()

/** RFC 5802 §3: SaltedPassword → ClientKey/StoredKey/ServerKey. */
export async function scramSecrets(
  password: string,
  iterations = DEFAULT_SCRAM_ITERATIONS,
  salt: Uint8Array = randomBytes(16),
): Promise<ScramSecrets> {
  const salted = await pbkdf2(preparePassword(password), salt, iterations, 32, 'sha256')
  return {
    salt,
    iterations,
    storedKey: sha256(hmac(salted, 'Client Key')),
    serverKey: hmac(salted, 'Server Key'),
  }
}

export type ChannelBindingType = 'tls-exporter' | 'tls-server-end-point'

/** The GS2 header (RFC 5801 §4) a SCRAM client-first message starts with. */
export interface Gs2Header {
  /** `n`: no binding; `y`: client could bind but thinks the server cannot; `p`: binds with `cbType`. */
  readonly flag: 'n' | 'y' | 'p'
  readonly cbType: string | null
  readonly authzid: string | null
  /** The raw header, `c=` in client-final repeats it. */
  readonly raw: string
}

export interface ClientFirst {
  readonly gs2: Gs2Header
  readonly username: string
  readonly nonce: string
  /** client-first-message-bare, part of AuthMessage. */
  readonly bare: string
}

/** RFC 5802 §5.1 saslname: `=2C` is `,` and `=3D` is `=`; any other `=` is malformed. */
export function decodeSaslName(name: string): string | null {
  if (/=(?!2C|3D)/.test(name)) return null
  return name.replace(/=2C/g, ',').replace(/=3D/g, '=')
}

const PRINTABLE_NONCE = /^[\x21-\x2B\x2D-\x7E]+$/

export function parseGs2(message: string): { gs2: Gs2Header; rest: string } | null {
  const first = message.indexOf(',')
  const second = message.indexOf(',', first + 1)
  if (first < 0 || second < 0) return null
  const cb = message.slice(0, first)
  const authz = message.slice(first + 1, second)
  let flag: Gs2Header['flag']
  let cbType: string | null = null
  if (cb === 'n' || cb === 'y') flag = cb
  else if (cb.startsWith('p=') && /^[A-Za-z0-9.-]+$/.test(cb.slice(2))) {
    flag = 'p'
    cbType = cb.slice(2)
  } else return null
  let authzid: string | null = null
  if (authz !== '') {
    if (!authz.startsWith('a=')) return null
    authzid = decodeSaslName(authz.slice(2))
    if (authzid === null || authzid === '') return null
  }
  return { gs2: { flag, cbType, authzid, raw: message.slice(0, second + 1) }, rest: message.slice(second + 1) }
}

/** Parses `gs2-header client-first-message-bare`. Mandatory extensions (`m=`) are refused, as §5.1 requires. */
export function parseClientFirst(message: string): ClientFirst | null {
  const parsed = parseGs2(message)
  if (!parsed) return null
  const attrs = parsed.rest.split(',')
  const [n, r] = attrs
  if (!n?.startsWith('n=') || !r?.startsWith('r=')) return null
  const username = decodeSaslName(n.slice(2))
  const nonce = r.slice(2)
  if (!username || !PRINTABLE_NONCE.test(nonce)) return null
  if (!attrs.slice(2).every((a) => /^[A-Za-z]=/.test(a))) return null
  return { gs2: parsed.gs2, username, nonce, bare: parsed.rest }
}

export interface ClientFinal {
  readonly channelBinding: Buffer
  readonly nonce: string
  readonly proof: Buffer
  /** client-final-message-without-proof, part of AuthMessage. */
  readonly withoutProof: string
}

export function parseClientFinal(message: string): ClientFinal | null {
  const at = message.lastIndexOf(',p=')
  if (at < 0) return null
  const withoutProof = message.slice(0, at)
  const [c, r] = withoutProof.split(',')
  if (!c?.startsWith('c=') || !r?.startsWith('r=')) return null
  const proof = message.slice(at + 3)
  if (!isBase64(proof) || !isBase64(c.slice(2))) return null
  return {
    channelBinding: Buffer.from(c.slice(2), 'base64'),
    nonce: r.slice(2),
    proof: Buffer.from(proof, 'base64'),
    withoutProof,
  }
}

const isBase64 = (s: string) =>
  s.length > 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s)

export const serverFirst = (nonce: string, secrets: ScramSecrets) =>
  `r=${nonce},s=${Buffer.from(secrets.salt).toString('base64')},i=${secrets.iterations}`

/**
 * Checks ClientProof (RFC 5802 §3): ClientKey = ClientProof XOR HMAC(StoredKey, AuthMessage), and H(ClientKey) must
 * equal StoredKey. Returns the server signature for `v=` on success.
 */
export function verifyProof(secrets: ScramSecrets, authMessage: string, proof: Uint8Array): Buffer | null {
  const signature = hmac(secrets.storedKey, authMessage)
  if (proof.length !== signature.length) return null
  const clientKey = Buffer.alloc(signature.length)
  for (let i = 0; i < signature.length; i++) clientKey[i] = (proof[i] as number) ^ (signature[i] as number)
  if (!timingSafeEqual(sha256(clientKey), secrets.storedKey)) return null
  return hmac(secrets.serverKey, authMessage)
}

/**
 * Stand-in secrets for an unknown user, stable per username, so the exchange looks the same as for a real one until
 * the proof fails (RFC 5802 §9: do not reveal whether the user exists).
 */
export function decoySecrets(serverSecret: Uint8Array, username: string, iterations: number): ScramSecrets {
  const salt = hmac(serverSecret, `salt:${username}`).subarray(0, 16)
  const key = hmac(serverSecret, `key:${username}`)
  return { salt, iterations, storedKey: key, serverKey: key }
}

export const newNonce = () => randomBytes(18).toString('base64')

/**
 * RFC 5929 §4.1 tls-server-end-point: the hash of the server certificate (DER), with SHA-256 when the certificate signs
 * with MD5 or SHA-1, otherwise with the certificate's own signature hash. Null for algorithms without one (Ed25519).
 */
export function tlsServerEndPoint(cert: {
  readonly raw: Uint8Array
  readonly signatureAlgorithm?: string
}): Buffer | null {
  const m = /sha-?(1|224|256|384|512)|md5/i.exec(cert.signatureAlgorithm ?? '')
  if (!m) return null
  const algorithm = m[1] === undefined || m[1] === '1' ? 'sha256' : `sha${m[1]}`
  return createHash(algorithm).update(cert.raw).digest()
}
