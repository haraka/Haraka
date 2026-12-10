import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'

export const b64u = (data: Uint8Array | string): string => Buffer.from(data).toString('base64url')

/** The public members of an EC P-256 JWK (RFC 7518 §6.2.1). */
export interface EcPublicJwk {
  readonly kty: 'EC'
  readonly crv: 'P-256'
  readonly x: string
  readonly y: string
}

export interface AccountKey {
  readonly privateKey: KeyObject
  readonly jwk: EcPublicJwk
  /** base64url(SHA-256) of the RFC 7638 thumbprint input. */
  readonly thumbprint: string
}

export function accountKeyFrom(privateKey: KeyObject): AccountKey {
  const { kty, crv, x, y } = createPublicKey(privateKey).export({ format: 'jwk' })
  if (kty !== 'EC' || crv !== 'P-256' || x === undefined || y === undefined)
    throw new Error('acme: the account key must be EC P-256')
  const jwk: EcPublicJwk = { kty, crv, x, y }
  return { privateKey, jwk, thumbprint: jwkThumbprint(jwk) }
}

export const generateAccountKey = (): AccountKey =>
  accountKeyFrom(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)

/** The private JWK as the account file stores it. */
export const exportAccountJwk = (key: AccountKey): string =>
  `${JSON.stringify(key.privateKey.export({ format: 'jwk' }), null, 2)}\n`

export const importAccountJwk = (text: string): AccountKey =>
  accountKeyFrom(createPrivateKey({ key: JSON.parse(text), format: 'jwk' }))

/** RFC 7638 §3.2: the required members only, lexicographic order, no whitespace. */
export function jwkThumbprint(jwk: EcPublicJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  return b64u(createHash('sha256').update(canonical).digest())
}

/** RFC 8555 §8.1. */
export const keyAuthorization = (token: string, key: AccountKey): string => `${token}.${key.thumbprint}`

export interface FlattenedJws {
  readonly protected: string
  readonly payload: string
  readonly signature: string
}

export type JwsKeyId = { readonly jwk: EcPublicJwk } | { readonly kid: string }

/**
 * RFC 8555 §6.2 / RFC 7515 §7.2.2: flattened JSON serialization, ES256 with the raw R||S signature (RFC 7518 §3.4).
 * `payload === null` is POST-as-GET: an empty payload (§6.3).
 */
export function signJws(
  key: AccountKey,
  header: JwsKeyId & { nonce: string; url: string },
  payload: unknown,
): FlattenedJws {
  const protectedB64 = b64u(JSON.stringify({ alg: 'ES256', ...header }))
  const payloadB64 = payload === null ? '' : b64u(JSON.stringify(payload))
  const signature = sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  })
  return { protected: protectedB64, payload: payloadB64, signature: b64u(signature) }
}
