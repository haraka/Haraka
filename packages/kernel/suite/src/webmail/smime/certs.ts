import type * as asn1js from 'asn1js'
import * as pkijs from 'pkijs'
import { binary, fromBase64, toBase64 } from './mime.ts'
import { RSA_ENCRYPTION } from './rsa.ts'

const OID = {
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  emailAddress: '1.2.840.113549.1.9.1',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  basicConstraints: '2.5.29.19',
  subjectAltName: '2.5.29.17',
  subjectKeyIdentifier: '2.5.29.14',
  emailProtection: '1.3.6.1.5.5.7.3.4',
  anyExtendedKeyUsage: '2.5.29.37.0',
} as const

/** What the webmail shows and decides with about a certificate. */
export interface CertInfo {
  /** SHA-256 of the DER, lower-case hex: the certificate's identity in storage. */
  readonly fingerprint: string
  /** The subject's common name (or the whole subject when it has none). */
  readonly name: string
  readonly issuer: string
  /** Lower-cased: subjectAltName rfc822Name entries, else the subject's emailAddress (RFC 8550 §3). */
  readonly emails: readonly string[]
  readonly notBefore: number
  readonly notAfter: number
  readonly isCa: boolean
  /** RFC 8550 §4.4: keyUsage digitalSignature or nonRepudiation, extKeyUsage emailProtection (each when present). */
  readonly canSign: boolean
  /** An RSA key with keyUsage keyEncipherment and extKeyUsage emailProtection (each when present). */
  readonly canEncrypt: boolean
}

const BEGIN = '-----BEGIN CERTIFICATE-----'
const END = '-----END CERTIFICATE-----'

/** The certificates in a file: PEM blocks (one or more), else one DER certificate. */
export function readCertificates(input: Uint8Array): Uint8Array[] {
  const text = binary(input)
  const pem: Uint8Array[] = []
  for (let at = text.indexOf(BEGIN); at >= 0; at = text.indexOf(BEGIN, at)) {
    const end = text.indexOf(END, at)
    if (end < 0) break
    pem.push(fromBase64(text.slice(at + BEGIN.length, end)))
    at = end + END.length
  }
  if (pem.length > 0) return pem
  parseCertificate(input)
  return [input]
}

export function parseCertificate(der: Uint8Array): pkijs.Certificate {
  try {
    return pkijs.Certificate.fromBER(der as Uint8Array<ArrayBuffer>)
  } catch {
    throw new Error('not a certificate')
  }
}

export function certificateDer(cert: pkijs.Certificate): Uint8Array {
  return new Uint8Array(cert.toSchema().toBER(false))
}

export function toPem(der: Uint8Array, label = 'CERTIFICATE'): string {
  return `-----BEGIN ${label}-----\n${(toBase64(der).match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`
}

export async function fingerprint(der: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', der as Uint8Array<ArrayBuffer>))
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
}

function attribute(name: pkijs.RelativeDistinguishedNames, type: string): string | undefined {
  const tv = name.typesAndValues.find((t) => t.type === type)
  const v = tv?.value.valueBlock as { value?: unknown } | undefined
  return typeof v?.value === 'string' ? v.value : undefined
}

function nameText(name: pkijs.RelativeDistinguishedNames): string {
  const cn = attribute(name, OID.commonName)
  const o = attribute(name, OID.organization)
  if (cn !== undefined) return o !== undefined && o !== cn ? `${cn} (${o})` : cn
  return o ?? attribute(name, OID.emailAddress) ?? 'unnamed'
}

function extension(cert: pkijs.Certificate, id: string): pkijs.Extension | undefined {
  return cert.extensions?.find((e) => e.extnID === id)
}

/** The subjectKeyIdentifier (RFC 5280 §4.2.1.2), which CMS may name a recipient by instead of issuer and serial. */
export function subjectKeyId(cert: pkijs.Certificate): Uint8Array | undefined {
  const ski = extension(cert, OID.subjectKeyIdentifier)?.parsedValue as asn1js.OctetString | undefined
  return ski?.valueBlock.valueHexView
}

