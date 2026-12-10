import { createPublicKey, type KeyObject, randomBytes } from 'node:crypto'
import { commonNameDn, generateCertKey, OID, signatureAlgorithm, signDer, subjectAltNameExtension } from './csr.ts'
import { bitString, boolean, contextConstructed, integer, octetString, oid, sequence, time } from './der.ts'

export const toPem = (der: Uint8Array, label = 'CERTIFICATE'): string =>
  `-----BEGIN ${label}-----\n${(
    Buffer.from(der)
      .toString('base64')
      .match(/.{1,64}/g) as string[]
  ).join('\n')}\n-----END ${label}-----\n`

/** RFC 5280 §4.1.2.9 Extension: the value is DER inside an OCTET STRING; `critical` DEFAULT FALSE is omitted. */
export const extension = (id: string, critical: boolean, value: Uint8Array): Uint8Array =>
  sequence(oid(id), ...(critical ? [boolean(true)] : []), octetString(value))

export interface CertificateFields {
  /** Private key that signs the certificate. */
  readonly issuerKey: KeyObject
  readonly issuer: Uint8Array
  readonly subject: Uint8Array
  /** Private or public key the certificate certifies. */
  readonly subjectKey: KeyObject
  readonly notBefore: number
  readonly notAfter: number
  readonly extensions: readonly Uint8Array[]
}

/** RFC 5280 §4.1: an X.509 v3 certificate with a random positive 128-bit serial (§4.1.2.2). */
export function buildCertificate(f: CertificateFields): Uint8Array {
  const serial = randomBytes(16)
  serial[0] = ((serial[0] as number) & 0x7f) | 0x01
  const alg = signatureAlgorithm(f.issuerKey)
  const subjectPublic = f.subjectKey.type === 'public' ? f.subjectKey : createPublicKey(f.subjectKey)
  const tbs = sequence(
    contextConstructed(0, integer(2)),
    integer(serial),
    alg,
    f.issuer,
    sequence(time(f.notBefore), time(f.notAfter)),
    f.subject,
    subjectPublic.export({ type: 'spki', format: 'der' }),
    contextConstructed(3, sequence(...f.extensions)),
  )
  return sequence(tbs, alg, bitString(signDer(f.issuerKey, tbs)))
}

/** RFC 5280 §4.2.1.3 named bits: digitalSignature(0), keyEncipherment(2). */
const keyUsage = (rsa: boolean): Uint8Array =>
  extension(OID.keyUsage, true, rsa ? bitString(Uint8Array.of(0xa0), 5) : bitString(Uint8Array.of(0x80), 7))

/**
 * A self-signed server certificate for the first start, before ACME: CN = the first name, every name a dNSName,
 * CA:false, serverAuth. RSA keys also get keyEncipherment for TLS 1.2 RSA key exchange.
 */
export function selfSignedCertificate(
  names: readonly string[],
  opts: { readonly days?: number; readonly algorithm?: 'ec' | 'rsa'; readonly now?: number } = {},
): { key: string; cert: string } {
  const [first] = names
  if (first === undefined) throw new Error('acme: a certificate needs at least one name')
  const rsa = opts.algorithm === 'rsa'
  const key = generateCertKey(rsa ? 'rsa-2048' : 'ecdsa-p256')
  const now = opts.now ?? Date.now()
  const dn = commonNameDn(first)
  const der = buildCertificate({
    issuerKey: key,
    issuer: dn,
    subject: dn,
    subjectKey: key,
    notBefore: now - 3_600_000,
    notAfter: now + (opts.days ?? 365) * 86_400_000,
    extensions: [
      extension(OID.basicConstraints, true, sequence()),
      keyUsage(rsa),
      extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
      subjectAltNameExtension(names),
    ],
  })
  return { key: key.export({ type: 'pkcs8', format: 'pem' }) as string, cert: toPem(der) }
}
