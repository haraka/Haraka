import * as asn1js from 'asn1js'
import * as pkijs from 'pkijs'
import { type CertInfo, certificateDer, certInfo, forEmail, subjectKeyId, validAt, verifyChain } from './certs.ts'
import { RSA_ENCRYPTION, rsaDecrypt, rsaEncrypt, rsaPrivateKey, rsaPublicKey } from './rsa.ts'

/** CMS content types and algorithms (RFC 5652, RFC 3565, RFC 8551 §2). */
const CT = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  envelopedData: '1.2.840.113549.1.7.3',
  authEnvelopedData: '1.2.840.113549.1.9.16.1.23',
} as const
const ATTR = {
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
} as const
const AES_CBC: Readonly<Record<string, number>> = {
  '2.16.840.1.101.3.4.1.2': 128,
  '2.16.840.1.101.3.4.1.22': 192,
  '2.16.840.1.101.3.4.1.42': 256,
}
const AES256_CBC = '2.16.840.1.101.3.4.1.42'
const CURVES: Readonly<Record<string, string>> = {
  '1.2.840.10045.3.1.7': 'P-256',
  '1.3.132.0.34': 'P-384',
  '1.3.132.0.35': 'P-521',
}
const EC_PUBLIC_KEY = '1.2.840.10045.2.1'

const buf = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer

/** WebCrypto's key type under both the DOM and the Node type libraries this file is checked with. */
export type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>

/** A user's private key: the PKCS#8 bytes for decryption and a non-extractable WebCrypto key for signing. */
export interface PrivateKey {
  readonly pkcs8: Uint8Array
  readonly info: pkijs.PrivateKeyInfo
  readonly signing: Key
}

export async function importPrivateKey(pkcs8: Uint8Array): Promise<PrivateKey> {
  try {
    const info = pkijs.PrivateKeyInfo.fromBER(buf(pkcs8))
    const alg = info.privateKeyAlgorithm
    const curve = CURVES[(alg.algorithmParams as asn1js.ObjectIdentifier | undefined)?.valueBlock.toString() ?? '']
    const params =
      alg.algorithmId === RSA_ENCRYPTION
        ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
        : { name: 'ECDSA', namedCurve: alg.algorithmId === EC_PUBLIC_KEY && curve !== undefined ? curve : 'none' }
    const signing = await crypto.subtle.importKey('pkcs8', buf(pkcs8), params, false, ['sign'])
    return { pkcs8, info, signing }
  } catch {
    throw new Error('The key type is not supported (RSA, and elliptic curve keys on P-256, P-384 or P-521, are)')
  }
}

/** Whether `key` is the private half of `cert`'s public key. */
export function keyMatches(key: PrivateKey, cert: pkijs.Certificate): boolean {
  const spki = cert.subjectPublicKeyInfo
  if (key.info.privateKeyAlgorithm.algorithmId === RSA_ENCRYPTION) {
    if (spki.algorithm.algorithmId !== RSA_ENCRYPTION) return false
    return rsaPrivateKey(key.info).n === rsaPublicKey(cert).n
  }
  const mine = (key.info.parsedKey as pkijs.ECPrivateKey).publicKey
  const theirs = spki.parsedKey as pkijs.ECPublicKey | undefined
  // a PKCS#8 EC key may leave out its public point (RFC 5915 §3); then only the key type can be compared
  if (mine === undefined || theirs === undefined) return spki.algorithm.algorithmId === EC_PUBLIC_KEY
  return (
    equal(new Uint8Array(mine.x), new Uint8Array(theirs.x)) && equal(new Uint8Array(mine.y), new Uint8Array(theirs.y))
  )
}

export interface Signer {
  readonly cert: pkijs.Certificate
  /** Intermediates sent with the signature so recipients can build the path. */
  readonly chain: readonly pkijs.Certificate[]
  readonly key: PrivateKey
}

