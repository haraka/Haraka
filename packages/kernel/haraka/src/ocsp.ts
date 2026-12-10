import { createHash, X509Certificate } from 'node:crypto'
import type { Logger } from '@haraka/core'

/**
 * OCSP stapling (RFC 6960, RFC 6066 §8) for the TLS listeners: one request per certificate to the responder its
 * Authority Information Access names, cached until halfway to the response's nextUpdate. A certificate without an
 * OCSP URL (Let's Encrypt since 2025) staples nothing. The response is stapled as the responder signed it; the client
 * checks the signature.
 */
export type OcspStapler = (cert: Uint8Array, issuer: Uint8Array | null) => Promise<Uint8Array | null>

export interface OcspOptions {
  readonly log: Logger
  readonly now?: () => number
  /** Per request. */
  readonly timeoutMs?: number
  /** After a failed fetch, the next try waits this long. */
  readonly retryMs?: number
}

/** Responses are a few KiB; a responder that sends more is not one. */
const MAX_RESPONSE = 64 * 1024
const HOUR = 3_600_000

interface Tlv {
  readonly tag: number
  /** The whole TLV. */
  readonly der: Uint8Array
  readonly content: Uint8Array
}

/** One DER TLV at `at` (X.690 §8.1; definite lengths only, as DER requires). */
function tlv(buf: Uint8Array, at = 0): Tlv {
  const tag = buf[at] as number
  let len = buf[at + 1] as number
  let start = at + 2
  if (len & 0x80) {
    const n = len & 0x7f
    if (n === 0 || n > 4) throw new Error('bad DER length')
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + (buf[start + i] as number)
    start += n
  }
  if (Number.isNaN(tag) || start + len > buf.length) throw new Error('truncated DER')
  return { tag, der: buf.subarray(at, start + len), content: buf.subarray(start, start + len) }
}

function children(parent: Tlv): Tlv[] {
  const out: Tlv[] = []
  for (let at = 0; at < parent.content.length; ) {
    const t = tlv(parent.content, at)
    out.push(t)
    at += t.der.length
  }
  return out
}

/** Short-form length only: a one-certificate request without a nonce is under 100 bytes (RFC 5280 serials ≤ 20 octets). */
const wrap = (tag: number, ...parts: Uint8Array[]): Uint8Array => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Uint8Array.of(tag, body.length), body])
}

const SHA1 = Uint8Array.of(0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00)
const sha1 = (b: Uint8Array) => createHash('sha1').update(b).digest()
/** id-pkix-ocsp-basic, 1.3.6.1.5.5.7.48.1.1 */
const BASIC = Buffer.from('06092b0601050507300101', 'hex')

/** The fields of an RFC 5280 TBSCertificate, `[0] version` skipped. */
function tbsFields(cert: Uint8Array): Tlv[] {
  const fields = children(children(tlv(cert))[0] as Tlv)
  return (fields[0] as Tlv).tag === 0xa0 ? fields.slice(1) : fields
}

/**
 * RFC 6960 §4.1.1: an OCSPRequest for one certificate, CertID over SHA-1 (what responders must support, §4.3), no
 * nonce so that one response serves every handshake. Also returns the serial INTEGER the response must name.
 */
export function ocspRequest(cert: Uint8Array, issuer: Uint8Array): { der: Uint8Array; serial: Uint8Array } {
  const [serial, , issuerName] = tbsFields(cert) as [Tlv, Tlv, Tlv]
  const spki = (tbsFields(issuer)[5] as Tlv).der
  // the subjectPublicKey BIT STRING's value, without its unused-bits byte
  const key = (children(tlv(spki))[1] as Tlv).content.subarray(1)
  const certId = wrap(0x30, SHA1, wrap(0x04, sha1(issuerName.der)), wrap(0x04, sha1(key)), serial.der)
  return { der: wrap(0x30, wrap(0x30, wrap(0x30, wrap(0x30, certId)))), serial: serial.der }
}

/** GeneralizedTime `YYYYMMDDHHMMSS[.f]Z` (RFC 5280 §4.1.2.5.2). */
function generalizedTime(t: Tlv): number {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec(Buffer.from(t.content).toString('latin1'))
  if (t.tag !== 0x18 || !m) throw new Error('bad GeneralizedTime')
  const [, y, mo, d, h, mi, s] = m.map(Number) as number[]
  return Date.UTC(y as number, (mo as number) - 1, d, h, mi, s)
}

