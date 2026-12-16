import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto'

import { fromBase64url } from '../../../src/jmap/push/base64url.ts'
import { audienceOf, type VapidClaims } from '../../../src/jmap/push/vapid.ts'

/**
 * The push-service and user-agent side of RFC 8291 and RFC 8292, for tests: it decrypts and verifies what the server
 * sends. Keys are derived with node's HKDF, not the server's own HMAC steps.
 */

const TAG_BYTES = 16
const SALT_BYTES = 16
const HEADER_FIXED = SALT_BYTES + 4 + 1
const MAX_EXPIRY_SECONDS = 24 * 60 * 60
const enc = new TextEncoder()

const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(hkdfSync('sha256', ikm, salt, info, length))

/** RFC 8188 §2.2, §2.3. */
const contentKeys = (ikm: Uint8Array, salt: Uint8Array) => ({
  cek: hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16),
  nonce: hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12),
})

function recordNonce(base: Buffer, seq: number): Buffer {
  const nonce = Buffer.from(base)
  nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ seq) >>> 0, 8)
  return nonce
}

export interface WebPushReceiverKeys {
  privateKey: Uint8Array
  publicKey: Uint8Array
  auth: Uint8Array
}

export interface ContentHeader {
  salt: Uint8Array
  recordSize: number
  keyid: Uint8Array
  /** Offset of the first record. */
  offset: number
}

export function parseContentHeader(body: Uint8Array): ContentHeader {
  if (body.length < HEADER_FIXED) throw new Error('aes128gcm: truncated header')
  const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  const recordSize = view.readUInt32BE(SALT_BYTES)
  const idlen = view[SALT_BYTES + 4] as number
  const offset = HEADER_FIXED + idlen
  if (body.length < offset) throw new Error('aes128gcm: truncated header')
  // RFC 8188 §2: a record holds at least the delimiter and the tag.
  if (recordSize < TAG_BYTES + 2) throw new Error('aes128gcm: record size too small')
  return { salt: body.subarray(0, SALT_BYTES), recordSize, keyid: body.subarray(HEADER_FIXED, offset), offset }
}

/**
 * Decrypts any number of records (RFC 8188 §2). Fails on a bad tag, a missing or wrong padding delimiter, or a body
 * that ends without a final (0x02) record, which RFC 8188 §4.2 requires to detect truncation.
 */
export function decryptAes128gcm(body: Uint8Array, ikm: Uint8Array): Uint8Array {
  const { salt, recordSize, offset } = parseContentHeader(body)
  const { cek, nonce } = contentKeys(ikm, salt)
  const parts: Buffer[] = []
  let seq = 0
  for (let pos = offset; ; seq++) {
    const end = Math.min(pos + recordSize, body.length)
    if (end - pos <= TAG_BYTES) throw new Error('aes128gcm: truncated record')
    const decipher = createDecipheriv('aes-128-gcm', cek, recordNonce(nonce, seq))
    decipher.setAuthTag(body.subarray(end - TAG_BYTES, end))
    let record: Buffer
    try {
      record = Buffer.concat([decipher.update(body.subarray(pos, end - TAG_BYTES)), decipher.final()])
    } catch {
      throw new Error('aes128gcm: decryption failed')
    }
    let delim = record.length - 1
    while (delim >= 0 && record[delim] === 0) delim--
    if (delim < 0) throw new Error('aes128gcm: record has no padding delimiter')
    const last = end === body.length
    if (record[delim] !== (last ? 2 : 1)) throw new Error('aes128gcm: wrong padding delimiter')
    parts.push(record.subarray(0, delim))
    if (last) break
    pos = end
  }
  const out = Buffer.concat(parts)
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

/** RFC 8291 decryption as a user agent does it. The header keyid must be the sender's 65-octet public key. */
export function decryptWebPush(body: Uint8Array, receiver: WebPushReceiverKeys): Uint8Array {
  const { keyid } = parseContentHeader(body)
  if (keyid.length !== 65 || keyid[0] !== 4) throw new RangeError('keyid must be a 65-octet uncompressed P-256 point')
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(receiver.privateKey)
  // RFC 8291 §3.3, §3.4
  const info = Buffer.concat([enc.encode('WebPush: info\0'), receiver.publicKey, keyid])
  return decryptAes128gcm(body, hkdf(ecdh.computeSecret(keyid), receiver.auth, info, 32))
}

function pointToJwk(publicKey: Uint8Array) {
  if (publicKey.length !== 65 || publicKey[0] !== 4)
    throw new RangeError('VAPID public key must be a 65-octet uncompressed P-256 point')
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url')
  return { kty: 'EC', crv: 'P-256', x: b64(publicKey.subarray(1, 33)), y: b64(publicKey.subarray(33)) }
}

export interface VerifiedVapid extends VapidClaims {
  /** The `k` parameter: the application server key the push service matches against the subscription. */
  publicKey: Uint8Array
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