export function certificateEmails(cert: pkijs.Certificate): string[] {
  const san = extension(cert, OID.subjectAltName)?.parsedValue as pkijs.AltName | undefined
  const fromSan = (san?.altNames ?? []).filter((n) => n.type === 1).map((n) => String(n.value).toLowerCase())
  if (fromSan.length > 0) return fromSan
  const subject = attribute(cert.subject, OID.emailAddress)
  return subject === undefined ? [] : [subject.toLowerCase()]
}

/** keyUsage bits (RFC 5280 §4.2.1.3), bit 0 first; null when the extension is absent. */
function keyUsage(cert: pkijs.Certificate): ((bit: number) => boolean) | null {
  const ku = extension(cert, OID.keyUsage)?.parsedValue as asn1js.BitString | undefined
  if (ku === undefined) return null
  const view = ku.valueBlock.valueHexView
  return (bit) => (((view[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) === 1
}

/** RFC 8550 §4.4.4: no extKeyUsage, or one that includes emailProtection (or anyExtendedKeyUsage). */
export function forEmail(cert: pkijs.Certificate): boolean {
  const eku = extension(cert, OID.extKeyUsage)?.parsedValue as pkijs.ExtKeyUsage | undefined
  return eku === undefined || eku.keyPurposes.some((p) => p === OID.emailProtection || p === OID.anyExtendedKeyUsage)
}

export async function certInfo(cert: pkijs.Certificate): Promise<CertInfo> {
  const usage = keyUsage(cert)
  const bc = extension(cert, OID.basicConstraints)?.parsedValue as pkijs.BasicConstraints | undefined
  const email = forEmail(cert)
  return {
    fingerprint: await fingerprint(certificateDer(cert)),
    name: nameText(cert.subject),
    issuer: nameText(cert.issuer),
    emails: certificateEmails(cert),
    notBefore: cert.notBefore.value.getTime(),
    notAfter: cert.notAfter.value.getTime(),
    isCa: bc?.cA === true,
    canSign: email && (usage === null || usage(0) || usage(1)),
    canEncrypt:
      email && cert.subjectPublicKeyInfo.algorithm.algorithmId === RSA_ENCRYPTION && (usage === null || usage(2)),
  }
}

const sameTbs = (a: pkijs.Certificate, b: pkijs.Certificate): boolean => {
  const x = a.tbsView
  const y = b.tbsView
  return x.length === y.length && x.every((v, i) => v === y[i])
}

export type ChainResult = { readonly trusted: true } | { readonly trusted: false; readonly reason: string }

/**
 * Whether `leaf` chains to one of `anchors` at `at` through `intermediates` (RFC 5280 §6 as PKI.js does it: names,
 * signatures, validity, CA flags). No revocation check: the browser cannot fetch CRLs or ask OCSP responders across
 * origins. A leaf the user trusts directly is trusted as it is.
 */
export async function verifyChain(
  leaf: pkijs.Certificate,
  intermediates: readonly pkijs.Certificate[],
  anchors: readonly pkijs.Certificate[],
  at: Date,
): Promise<ChainResult> {
  if (anchors.some((a) => sameTbs(a, leaf))) return { trusted: true }
  // PKI.js takes the last certificate as the end entity
  const engine = new pkijs.CertificateChainValidationEngine({
    trustedCerts: [...anchors],
    certs: [...intermediates.filter((c) => !sameTbs(c, leaf)), leaf],
    checkDate: at,
  })
  const r = await engine.verify()
  return r.result ? { trusted: true } : { trusted: false, reason: r.resultMessage }
}

/** Whether `at` is inside the certificate's validity period. */
export function validAt(cert: pkijs.Certificate, at: Date): boolean {
  return cert.notBefore.value <= at && at <= cert.notAfter.value
}
