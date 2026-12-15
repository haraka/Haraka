import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject, X509Certificate } from 'node:crypto'
import type { TlsCredentials } from 'haraka/core'

/**
 * A CMS SignedData (RFC 5652) over an Apple configuration profile, signed with the server's TLS certificate and key:
 * iOS and macOS show a profile as "Verified" only when its signer chains to a root the device trusts, and the Let's
 * Encrypt (or other public) chain behind the HTTPS listener is the one every iPhone already trusts. The content-type
 * and message-digest signed attributes are included (RFC 5652 §5.3), as Apple's own `security cms` does.
 */

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha256WithRsa: '1.2.840.113549.1.1.11',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  ecdsaWithSha384: '1.2.840.10045.4.3.3',
} as const

/*
 * A minimal ASN.1 DER writer (X.690 §8, §10), as `haraka-suite/onboard` has for certificates; the two packages do not
 * depend on each other.
 */

function length(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n)
  const bytes: number[] = []
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256)
  return Uint8Array.of(0x80 | bytes.length, ...bytes)
}

function tlv(tag: number, ...content: readonly Uint8Array[]): Uint8Array {
  const body = Buffer.concat(content)
  return Buffer.concat([Uint8Array.of(tag), length(body.length), body])
}

const sequence = (...items: readonly Uint8Array[]): Uint8Array => tlv(0x30, ...items)

/** X.690 §11.6: a SET OF is sorted by its encodings. */
const set = (...items: readonly Uint8Array[]): Uint8Array => tlv(0x31, ...[...items].sort(Buffer.compare))

function oid(dotted: string): Uint8Array {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number)
  const out = [first * 40 + second]
  for (const arc of rest) {
    const group = [arc & 0x7f]
    for (let v = arc >> 7; v > 0; v >>= 7) group.unshift((v & 0x7f) | 0x80)
    out.push(...group)
  }
  return tlv(0x06, Uint8Array.from(out))
}

const integer = (value: number): Uint8Array => tlv(0x02, Uint8Array.of(value))
const octetString = (bytes: Uint8Array): Uint8Array => tlv(0x04, bytes)
const nul = (): Uint8Array => tlv(0x05)

/** `der` with its universal tag replaced by `[n]`: an IMPLICIT SET (RFC 5652 §5.3 signedAttrs, §5.2 certificates). */
const implicit = (n: number, der: Uint8Array): Uint8Array => Buffer.concat([Uint8Array.of(0xa0 | n), der.subarray(1)])

/** `der` wrapped in `[n]` (EXPLICIT). */
const explicit = (n: number, der: Uint8Array): Uint8Array => tlv(0xa0 | n, der)

interface Element {
  readonly tag: number
  /** Where the content starts (`start + header`) and where the element ends. */
  readonly start: number
  readonly end: number
  readonly header: number
}

/** The element at `offset`: its tag, and where its content starts and ends (X.690 §8.1). */
function element(buf: Uint8Array, offset: number): Element {
  const tag = buf[offset] as number
  let len = buf[offset + 1] as number
  let header = 2
  if (len & 0x80) {
    const n = len & 0x7f
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + (buf[offset + 2 + i] as number)
    header = 2 + n
  }
  return { tag, start: offset, header, end: offset + header + len }
}

/** The first certificate's IssuerAndSerialNumber (RFC 5652 §5.3.1), as OpenSSL and Apple's `security cms` identify the signer. */
function issuerAndSerial(certificate: Uint8Array): Uint8Array {
  const cert = element(certificate, 0)
  const tbs = element(certificate, cert.start + cert.header)
  let e = element(certificate, tbs.start + tbs.header)
  if (e.tag === 0xa0) e = element(certificate, e.end) // version [0] EXPLICIT, absent in a v1 certificate
  const serial = certificate.subarray(e.start, e.end)
  const algorithm = element(certificate, e.end)
  const issuer = element(certificate, algorithm.end)
  return sequence(certificate.subarray(issuer.start, issuer.end), serial)
}

