import { createCipheriv, createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto'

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

export interface WebPushReceiverKeys {
  privateKey: Uint8Array
  publicKey: Uint8Array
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

function recordNonce(base: Buffer, seq: number): Buffer {
  const nonce = Buffer.from(base)
  nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ seq) >>> 0, 8)
  return nonce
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

/** RFC 8291 decryption as a user agent does it. The header keyid must be the sender's 65-octet public key. */
export function decryptWebPush(body: Uint8Array, receiver: WebPushReceiverKeys): Uint8Array {
  const { keyid } = parseContentHeader(body)
  checkPoint(keyid, 'keyid')
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(receiver.privateKey)
  const ikm = webPushIkm(ecdh.computeSecret(keyid), receiver.auth, receiver.publicKey, keyid)
  return decryptAes128gcm(body, ikm)
}