/** A detached SignedData (RFC 5652 §5) over `content`, SHA-256, with contentType, messageDigest and signingTime. */
export async function sign(content: Uint8Array, signer: Signer, now = new Date()): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', buf(content))
  const signed = new pkijs.SignedData({
    version: 1,
    encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: CT.data }),
    certificates: [signer.cert, ...signer.chain],
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({ issuer: signer.cert.issuer, serialNumber: signer.cert.serialNumber }),
        signedAttrs: new pkijs.SignedAndUnsignedAttributes({
          type: 0,
          attributes: [
            new pkijs.Attribute({ type: ATTR.contentType, values: [new asn1js.ObjectIdentifier({ value: CT.data })] }),
            new pkijs.Attribute({ type: ATTR.signingTime, values: [new asn1js.UTCTime({ valueDate: now })] }),
            new pkijs.Attribute({ type: ATTR.messageDigest, values: [new asn1js.OctetString({ valueHex: digest })] }),
          ],
        }),
      }),
    ],
  })
  await signed.sign(signer.key.signing, 0, 'SHA-256', buf(content))
  return contentInfo(CT.signedData, signed.toSchema(true))
}

function contentInfo(type: string, content: asn1js.BaseBlock): Uint8Array {
  return new Uint8Array(new pkijs.ContentInfo({ contentType: type, content }).toSchema().toBER(false))
}

/** The overall verdict on one signature, worst first. */
export type SignatureStatus = 'invalid' | 'expired' | 'untrusted' | 'mismatch' | 'valid'

export interface SignatureResult {
  readonly status: SignatureStatus
  /** Why the status is not `valid`, for people. */
  readonly reason: string | null
  readonly signer: CertInfo | null
  /** The signer's claim (signingTime), not proof of when it was signed. */
  readonly signedAt: number | null
  /** The signer's certificate then the others the message carried, DER: what is collected for encrypting to them. */
  readonly certificates: readonly Uint8Array[]
}

export interface VerifyOptions {
  /** Trust anchors: the roots and the certificates the user trusts. */
  readonly anchors: readonly pkijs.Certificate[]
  /**
   * When the certificates must have been valid. The reader passes the time the server received the message: a
   * signature on a delivered message was made by then, and an expired certificate does not undo that.
   */
  readonly at: Date
  /** The message's From addresses; the signer's certificate must name one (RFC 8550 §3). */
  readonly from: readonly string[]
  /** Certificates the user trusts for mail from one address each, DER: never issuers of others. */
  readonly pinned?: readonly PinnedCert[]
}

export interface PinnedCert {
  readonly cert: Uint8Array
  /** Lower case. */
  readonly address: string
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i])

export interface Verified extends SignatureResult {
  /** For an opaque signature, the content it carried. */
  readonly content: Uint8Array | null
}

