import { randomBytes } from 'node:crypto'
import { assertLineSafe } from 'haraka/core'
import { base64Lines, encodePhrase, encodeWords, fold, qpEncode } from './jmap/mail/compose.ts'

const CRLF = '\r\n'

/** 42 bytes encode to 56 characters, so a 68-character word fits `Subject: ` and a fold within 78 columns. */
const WORD_BYTES = 42

export interface MailAddress {
  readonly name?: string | null
  readonly email: string
}

/** A bare address, or one with a display name. */
export type Address = string | MailAddress

export interface MailPart {
  /** Header lines of the part, without line breaks. */
  readonly headers: readonly string[]
  /** What follows the blank line, already in the part's transfer encoding. */
  readonly body: string | Uint8Array
}

export interface Multipart {
  /** `alternative`, `mixed`, `report`. */
  readonly subtype: string
  /** More Content-Type parameters, such as `report-type=disposition-notification`. */
  readonly params?: readonly string[]
  readonly parts: readonly MailPart[]
  readonly boundary?: string
}

export interface MailInput {
  readonly from: Address
  /** RFC 5322 §3.6.2: a delegate sending for `from`. */
  readonly sender?: Address
  readonly to: Address | readonly Address[]
  readonly subject: string
  /** The body as plain text; exactly one of `text` and `multipart`. */
  readonly text?: string
  readonly multipart?: Multipart
  /** BCP 47 tag of the text: written as Content-Language (RFC 3282). */
  readonly language?: string
  /** RFC 3834 `Auto-Submitted`. */
  readonly auto?: 'auto-generated' | 'auto-replied' | 'auto-notified'
  /** Further header fields, written in this order before Auto-Submitted; values already encoded and ASCII. */
  readonly headers?: readonly (readonly [name: string, value: string])[]
  /** Milliseconds since the epoch for `Date`; the current time when absent. */
  readonly now?: number
  /** `<id@host>`; drawn in the From domain when absent. */
  readonly messageId?: string
}

/** RFC 5322 §3.3 date-time in UTC with a numeric zone (the obsolete `GMT` is not written). */
export function mailDate(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError('the mail date is not a time')
  return new Date(ms).toUTCString().replace('GMT', '+0000')
}

/** Free text (a Subject, a display name) cannot hold a line break: each control character becomes a space. */
function plain(text: string): string {
  let out = ''
  let pending = false
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) pending = true
    else {
      out += pending ? ` ${ch}` : ch
      pending = false
    }
  }
  return pending ? `${out} ` : out
}

const isAscii = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7e) return false
  return true
}

/** An unstructured header: as written when plain ASCII, else folded RFC 2047 encoded words. */
function textHeader(name: string, value: string): string {
  const text = plain(value)
  return fold(`${name}: ${isAscii(text) && !text.includes('=?') ? text : encodeWords(text, WORD_BYTES)}`)
}

function mailbox(address: Address): string {
  const { name, email } = typeof address === 'string' ? { name: null, email: address } : address
  // an internationalized address (RFC 6532) is written as it is; the transport must offer SMTPUTF8
  assertLineSafe(email, 'address')
  const shown = name ? plain(name) : ''
  return shown ? `${encodePhrase(shown, WORD_BYTES)} <${email}>` : email
}

const LANGUAGE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/
const FIELD_NAME = /^[\x21-\x39\x3b-\x7e]+$/

function field(name: string, value: string): string {
  if (!FIELD_NAME.test(name)) throw new RangeError(`${JSON.stringify(name)} is not a header name`)
  return fold(`${name}: ${assertLineSafe(value, 'header value')}`)
}

/** RFC 5322 §2.1.1: a line of text holds 7-bit printable characters and at most 998 of them. */
function sevenBit(text: string): boolean {
  let line = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x0d && text.charCodeAt(i + 1) === 0x0a) {
      i++
      line = 0
    } else if (++line > 998 || c > 0x7e || (c < 0x20 && c !== 0x09)) return false
  }
  return true
}

const crlf = (text: string): string => text.replace(/\r\n?|\n/g, CRLF)

export interface TextPartOptions {
  readonly language?: string
  /** Force base64 where the text would otherwise be 7bit or quoted-printable. */
  readonly encoding?: 'base64'
}

/**
 * A text/plain part, UTF-8: 7bit when the text is printable ASCII in lines of at most 998 characters, else the shorter
 * of quoted-printable and base64. Never 8bit: outbound does not downgrade, and a remote server may not take 8BITMIME.
 */
