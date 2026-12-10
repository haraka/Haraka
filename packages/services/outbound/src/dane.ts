import { createHash, X509Certificate } from 'node:crypto'
import type { Cancellable, DnsResolver, TlsaRecord } from '@haraka/core'

/** RFC 7672 §2.2: what a TLSA lookup for one MX host says about its TLS. */
export type DaneState =
  | { readonly state: 'secure'; readonly tlsa: readonly TlsaRecord[] }
  /** No secure TLSA RRset: the operator's policy applies. */
  | { readonly state: 'insecure' }
  /** The lookup failed (a validating resolver answers SERVFAIL for bogus data): the host must not be used. */
  | { readonly state: 'bogus'; readonly error: string }

/**
 * The TLSA RRset of an MX host (RFC 7672 §2.2). DANE applies only when the MX RRset (or, for an implicit MX, the
 * domain's address records) and the host's address records were DNSSEC-validated, and the TLSA RRset itself was.
 */
export async function daneLookup(
  host: string,
  port: number,
  dns: DnsResolver,
  mxSecure: boolean,
  signal?: Cancellable,
): Promise<DaneState> {
  if (!mxSecure) return { state: 'insecure' }
  try {
    const a = await dns.resolve(host, 'A', signal).catch(() => dns.resolve(host, 'AAAA', signal))
    if (!a.authenticated) return { state: 'insecure' }
    const answer = await dns.resolve(`_${port}._tcp.${host}`, 'TLSA', signal)
    if (!answer.authenticated || answer.records.length === 0) return { state: 'insecure' }
    return { state: 'secure', tlsa: answer.records }
  } catch (err) {
    return { state: 'bogus', error: (err as Error).message }
  }
}

/** RFC 7672 §3.1.3: SMTP uses DANE-TA(2) and DANE-EE(3) only; PKIX-TA(0) and PKIX-EE(1) records are unusable. */
export const usable = (r: TlsaRecord): boolean =>
  (r.usage === 2 || r.usage === 3) && (r.selector === 0 || r.selector === 1) && r.matchingType <= 2

function associated(cert: X509Certificate, r: TlsaRecord): boolean {
  const content = r.selector === 0 ? cert.raw : cert.publicKey.export({ type: 'spki', format: 'der' })
  const want = Buffer.from(r.data)
  if (r.matchingType === 0) return Buffer.compare(content, want) === 0
  return createHash(r.matchingType === 1 ? 'sha256' : 'sha512')
    .update(content)
    .digest()
    .equals(want)
}

export type DaneMatch = { readonly ok: true; readonly usage: 2 | 3 } | { readonly ok: false; readonly reason: string }

/**
 * RFC 7672 §3.1 / RFC 7671: a DANE-EE record matches the leaf alone (no name or expiry check); a DANE-TA record matches
 * a certificate the server sent, the leaf must chain to it by signature, and its name must be the MX host (§3.2.2).
 */
export function matchTlsa(records: readonly TlsaRecord[], chainDer: readonly Uint8Array[], host: string): DaneMatch {
  const rs = records.filter(usable)
  if (rs.length === 0) return { ok: false, reason: 'no usable TLSA record' }
  const chain = chainDer.map((d) => new X509Certificate(Buffer.from(d)))
  const leaf = chain[0]
  if (!leaf) return { ok: false, reason: 'the server sent no certificate' }
  if (rs.some((r) => r.usage === 3 && associated(leaf, r))) return { ok: true, usage: 3 }
  for (const [i, ta] of chain.entries()) {
    if (!rs.some((r) => r.usage === 2 && associated(ta, r))) continue
    const signed = chain.slice(0, i).every((c, j) => {
      const issuer = chain[j + 1] as X509Certificate
      return c.checkIssued(issuer) && c.verify(issuer.publicKey)
    })
    const now = Date.now()
    const current = chain.slice(0, i + 1).every((c) => Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo))
    if (signed && current && leaf.checkHost(host)) return { ok: true, usage: 2 }
  }
  return { ok: false, reason: 'no TLSA record matches the certificate chain' }
}

/** TLSA records as RFC 8460 `policy-string` lines: `usage selector type hex`. */
export const tlsaStrings = (records: readonly TlsaRecord[]): string[] =>
  records.map((r) => `${r.usage} ${r.selector} ${r.matchingType} ${Buffer.from(r.data).toString('hex')}`)