/** Verifies a SignedData over `detached` (multipart/signed) or over the content it carries (opaque). */
export async function verify(der: Uint8Array, detached: Uint8Array | null, opts: VerifyOptions): Promise<Verified> {
  let signed: pkijs.SignedData
  try {
    const ci = pkijs.ContentInfo.fromBER(buf(der))
    if (ci.contentType !== CT.signedData) throw new Error('not SignedData')
    signed = new pkijs.SignedData({ schema: ci.content })
  } catch {
    return failed('The signature cannot be read', null, null)
  }
  const eContent = signed.encapContentInfo.eContent
  const content = detached ?? (eContent === undefined ? null : new Uint8Array(eContent.getValue()))
  const certs = (signed.certificates ?? []).filter((c): c is pkijs.Certificate => c instanceof pkijs.Certificate)
  const signedAt = signingTime(signed.signerInfos[0])
  let verified = false
  let signerCert: pkijs.Certificate | null = null
  let reason = 'The message was changed after it was signed'
  try {
    const r = await signed.verify({ signer: 0, data: content === null ? undefined : buf(content), extendedMode: true })
    verified = r.signatureVerified === true
    signerCert = r.signerCertificate ?? null
  } catch (err) {
    const e = err as pkijs.SignedDataVerifyError
    signerCert = e.signerCertificate ?? null
    if (e.code === 2 || e.code === 3) reason = 'The signer’s certificate is not in the message'
    else if (e.code === 7) reason = 'The signature uses an unsupported algorithm'
  }
  if (signerCert === null) return failed(reason, content, signedAt)
  const signer = await certInfo(signerCert)
  const certificates = [signerCert, ...certs.filter((c) => c !== signerCert)].map(certificateDer)
  const result = (status: SignatureStatus, why: string | null): Verified => ({
    status,
    reason: why,
    signer,
    signedAt,
    certificates,
    content,
  })
  if (!verified) return result('invalid', reason)
  if (!validAt(signerCert, opts.at))
    return result('expired', `The signer’s certificate was not valid on ${opts.at.toISOString().slice(0, 10)}`)
  if (!forEmail(signerCert))
    return result('untrusted', 'The signer’s certificate is not for email (its extended key usage leaves it out)')
  const from = opts.from.map((a) => a.toLowerCase())
  const signerDer = certificates[0] as Uint8Array
  const pinned = opts.pinned?.some((p) => from.includes(p.address) && sameBytes(p.cert, signerDer)) === true
  const chain = pinned ? null : await verifyChain(signerCert, certs, opts.anchors, opts.at)
  if (chain?.trusted === false) return result('untrusted', `The signer’s certificate is not trusted: ${chain.reason}`)
  if (!signer.emails.some((e) => from.includes(e)))
    return result('mismatch', `The certificate is for ${signer.emails.join(', ') || 'no address'}, not the sender`)
  return result('valid', null)
}

function failed(reason: string, content: Uint8Array | null, signedAt: number | null): Verified {
  return { status: 'invalid', reason, signer: null, signedAt, certificates: [], content }
}

function signingTime(si: pkijs.SignerInfo | undefined): number | null {
  const attr = si?.signedAttrs?.attributes.find((a) => a.type === ATTR.signingTime)
  const t = attr?.values[0] as asn1js.UTCTime | asn1js.GeneralizedTime | undefined
  return t?.toDate?.().getTime() ?? null
}

/**
 * EnvelopedData (RFC 5652 §6) for `recipients`: AES-256-CBC content encryption and RSAES-PKCS1-v1_5 key transport,
 * the pair every S/MIME client reads (RFC 8551 §2.3 and §2.7 MUSTs). Only RSA certificates can be encrypted to.
 */
export async function encrypt(content: Uint8Array, recipients: readonly pkijs.Certificate[]): Promise<Uint8Array> {
  const cek = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(16))
  const key = await crypto.subtle.importKey('raw', cek, 'AES-CBC', false, ['encrypt'])
  const cipher = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, buf(content))
  const env = new pkijs.EnvelopedData({
    version: 0,
    recipientInfos: recipients.map(
      (cert) =>
        new pkijs.RecipientInfo({
          variant: 1,
          value: new pkijs.KeyTransRecipientInfo({
            version: 0,
            rid: new pkijs.IssuerAndSerialNumber({ issuer: cert.issuer, serialNumber: cert.serialNumber }),
            keyEncryptionAlgorithm: new pkijs.AlgorithmIdentifier({
              algorithmId: RSA_ENCRYPTION,
              algorithmParams: new asn1js.Null(),
            }),
            encryptedKey: new asn1js.OctetString({ valueHex: buf(rsaEncrypt(rsaPublicKey(cert), cek)) }),
          }),
        }),
    ),
    encryptedContentInfo: new pkijs.EncryptedContentInfo({
      contentType: CT.data,
      contentEncryptionAlgorithm: new pkijs.AlgorithmIdentifier({
        algorithmId: AES256_CBC,
        algorithmParams: new asn1js.OctetString({ valueHex: buf(iv) }),
      }),
      encryptedContent: new asn1js.OctetString({ valueHex: cipher }),
    }),
  })
  return contentInfo(CT.envelopedData, env.toSchema())
}

