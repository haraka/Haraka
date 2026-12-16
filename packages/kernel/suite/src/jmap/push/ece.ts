import { createCipheriv, createECDH, createHmac, randomBytes } from 'node:crypto'

const TAG_BYTES = 16
const SALT_BYTES = 16
const HEADER_FIXED = SALT_BYTES + 4 + 1
const POINT_BYTES = 65
const DEFAULT_RECORD_SIZE = 4096
const enc = new TextEncoder()

export interface WebPushSubscriptionKeys {
  /** User agent public key: 65-octet uncompressed P-256 point. */
  p256dh: Uint8Array
  /** 16-octet authentication secret. */
  auth: Uint8Array
}

export interface EncryptOptions {
  salt?: Uint8Array
  /** Raw 32-octet sender key; random by default. Fixed only to reproduce test vectors. */
  senderPrivateKey?: Uint8Array
  recordSize?: number
}

function hmac(key: Uint8Array, ...data: Uint8Array[]): Buffer {
  const h = createHmac('sha256', key)
  for (const d of data) h.update(d)
  return h.digest()
}

const ONE = Uint8Array.of(1)

/** HKDF-Expand for L <= 32, which needs only the first block T(1) (RFC 5869 §2.3). */
function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  return hmac(prk, info, ONE).subarray(0, length)
}

/** RFC 8188 §2.2, §2.3: CEK and base nonce from the input keying material and salt. */
function contentKeys(ikm: Uint8Array, salt: Uint8Array): { cek: Buffer; nonce: Buffer } {
  const prk = hmac(salt, ikm)
  return {
    cek: expand(prk, enc.encode('Content-Encoding: aes128gcm\0'), 16),
    nonce: expand(prk, enc.encode('Content-Encoding: nonce\0'), 12),
  }
}

/**
 * RFC 8188 aes128gcm with a single record and no padding beyond the 0x02 delimiter. RFC 8291 §4 requires a single
 * record for push messages, with a record size greater than plaintext + delimiter + tag.
 */
export function encryptAes128gcm(
  plaintext: Uint8Array,
  ikm: Uint8Array,
  opts: { salt?: Uint8Array; keyid?: Uint8Array; recordSize?: number } = {},
): Uint8Array {
  const salt = opts.salt ?? randomBytes(SALT_BYTES)
  const keyid = opts.keyid ?? new Uint8Array(0)
  const rs = opts.recordSize ?? DEFAULT_RECORD_SIZE
  if (salt.length !== SALT_BYTES) throw new RangeError('salt must be 16 octets')
  if (keyid.length > 255) throw new RangeError('keyid longer than 255 octets')
  if (!Number.isInteger(rs) || rs > 0xffffffff) throw new RangeError('invalid record size')
  if (plaintext.length + 1 + TAG_BYTES >= rs) throw new RangeError('plaintext does not fit in one record')

  const header = Buffer.alloc(HEADER_FIXED + keyid.length)
  header.set(salt, 0)
  header.writeUInt32BE(rs, SALT_BYTES)
  header[SALT_BYTES + 4] = keyid.length
  header.set(keyid, HEADER_FIXED)

  const { cek, nonce } = contentKeys(ikm, salt)
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([
    header,
    cipher.update(plaintext),
    cipher.update(Uint8Array.of(2)),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
}

/** RFC 8291 §3.3, §3.4: IKM for the content coding from the ECDH secret and the authentication secret. */
function webPushIkm(ecdhSecret: Uint8Array, auth: Uint8Array, uaPublic: Uint8Array, asPublic: Uint8Array): Buffer {
  const prkKey = hmac(auth, ecdhSecret)
  return expand(prkKey, Buffer.concat([enc.encode('WebPush: info\0'), uaPublic, asPublic]), 32)
}

export function checkP256Point(point: Uint8Array, what = 'p256dh'): void {
  if (point.length !== POINT_BYTES || point[0] !== 4)
    throw new RangeError(`${what} must be a 65-octet uncompressed P-256 point`)
  // Verify the point actually lies on P-256 (RFC 8291 §7) using ECDH public-key validation
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  try {
    ecdh.computeSecret(point)
  } catch {
    throw new RangeError(`${what} is not a valid point on P-256`)
  }
}

function checkPoint(point: Uint8Array, what: string): void {
  if (point.length !== POINT_BYTES || point[0] !== 4)
    throw new RangeError(`${what} must be a 65-octet uncompressed P-256 point`)
}

/**
 * RFC 8291 Web Push message encryption. Returns the aes128gcm body; keyid is the sender's ephemeral public key
 * (RFC 8291 §4). Node's ECDH rejects points off the P-256 curve, the check RFC 8291 §7 requires.
 */
export function encryptWebPush(
  payload: Uint8Array,
  subscription: WebPushSubscriptionKeys,
  opts: EncryptOptions = {},
): Uint8Array {
  checkPoint(subscription.p256dh, 'p256dh')
  if (subscription.auth.length !== 16) throw new RangeError('auth must be 16 octets')
  const ecdh = createECDH('prime256v1')
  if (opts.senderPrivateKey) ecdh.setPrivateKey(opts.senderPrivateKey)
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const ikm = webPushIkm(ecdh.computeSecret(subscription.p256dh), subscription.auth, subscription.p256dh, asPublic)
  const options: { salt?: Uint8Array; keyid: Uint8Array; recordSize?: number } = { keyid: asPublic }
  if (opts.salt) options.salt = opts.salt
  if (opts.recordSize !== undefined) options.recordSize = opts.recordSize
  return encryptAes128gcm(payload, ikm, options)
}
