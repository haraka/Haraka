import { createHash, createPrivateKey, type KeyObject, sign } from 'node:crypto'
import { canonicalDomain } from '#idna'
import { BodyCanonicalizer, type Canon, relaxedHeader, simpleHeader } from './canon.ts'

export type DkimAlgorithm = 'rsa-sha256' | 'ed25519-sha256'

export interface DkimKey {
  readonly domain: string
  readonly selector: string
  readonly privateKey: KeyObject
  readonly algorithm: DkimAlgorithm
}

export interface DkimHeader {
  readonly name: string
  /** After the colon, folding kept, final CRLF removed (core `HeaderField.raw`). */
  readonly raw: string
}

export interface SignOptions {
  readonly headerCanon?: Canon
  readonly bodyCanon?: Canon
  /** Header names to sign, when present (lower-case). */
  readonly headers?: readonly string[]
  /** Names signed once more than they occur, so none can be added later (RFC 6376 §8.15). */
  readonly oversign?: readonly string[]
  /** Signature lifetime in seconds (`x=`); none when unset. */
  readonly expireSeconds?: number
  /** Seconds since the epoch, for `t=`. */
  readonly now?: number
}

/** RFC 6376 §5.4.1's recommended set, plus the MIME and list fields. */
export const DEFAULT_SIGNED_HEADERS: readonly string[] = [
  'from',
  'sender',
  'reply-to',
  'subject',
  'date',
  'message-id',
  'to',
  'cc',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'content-id',
  'content-description',
  'resent-date',
  'resent-from',
  'resent-sender',
  'resent-to',
  'resent-cc',
  'resent-message-id',
  'in-reply-to',
  'references',
  'list-id',
  'list-help',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'list-subscribe',
  'list-post',
  'list-owner',
  'list-archive',
]

export const DEFAULT_OVERSIGNED: readonly string[] = ['from', 'subject', 'to', 'cc', 'reply-to', 'date']

/** A PEM (PKCS#8 or PKCS#1) private key as a DKIM key; the algorithm follows the key type. */
export function dkimKey(domain: string, selector: string, pem: string | Uint8Array): DkimKey {
  const privateKey = createPrivateKey(typeof pem === 'string' ? pem : Buffer.from(pem))
  const type = privateKey.asymmetricKeyType
  if (type !== 'rsa' && type !== 'ed25519')
    throw new Error(`DKIM key ${selector}._domainkey.${domain}: unsupported key type ${type}`)
  return {
    domain: domain.toLowerCase(),
    selector,
    privateKey,
    algorithm: type === 'rsa' ? 'rsa-sha256' : 'ed25519-sha256',
  }
}

/** Hashes a body stream as it flows (06 M11: no second pass over a large message). */
export class BodyHasher {
  readonly #canon: BodyCanonicalizer
  readonly #hash = createHash('sha256')

  constructor(canon: Canon) {
    this.#canon = new BodyCanonicalizer(canon)
  }

  update(chunk: Uint8Array): void {
    this.#hash.update(this.#canon.update(chunk))
  }

  digest(): string {
    this.#hash.update(this.#canon.final())
    return this.#hash.digest('base64')
  }
}

/**
 * The header fields to sign, bottom-up for repeated names (RFC 6376 §5.4.2), then each oversigned name once more.
 * Returns the `h=` names and the fields in that order.
 */
export function selectHeaders(
  fields: readonly DkimHeader[],
  names: readonly string[],
  oversign: readonly string[],
): { readonly h: string[]; readonly picked: DkimHeader[] } {
  const remaining = new Map<string, DkimHeader[]>()
  for (const f of fields) {
    const key = f.name.toLowerCase()
    const list = remaining.get(key) ?? []
    list.push(f)
    remaining.set(key, list)
  }
  const h: string[] = []
  const picked: DkimHeader[] = []
  for (const name of names) {
    const list = remaining.get(name) ?? []
    for (let f = list.pop(); f; f = list.pop()) {
      h.push(name)
      picked.push(f)
    }
  }
  for (const name of oversign) if (names.includes(name)) h.push(name)
  return { h, picked }
}

const fold = (tags: readonly string[]): string => {
  const lines: string[] = []
  let line = ''
  for (const tag of tags) {
    if (line && line.length + tag.length + 2 > 76) {
      lines.push(line)
      line = ''
    }
    line += line ? ` ${tag}` : tag
  }
  if (line) lines.push(line)
  return ` ${lines.join('\r\n\t')}`
}

/** `b=` split into 76-column lines (any WSP in b= is ignored by verifiers, RFC 6376 §3.5). */
const foldBase64 = (b64: string): string => b64.replace(/(.{72})(?=.)/g, '$1\r\n\t ')

