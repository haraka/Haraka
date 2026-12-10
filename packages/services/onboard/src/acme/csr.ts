import { createPublicKey, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import {
  bitString,
  contextConstructed,
  contextPrimitive,
  integer,
  nul,
  octetString,
  oid,
  sequence,
  set,
  utf8String,
} from './der.ts'

export const OID = {
  commonName: '2.5.4.3',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  extensionRequest: '1.2.840.113549.1.9.14',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  sha256WithRsa: '1.2.840.113549.1.1.11',
} as const

export type CertKeyType = 'ecdsa-p256' | 'rsa-2048'

export function generateCertKey(type: CertKeyType = 'ecdsa-p256'): KeyObject {
  return type === 'rsa-2048'
    ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    : generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
}

/** RFC 5280 §4.1.1.2: ECDSA identifiers omit parameters (RFC 5758 §3.2); RSA carries NULL (RFC 4055 §5). */
export function signatureAlgorithm(key: KeyObject): Uint8Array {
  return key.asymmetricKeyType === 'rsa' ? sequence(oid(OID.sha256WithRsa), nul()) : sequence(oid(OID.ecdsaWithSha256))
}

/** Signs `data` with SHA-256: ECDSA in DER (X.509 form), RSA in PKCS#1 v1.5. */
export const signDer = (key: KeyObject, data: Uint8Array): Uint8Array => sign('sha256', data, key)

export const commonNameDn = (cn: string): Uint8Array => sequence(set(sequence(oid(OID.commonName), utf8String(cn))))

/** RFC 5280 §4.2.1.6: GeneralNames of `dNSName [2] IA5String`. */
export const subjectAltNameExtension = (names: readonly string[]): Uint8Array =>
  sequence(
    oid(OID.subjectAltName),
    octetString(sequence(...names.map((n) => contextPrimitive(2, Buffer.from(n, 'ascii'))))),
  )

/**
 * A PKCS#10 request (RFC 2986 §4): CN = the first name, every name in a subjectAltName extension request (RFC 8555
 * §7.4 wants the identifiers in the SAN; the CN is for old clients).
 */
export function buildCsr(names: readonly string[], key: KeyObject): Uint8Array {
  const [first] = names
  if (first === undefined) throw new Error('acme: a CSR needs at least one name')
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' })
  const info = sequence(
    integer(0),
    commonNameDn(first),
    spki,
    contextConstructed(0, sequence(oid(OID.extensionRequest), set(sequence(subjectAltNameExtension(names))))),
  )
  return sequence(info, signatureAlgorithm(key), bitString(signDer(key, info)))
}