/**
 * The validity of an OCSPResponse for `serial` (RFC 6960 §4.2.1): its SingleResponse's thisUpdate and nextUpdate.
 * Throws on an unsuccessful response or one that names another certificate.
 */
export function ocspValidity(der: Uint8Array, serial: Uint8Array): { thisUpdate: number; nextUpdate: number | null } {
  const [status, bytes] = children(tlv(der))
  if (status?.tag !== 0x0a || status.content[0] !== 0 || bytes?.tag !== 0xa0) throw new Error('unsuccessful response')
  const [type, octets] = children(children(bytes)[0] as Tlv)
  if (!type || !Buffer.from(type.der).equals(BASIC) || octets?.tag !== 0x04) throw new Error('not a basic response')
  let data = children(children(tlv(octets.content))[0] as Tlv)
  if (data[0]?.tag === 0xa0) data = data.slice(1)
  const responses = children(data[2] as Tlv)
  const single = responses.map(children).find((r) => Buffer.from(children(r[0] as Tlv)[3]?.der ?? []).equals(serial))
  if (!single) throw new Error('no response for this certificate')
  const next = single[3]?.tag === 0xa0 ? generalizedTime(children(single[3])[0] as Tlv) : null
  return { thisUpdate: generalizedTime(single[2] as Tlv), nextUpdate: next }
}

/** The first http(s) OCSP responder URL of a certificate's Authority Information Access, or null. */
export function ocspUrl(cert: X509Certificate): string | null {
  const url = /^OCSP - URI:(.+)$/m.exec(cert.infoAccess ?? '')?.[1]?.trim()
  return url && /^https?:\/\//i.test(url) ? url : null
}

async function post(url: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/ocsp-request', accept: 'application/ocsp-response' },
    body: Buffer.from(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > MAX_RESPONSE) throw new Error(`response over ${MAX_RESPONSE} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

interface Entry {
  readonly response: Uint8Array | null
  /** Fetch again from this time; a stale response is stapled until `expiresAt` while that runs. */
  readonly refreshAt: number
  readonly expiresAt: number
}

export function ocspStapler(opts: OcspOptions): OcspStapler {
  const now = opts.now ?? Date.now
  const cache = new Map<string, Entry>()
  const inflight = new Map<string, Promise<Entry>>()

  const fetchEntry = async (x509: X509Certificate, url: string, cert: Uint8Array, issuer: Uint8Array) => {
    try {
      const req = ocspRequest(cert, issuer)
      const response = await post(url, req.der, opts.timeoutMs ?? 5000)
      const { thisUpdate, nextUpdate } = ocspValidity(response, req.serial)
      const t = now()
      const expiresAt = nextUpdate ?? thisUpdate + HOUR
      opts.log.info(
        `OCSP response for ${x509.subject.replace(/\n/g, ', ')} valid until ${new Date(expiresAt).toISOString()}`,
      )
      return { response, refreshAt: t + (expiresAt - t) / 2, expiresAt }
    } catch (err) {
      opts.log.warn(`OCSP request to ${url} failed: ${(err as Error).message}`)
      const t = now()
      return { response: null, refreshAt: t + (opts.retryMs ?? 5 * 60_000), expiresAt: t }
    }
  }

  return async (cert, issuer) => {
    const x509 = new X509Certificate(cert)
    const url = ocspUrl(x509)
    if (url === null || !issuer) return null
    const key = x509.fingerprint256
    const t = now()
    const held = cache.get(key)
    const fresh = held !== undefined && held.refreshAt > t
    if (!fresh && !inflight.has(key)) {
      const run = fetchEntry(x509, url, cert, issuer)
      inflight.set(key, run)
      void run.then((entry) => {
        inflight.delete(key)
        const keep = entry.response === null && held?.response && held.expiresAt > now()
        cache.set(key, keep ? { ...held, refreshAt: entry.refreshAt } : entry)
      })
    }
    const usable = (e: Entry | undefined) => (e?.response && e.expiresAt > now() ? e.response : null)
    // a valid response is stapled at once while a refresh runs; the first handshake waits for the fetch
    if (usable(held)) return usable(held)
    return usable(await inflight.get(key))
  }
}
