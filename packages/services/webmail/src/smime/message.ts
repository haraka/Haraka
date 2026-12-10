import type * as pkijs from 'pkijs'
import {
  cmsType,
  DecryptError,
  decrypt,
  encrypt,
  type Recipient,
  type Signer,
  sign,
  type Verified,
  type VerifyOptions,
  verify,
} from './cms.ts'
import { base64Lines, binary, bytesOf, concat, contentType, decodeBody, header, parts, split } from './mime.ts'

const CRLF = '\r\n'

export interface SealOptions {
  readonly sign?: Signer
  /** Every recipient's certificate and the sender's own, so the copy in Sent can be read. */
  readonly encryptTo?: readonly pkijs.Certificate[]
}

function boundary(): string {
  const r = crypto.getRandomValues(new Uint8Array(18))
  return `=_smime_${Array.from(r, (b) => b.toString(36).padStart(2, '0')).join('')}`
}

/**
 * Turns a message as the server built it into an S/MIME one (RFC 8551 §3): its Content-* fields and body become the
 * inner entity, which is signed as multipart/signed and then, when there are recipients, enveloped. The other header
 * fields stay outside, so Subject and the addresses are not protected (RFC 8551 §3.1 leaves header protection out).
 */
export async function seal(raw: Uint8Array, opts: SealOptions): Promise<Uint8Array> {
  const { fields, body } = split(raw)
  const outer = fields.filter((f) => !f.name.startsWith('content-') && f.name !== 'mime-version')
  const inner = fields.filter((f) => f.name.startsWith('content-'))
  // Signatures cover canonical CRLF text (RFC 8551 §3.1.1); the server writes CRLF, this makes sure of it.
  let entity = bytesOf(`${inner.map((f) => f.raw).join('')}${CRLF}${binary(body)}`.replace(/\r?\n/g, CRLF))
  if (opts.sign !== undefined) {
    const sig = await sign(entity, opts.sign)
    const b = boundary()
    entity = concat(
      bytesOf(
        `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256;${CRLF} boundary="${b}"${CRLF}${CRLF}` +
          `This is a cryptographically signed message in MIME format.${CRLF}${CRLF}--${b}${CRLF}`,
      ),
      entity,
      bytesOf(
        `${CRLF}--${b}${CRLF}Content-Type: application/pkcs7-signature; name="smime.p7s"${CRLF}` +
          `Content-Transfer-Encoding: base64${CRLF}Content-Disposition: attachment; filename="smime.p7s"${CRLF}${CRLF}` +
          `${base64Lines(sig)}${CRLF}--${b}--${CRLF}`,
      ),
    )
  }
  if (opts.encryptTo !== undefined && opts.encryptTo.length > 0) {
    const der = await encrypt(entity, opts.encryptTo)
    entity = bytesOf(
      `Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"${CRLF}` +
        `Content-Transfer-Encoding: base64${CRLF}Content-Disposition: attachment; filename="smime.p7m"${CRLF}${CRLF}` +
        `${base64Lines(der)}${CRLF}`,
    )
  }
  return concat(bytesOf(`${outer.map((f) => f.raw).join('')}MIME-Version: 1.0${CRLF}`), entity)
}

export type Signature = Omit<Verified, 'content'>

export interface Opened {
  /** Outermost first. */
  readonly signatures: readonly Signature[]
  readonly encrypted: boolean
  /** Encrypted, and `mine` was null: the key must be unlocked first. */
  readonly locked: boolean
  /** Why a layer could not be opened. */
  readonly error: string | null
  /**
   * The innermost entity, when it is not what the server parsed (the message was encrypted or opaque-signed); null
   * when the server's view of the message is the content (multipart/signed) or nothing could be opened.
   */
  readonly content: Uint8Array | null
}

export interface OpenOptions extends VerifyOptions {
  /** The user's certificates with their keys; null while locked. */
  readonly mine: readonly Recipient[] | null
}

/** Signed inside encrypted inside signed is the deepest real clients nest; more is not followed. */
const MAX_LAYERS = 4

/** Peels the S/MIME layers off a message: verifies each signature and decrypts the envelope. */
export async function open(raw: Uint8Array, opts: OpenOptions): Promise<Opened> {
  const signatures: Signature[] = []
  let encrypted = false
  let entity = raw
  let replaced = false
  const done = (locked: boolean, error: string | null): Opened => ({
    signatures,
    encrypted,
    locked,
    error,
    content: replaced && error === null && !locked ? entity : null,
  })
  for (let layer = 0; layer < MAX_LAYERS; layer++) {
    const { fields, body } = split(entity)
    const ct = contentType(fields)
    const protocol = ct.params.get('protocol')?.toLowerCase() ?? ''
    if (ct.type === 'multipart/signed' && /^application\/(x-)?pkcs7-signature$/.test(protocol)) {
      const [content, sigPart] = parts(body, ct.params.get('boundary') ?? '')
      if (content === undefined || sigPart === undefined) return done(false, 'The signed message is malformed')
      const sig = split(sigPart)
      const v = await verify(decodeBody(sig.body, header(sig.fields, 'content-transfer-encoding')), content, opts)
      signatures.push(signature(v))
      entity = content
      continue
    }
    if (!isPkcs7Mime(ct.type, ct.params.get('name'))) break
    const der = decodeBody(body, header(fields, 'content-transfer-encoding'))
    const kind = cmsType(der)
    if (kind === 'signed') {
      const v = await verify(der, null, opts)
      signatures.push(signature(v))
      if (v.content === null) return done(false, 'The signed message carries no content')
      entity = v.content
      replaced = true
      continue
    }
    if (kind === 'enveloped' || kind === 'authEnveloped') encrypted = true
    if (kind === 'authEnveloped')
      return done(false, 'The message uses AES-GCM (AuthEnvelopedData), which is not supported')
    if (kind !== 'enveloped') return done(false, 'The S/MIME part cannot be read')
    if (opts.mine === null) return done(true, null)
    try {
      entity = await decrypt(der, opts.mine)
    } catch (err) {
      return done(false, err instanceof DecryptError ? err.message : String(err))
    }
    replaced = true
  }
  return done(false, null)
}

function signature(v: Verified): Signature {
  return { status: v.status, reason: v.reason, signer: v.signer, signedAt: v.signedAt, certificates: v.certificates }
}

function isPkcs7Mime(type: string, name: string | undefined): boolean {
  if (type === 'application/pkcs7-mime' || type === 'application/x-pkcs7-mime') return true
  return type === 'application/octet-stream' && /\.p7m$/i.test(name ?? '')
}