/** One of the user's (RSA) certificates with its key. */
export interface Recipient {
  readonly cert: pkijs.Certificate
  readonly key: PrivateKey
}

export class DecryptError extends Error {}

/** The CMS content type of a DER blob: which of the S/MIME layers it is. */
export function cmsType(der: Uint8Array): 'signed' | 'enveloped' | 'authEnveloped' | 'other' {
  try {
    const t = pkijs.ContentInfo.fromBER(buf(der)).contentType
    if (t === CT.signedData) return 'signed'
    if (t === CT.envelopedData) return 'enveloped'
    if (t === CT.authEnvelopedData) return 'authEnveloped'
  } catch {}
  return 'other'
}

/**
 * Opens EnvelopedData with whichever of `mine` it was encrypted to: RSA key transport (PKCS#1 v1.5 here, OAEP through
 * PKI.js), then AES-CBC. ECDH key agreement is not read: PKI.js fails on what OpenSSL writes, and S/MIME
 * certificates in use are RSA.
 */
export async function decrypt(der: Uint8Array, mine: readonly Recipient[]): Promise<Uint8Array> {
  let env: pkijs.EnvelopedData
  try {
    env = new pkijs.EnvelopedData({ schema: pkijs.ContentInfo.fromBER(buf(der)).content })
  } catch {
    throw new DecryptError('The encrypted message cannot be read')
  }
  for (const [i, ri] of env.recipientInfos.entries()) {
    const ktri = ri.value as pkijs.KeyTransRecipientInfo
    const me = ri.variant === 1 ? mine.find((m) => isFor(ktri.rid, m.cert)) : undefined
    if (me === undefined) continue
    if (ktri.keyEncryptionAlgorithm.algorithmId !== RSA_ENCRYPTION) {
      try {
        return new Uint8Array(
          await env.decrypt(i, { recipientCertificate: me.cert, recipientPrivateKey: buf(me.key.pkcs8) }),
        )
      } catch (err) {
        throw new DecryptError(`The message cannot be decrypted: ${(err as Error).message}`)
      }
    }
    let cek: Uint8Array
    try {
      cek = rsaDecrypt(rsaPrivateKey(me.key.info), ktri.encryptedKey.valueBlock.valueHexView)
    } catch {
      throw new DecryptError('The message cannot be decrypted with your key')
    }
    return decryptContent(env, cek)
  }
  const ecdh = env.recipientInfos.some((ri) => ri.variant === 2)
  throw new DecryptError(
    `The message is not encrypted to any of your certificates${ecdh ? ' (elliptic-curve recipients are not supported)' : ''}`,
  )
}

/** Whether a recipient identifier names `cert`: by issuer and serial number, or by subjectKeyIdentifier (RFC 5652 §6.2). */
function isFor(rid: pkijs.RecipientIdentifierType, cert: pkijs.Certificate): boolean {
  if (rid instanceof pkijs.IssuerAndSerialNumber)
    return rid.issuer.isEqual(cert.issuer) && rid.serialNumber.isEqual(cert.serialNumber)
  const ski = subjectKeyId(cert)
  return ski !== undefined && equal(rid.valueBlock.valueHexView, ski)
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])

async function decryptContent(env: pkijs.EnvelopedData, cek: Uint8Array): Promise<Uint8Array> {
  const info = env.encryptedContentInfo
  const bits = AES_CBC[info.contentEncryptionAlgorithm.algorithmId]
  if (bits === undefined || cek.length * 8 !== bits)
    throw new DecryptError('The message uses a cipher this webmail cannot decrypt (only AES-CBC)')
  const iv = (info.contentEncryptionAlgorithm.algorithmParams as asn1js.OctetString).valueBlock.valueHexView
  try {
    const key = await crypto.subtle.importKey('raw', buf(cek), 'AES-CBC', false, ['decrypt'])
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-CBC', iv: buf(iv) }, key, info.getEncryptedContent()),
    )
  } catch {
    throw new DecryptError('The message cannot be decrypted with your key')
  }
}