export function textPart(text: string, options: TextPartOptions = {}): MailPart {
  const content = crlf(text)
  const [encoding, body] = encodeContent(content, options.encoding)
  return {
    headers: [
      'Content-Type: text/plain; charset=utf-8',
      `Content-Transfer-Encoding: ${encoding}`,
      ...(options.language ? [`Content-Language: ${language(options.language)}`] : []),
    ],
    body,
  }
}

function encodeContent(content: string, force?: 'base64'): [encoding: string, body: string] {
  const base64 = () => base64Lines(Buffer.from(content)).toString('latin1')
  if (force) return ['base64', base64()]
  if (sevenBit(content)) return ['7bit', content]
  const qp = qpEncode(content)
  const b64 = base64()
  return b64.length < qp.length ? ['base64', b64] : ['quoted-printable', qp]
}

/** A part of arbitrary bytes in base64 lines of 76 characters; `headers` hold its Content-Type and the like. */
export function binaryPart(headers: readonly string[], bytes: Uint8Array): MailPart {
  return { headers: [...headers, 'Content-Transfer-Encoding: base64'], body: base64Lines(bytes) }
}

function language(tag: string): string {
  assertLineSafe(tag, 'language')
  if (!LANGUAGE.test(tag)) throw new RangeError(`${JSON.stringify(tag)} is not a language tag`)
  return tag
}

function messageIdOf(id: string | undefined, from: Address): string {
  if (id === undefined) {
    const email = typeof from === 'string' ? from : from.email
    return `<${randomBytes(12).toString('hex')}@${email.slice(email.lastIndexOf('@') + 1) || 'localhost'}>`
  }
  assertLineSafe(id, 'Message-ID')
  if (!/^<[^\s<>]+>$/.test(id)) throw new RangeError('the Message-ID must be one <id>')
  return id
}

/**
 * A complete message, CRLF everywhere. The Subject and display names are folded RFC 2047 encoded words when they are
 * not ASCII; a control character in free text becomes a space, and one in an address, header or id throws, so no input
 * starts another header.
 */
export function buildMail(o: MailInput): Buffer {
  if ((o.text === undefined) === (o.multipart === undefined) || o.multipart?.parts.length === 0)
    throw new RangeError('a mail needs text or multipart parts, and only one of them')
  const to = Array.isArray(o.to) ? (o.to as readonly Address[]) : [o.to as Address]
  if (!to.length) throw new RangeError('a mail needs a recipient')
  const head = [
    fold(`From: ${mailbox(o.from)}`),
    ...(o.sender ? [fold(`Sender: ${mailbox(o.sender)}`)] : []),
    fold(`To: ${to.map(mailbox).join(', ')}`),
    textHeader('Subject', o.subject),
    `Date: ${mailDate(o.now ?? Date.now())}`,
    `Message-ID: ${messageIdOf(o.messageId, o.from)}`,
    ...(o.headers ?? []).map(([name, value]) => field(name, value)),
    ...(o.auto ? [`Auto-Submitted: ${o.auto}`] : []),
    'MIME-Version: 1.0',
    ...(o.language ? [`Content-Language: ${language(o.language)}`] : []),
  ]
  if (o.text !== undefined) {
    const { headers, body } = textPart(o.text)
    const text = String(body)
    return Buffer.from([...head, ...headers, '', text.endsWith(CRLF) ? text : `${text}${CRLF}`].join(CRLF))
  }
  const multipart = o.multipart as Multipart
  const boundary = multipart.boundary
    ? assertLineSafe(multipart.boundary, 'boundary')
    : `=_${randomBytes(12).toString('hex')}`
  const type = [`multipart/${multipart.subtype}`, ...(multipart.params ?? []), `boundary="${boundary}"`].join('; ')
  const chunks: Buffer[] = [Buffer.from(`${[...head, field('Content-Type', type)].join(CRLF)}${CRLF}${CRLF}`)]
  for (const part of multipart.parts) {
    const lines = part.headers.map((h) => assertLineSafe(h, 'part header'))
    chunks.push(
      Buffer.from(`--${boundary}${CRLF}${lines.join(CRLF)}${CRLF}${CRLF}`),
      Buffer.from(part.body),
      Buffer.from(CRLF),
    )
  }
  chunks.push(Buffer.from(`--${boundary}--${CRLF}`))
  return Buffer.concat(chunks)
}