/**
 * One DKIM-Signature field value (after the colon) for a message, given its header fields and the body hash for the
 * body canonicalization used. Signing covers the canonical selected headers and this field with an empty `b=`.
 * Ed25519 signs the SHA-256 of that data (RFC 8463 §3); RSA signs the data with RSASSA-PKCS1-v1_5/SHA-256.
 */
export function signHeaders(
  key: DkimKey,
  fields: readonly DkimHeader[],
  bodyHash: string,
  opts: SignOptions = {},
): string {
  const hc = opts.headerCanon ?? 'relaxed'
  const bc = opts.bodyCanon ?? 'relaxed'
  const { h, picked } = selectHeaders(
    fields,
    opts.headers ?? DEFAULT_SIGNED_HEADERS,
    opts.oversign ?? DEFAULT_OVERSIGNED,
  )
  const t = opts.now ?? Math.floor(Date.now() / 1000)
  const tags = [
    'v=1;',
    `a=${key.algorithm};`,
    `c=${hc}/${bc};`,
    `d=${key.domain};`,
    `s=${key.selector};`,
    `t=${t};`,
    ...(opts.expireSeconds ? [`x=${t + opts.expireSeconds};`] : []),
    `h=${h.join(':')};`,
    `bh=${bodyHash};`,
    'b=',
  ]
  const unsigned = fold(tags)
  const canon = hc === 'relaxed' ? relaxedHeader : simpleHeader
  const data = picked.map((f) => canon(f.name, f.raw)).join('') + canon('DKIM-Signature', unsigned).replace(/\r\n$/, '')
  const b =
    key.algorithm === 'rsa-sha256'
      ? sign('sha256', Buffer.from(data), key.privateKey)
      : sign(null, createHash('sha256').update(data).digest(), key.privateKey)
  return `${unsigned}${foldBase64(b.toString('base64'))}`
}

/** Splits a raw message into header fields and the body offset. */
export function parseHeaderBlock(message: Uint8Array): { readonly fields: DkimHeader[]; readonly bodyStart: number } {
  const b = Buffer.from(message.buffer, message.byteOffset, message.byteLength)
  const end = b.indexOf('\r\n\r\n')
  const headerText = (end < 0 ? b : b.subarray(0, end + 2)).toString('utf8')
  const bodyStart = end < 0 ? b.length : end + 4
  const fields: DkimHeader[] = []
  for (const line of headerText.split(/(?<=\r\n)(?![ \t])/)) {
    const colon = line.indexOf(':')
    if (colon < 1) continue
    fields.push({ name: line.slice(0, colon), raw: line.slice(colon + 1).replace(/\r\n$/, '') })
  }
  return { fields, bodyStart }
}

/** Signs a whole message with each key; returns the DKIM-Signature values, first key first. */
export function signMessage(message: Uint8Array, keys: readonly DkimKey[], opts: SignOptions = {}): string[] {
  const { fields, bodyStart } = parseHeaderBlock(message)
  const body = message.subarray(bodyStart)
  const hashes = new Map<Canon, string>()
  return keys.map((key) => {
    const bc = opts.bodyCanon ?? 'relaxed'
    let bh = hashes.get(bc)
    if (bh === undefined) {
      const hasher = new BodyHasher(bc)
      hasher.update(body)
      bh = hasher.digest()
      hashes.set(bc, bh)
    }
    return signHeaders(key, fields, bh, opts)
  })
}

/** The `d=` domains of a message's DKIM-Signature fields, lower-case. */
export function signedDomains(fields: readonly DkimHeader[]): Set<string> {
  const out = new Set<string>()
  for (const f of fields) {
    if (f.name.toLowerCase() !== 'dkim-signature') continue
    const d = /(?:^|;)\s*d\s*=\s*([^;\s]+)/.exec(f.raw.replace(/\r\n/g, ''))?.[1]
    if (d) out.add(canonicalDomain(d) ?? d.toLowerCase())
  }
  return out
}

/**
 * `message` with a DKIM-Signature per key on top, first key first; unchanged without keys or when it carries a
 * signature for their domain already, so two signers on one path add one signature per domain.
 */
export function withSignatures(message: Uint8Array, keys: readonly DkimKey[], opts: SignOptions = {}): Uint8Array {
  const domain = keys[0]?.domain.toLowerCase()
  if (domain === undefined || signedDomains(parseHeaderBlock(message).fields).has(domain)) return message
  const sigs = signMessage(message, keys, opts).map((s) => `DKIM-Signature:${s}\r\n`)
  return new Uint8Array(Buffer.concat([Buffer.from(sigs.join('')), message]))
}