/** Every certificate of a PEM chain (the leaf first) in DER; empty when the input holds no certificate. */
function chainDer(cert: string | Uint8Array): Uint8Array[] {
  const pem = typeof cert === 'string' ? cert : Buffer.from(cert).toString('utf8')
  return pem.split('-----BEGIN CERTIFICATE-----').flatMap((block) => {
    const end = block.indexOf('-----END CERTIFICATE-----')
    return end === -1 ? [] : [Buffer.from(block.slice(0, end).replace(/\s+/g, ''), 'base64')]
  })
}

interface SignatureScheme {
  readonly digest: 'sha256' | 'sha384'
  readonly digestOid: string
  readonly algorithm: Uint8Array
}

/** RFC 5652 §6 with RFC 4055 §5 (RSA PKCS#1 v1.5 carries NULL) and RFC 5758 §3.2 (ECDSA omits parameters). */
function schemeFor(key: KeyObject): SignatureScheme {
  const type = key.asymmetricKeyType
  if (type === 'rsa')
    return { digest: 'sha256', digestOid: OID.sha256, algorithm: sequence(oid(OID.sha256WithRsa), nul()) }
  if (type === 'ec') {
    const curve = key.asymmetricKeyDetails?.namedCurve
    if (curve === 'prime256v1')
      return { digest: 'sha256', digestOid: OID.sha256, algorithm: sequence(oid(OID.ecdsaWithSha256)) }
    if (curve === 'secp384r1')
      return { digest: 'sha384', digestOid: OID.sha384, algorithm: sequence(oid(OID.ecdsaWithSha384)) }
    throw new Error(`mobileconfig: cannot sign with a ${curve ?? 'unnamed'} EC key; P-256 and P-384 only`)
  }
  throw new Error(`mobileconfig: cannot sign with a ${type} key; RSA or ECDSA only`)
}

interface Signer {
  readonly key: KeyObject
  readonly chain: readonly Uint8Array[]
  readonly signerId: Uint8Array
  readonly scheme: SignatureScheme
}

/** Parsed and checked credentials: the profile is served unauthenticated, and certificate stores hand out the same object. */
const signers = new WeakMap<TlsCredentials, Signer>()

function signerOf(creds: TlsCredentials): Signer {
  const known = signers.get(creds)
  if (known) return known
  const key = createPrivateKey(creds.key)
  const chain = chainDer(creds.cert)
  const leaf = chain[0]
  if (leaf === undefined) throw new Error('mobileconfig: the TLS certificate holds no PEM certificate')
  const scheme = schemeFor(key)
  const spki = (k: KeyObject): Buffer => k.export({ type: 'spki', format: 'der' })
  if (!spki(createPublicKey(key)).equals(spki(new X509Certificate(leaf).publicKey)))
    throw new Error('mobileconfig: the TLS key does not match the first certificate in the chain')
  const signer = { key, chain, signerId: issuerAndSerial(leaf), scheme }
  signers.set(creds, signer)
  return signer
}

/**
 * `profile` wrapped in a DER CMS SignedData (RFC 5652) under `creds`, carrying the whole chain so the device can build
 * the path to its trust anchor. Throws when the key or the certificate cannot sign: an encrypted or malformed key, a
 * key of another type, or a key that does not match the first certificate.
 */
export function signedProfile(profile: string, creds: TlsCredentials): Uint8Array {
  const { key, chain, signerId, scheme } = signerOf(creds)
  const content = Buffer.from(profile, 'utf8')
  const digest = createHash(scheme.digest).update(content).digest()
  const signedAttrs = set(
    sequence(oid(OID.contentType), set(oid(OID.data))),
    sequence(oid(OID.messageDigest), set(octetString(digest))),
  )
  const signerInfo = sequence(
    integer(1),
    signerId,
    sequence(oid(scheme.digestOid), nul()),
    implicit(0, signedAttrs),
    scheme.algorithm,
    octetString(sign(scheme.digest, signedAttrs, key)),
  )
  const signedData = sequence(
    integer(1),
    set(sequence(oid(scheme.digestOid), nul())),
    sequence(oid(OID.data), explicit(0, octetString(content))),
    implicit(0, set(...chain)),
    set(signerInfo),
  )
  return sequence(oid(OID.signedData), explicit(0, signedData))
}
