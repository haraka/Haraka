import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { fromBase64url, toBase64url } from './base64url.ts'

export interface VapidKeys {
  /** 65-octet uncompressed P-256 point. */
  publicKey: Uint8Array
  /** Raw 32-octet private scalar d. */
  privateKey: Uint8Array
}

export interface VapidClaims {
  aud: string
  exp: number
  sub?: string
}

export interface VerifiedVapid extends VapidClaims {
  /** The `k` parameter: the application server key the push service matches against the subscription. */
  publicKey: Uint8Array
}

/** RFC 8292 §2: the expiry MUST NOT be more than 24 hours after the request. */
const MAX_EXPIRY_SECONDS = 24 * 60 * 60
const DEFAULT_EXPIRY_SECONDS = 12 * 60 * 60
const JWT_HEADER = toBase64url(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))

function pointToJwk(publicKey: Uint8Array): { kty: 'EC'; crv: 'P-256'; x: string; y: string } {
  if (publicKey.length !== 65 || publicKey[0] !== 4)
    throw new RangeError('VAPID public key must be a 65-octet uncompressed P-256 point')
  return { kty: 'EC', crv: 'P-256', x: toBase64url(publicKey.subarray(1, 33)), y: toBase64url(publicKey.subarray(33)) }
}

function privateKeyObject(keys: VapidKeys): KeyObject {
  if (keys.privateKey.length !== 32) throw new RangeError('VAPID private key must be 32 octets')
  return createPrivateKey({ key: { ...pointToJwk(keys.publicKey), d: toBase64url(keys.privateKey) }, format: 'jwk' })
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = privateKey.export({ format: 'jwk' })
  return {
    publicKey: new Uint8Array([4, ...fromBase64url(jwk.x as string), ...fromBase64url(jwk.y as string)]),
    privateKey: fromBase64url(jwk.d as string),
  }
}

/**
 * The pair in `file` (`{"publicKey","privateKey"}`, base64url), made and saved there (0600) when there is none. A
 * browser's PushSubscription names the public key it was made for, so a new pair would orphan every subscription.
 * Workers of one install start together: the file is written under a private name and linked into place, and a
 * worker that loses the race reads the winner's.
 */
export function persistentVapidKeys(file: string): VapidKeys {
  const read = (): VapidKeys | null => {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { publicKey: string; privateKey: string }
      return { publicKey: fromBase64url(saved.publicKey), privateKey: fromBase64url(saved.privateKey) }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }
  const existing = read()
  if (existing) return existing
  const keys = generateVapidKeys()
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(
    tmp,
    `${JSON.stringify({ publicKey: toBase64url(keys.publicKey), privateKey: toBase64url(keys.privateKey) })}\n`,
    {
      mode: 0o600,
    },
  )
  try {
    linkSync(tmp, file)
    return keys
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    return read() as VapidKeys
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Origin of the push resource, the JWT `aud` (RFC 8292 §2). */
export function audienceOf(endpoint: string): string {
  return new URL(endpoint).origin
}

/**
 * Builds the RFC 8292 §3 `Authorization` value. The JWT signature is JOSE ES256 (RFC 7518 §3.4): raw r||s, not DER.
 */
export function vapidHeader(
  endpoint: string,
  keys: VapidKeys,
  opts: { subject: string; expiresInSeconds?: number; now?: () => number },
): string {
  const expiresIn = opts.expiresInSeconds ?? DEFAULT_EXPIRY_SECONDS
  if (!(expiresIn > 0 && expiresIn <= MAX_EXPIRY_SECONDS)) throw new RangeError('VAPID expiry must be within 24 hours')
  const now = Math.floor((opts.now ?? Date.now)() / 1000)
  const claims: VapidClaims = { aud: audienceOf(endpoint), exp: now + Math.floor(expiresIn), sub: opts.subject }
  const signingInput = `${JWT_HEADER}.${toBase64url(new TextEncoder().encode(JSON.stringify(claims)))}`
  const signature = sign('sha256', Buffer.from(signingInput), {
    key: privateKeyObject(keys),
    dsaEncoding: 'ieee-p1363',
  })
  return `vapid t=${signingInput}.${toBase64url(signature)}, k=${toBase64url(keys.publicKey)}`
}

function parseParams(header: string): Map<string, string> {
  const match = /^vapid\s+(.*)$/is.exec(header.trim())
  if (!match) throw new Error('VAPID: not a vapid authorization')
  const params = new Map<string, string>()
  for (const part of (match[1] as string).split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) throw new Error('VAPID: malformed parameter')
    params.set(
      part.slice(0, eq).trim().toLowerCase(),
      part
        .slice(eq + 1)
        .trim()
        .replace(/^"(.*)"$/, '$1'),
    )
  }
  return params
}

function decodeJson(segment: string): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64url(segment)))
}

/**
 * Verifies an RFC 8292 `Authorization` value as a push service would: ES256 signature by `k`, `aud` equal to the
 * endpoint origin, and `exp` in the future but at most 24 hours ahead. Throws on any failure.
 */
export function verifyVapidHeader(header: string, endpoint: string, now: () => number = Date.now): VerifiedVapid {
  const params = parseParams(header)
  const token = params.get('t')
  const k = params.get('k')
  if (!token || !k) throw new Error('VAPID: missing t or k')
  const segments = token.split('.')
  if (segments.length !== 3) throw new Error('VAPID: malformed JWT')
  const [head, body, sig] = segments as [string, string, string]
  let jwtHeader: unknown
  let claims: unknown
  try {
    jwtHeader = decodeJson(head)
    claims = decodeJson(body)
  } catch {
    throw new Error('VAPID: malformed JWT')
  }
  if ((jwtHeader as { alg?: unknown } | null)?.alg !== 'ES256') throw new Error('VAPID: alg must be ES256')
  const publicKey = fromBase64url(k)
  const key = createPublicKey({ key: pointToJwk(publicKey), format: 'jwk' })
  const valid = verify('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, fromBase64url(sig))
  if (!valid) throw new Error('VAPID: bad signature')
  const { aud, exp, sub } = (claims ?? {}) as { aud?: unknown; exp?: unknown; sub?: unknown }
  if (aud !== audienceOf(endpoint)) throw new Error('VAPID: aud does not match the push resource origin')
  const nowSeconds = Math.floor(now() / 1000)
  if (typeof exp !== 'number' || exp <= nowSeconds) throw new Error('VAPID: expired')
  if (exp > nowSeconds + MAX_EXPIRY_SECONDS) throw new Error('VAPID: exp more than 24 hours ahead')
  if (sub !== undefined && typeof sub !== 'string') throw new Error('VAPID: sub must be a string')
  return sub === undefined ? { aud, exp, publicKey } : { aud, exp, sub, publicKey }
}
