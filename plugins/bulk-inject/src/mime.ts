import { randomUUID } from 'node:crypto'

const CRLF = '\r\n'

// biome-ignore lint/suspicious/noControlCharactersInRegex: a header value carries no control characters
const CONTROL = /[\u0000-\u001f\u007f]/
const isPrintableAscii = (s: string) => /^[\x20-\x7e]*$/.test(s)

/** RFC 2047 B-encoded words of at most 75 characters, never splitting a UTF-8 sequence, on folded lines. */
function encodeWords(text: string): string {
  const words: string[] = []
  let chunk = ''
  for (const ch of text) {
    // 45 bytes of UTF-8 make 60 base64 characters, within RFC 2047's 75-character word
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk)
      chunk = ''
    }
    chunk += ch
  }
  if (chunk) words.push(chunk)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(`${CRLF} `)
}

/**
 * Unstructured text (Subject, a custom header): kept when printable ASCII that cannot be read as an encoded word, else
 * encoded words. Throws for a line break or another control character: a substitution must never start a header.
 */
export function encodeText(name: string, text: string): string {
  if (CONTROL.test(text)) throw new MessageError(`${name} has a line break or control character`)
  return isPrintableAscii(text) && !text.includes('=?') && text.length <= 900 ? text : encodeWords(text)
}

const ATEXT = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]+$/

/** A display name as an RFC 5322 phrase: atoms, a quoted string, or encoded words. */
export function encodePhrase(name: string): string {
  if (CONTROL.test(name)) throw new MessageError('a display name has a line break or control character')
  if (!isPrintableAscii(name) || name.includes('=?')) return encodeWords(name)
  if (ATEXT.test(name) && !/^ | $| {2}/.test(name)) return name
  return `"${name.replace(/(["\\])/g, '\\$1')}"`
}

export const formatAddress = (email: string, name?: string | null): string =>
  name ? `${encodePhrase(name)} <${email}>` : email

/** A message the request describes cannot be built (a bad header value, an oversized part). */
export class MessageError extends Error {}

/** RFC 2045 §6.7 quoted-printable of UTF-8 text with CRLF line breaks; lines stay within 76 characters. */
export function quotedPrintable(text: string): string {
  const out: string[] = []
  for (const line of text.split(CRLF)) {
    let encoded = ''
    const bytes = Buffer.from(line)
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i] as number
      const last = i === bytes.length - 1
      const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last)
      encoded += plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`
    }
    let rest = encoded
    while (rest.length > 76) {
      let cut = 75
      // never split an =XX escape
      const eq = rest.lastIndexOf('=', cut)
      if (eq > cut - 3) cut = eq
      out.push(`${rest.slice(0, cut)}=`)
      rest = rest.slice(cut)
    }
    out.push(rest)
  }
  return out.join(CRLF)
}

/** Text with bare LF or CR turned into CRLF (RFC 5322 §2.3). */
export const crlf = (text: string): string => text.replace(/\r\n|\r|\n/g, CRLF)

const base64Lines = (data: Uint8Array): string =>
  (
    Buffer.from(data)
      .toString('base64')
      .match(/.{1,76}/g) ?? []
  ).join(CRLF)

/** A text part: 7bit when its lines are short ASCII, else quoted-printable. */
function textPart(type: 'plain' | 'html', text: string): string {
  const body = crlf(text)
  const sevenBit =
    isPrintableAscii(body.replaceAll(CRLF, '').replaceAll('\t', '')) && body.split(CRLF).every((l) => l.length <= 998)
  return sevenBit
    ? `Content-Type: text/${type}; charset=utf-8${CRLF}Content-Transfer-Encoding: 7bit${CRLF}${CRLF}${body}`
    : `Content-Type: text/${type}; charset=utf-8${CRLF}Content-Transfer-Encoding: quoted-printable${CRLF}${CRLF}${quotedPrintable(body)}`
}

export interface Attachment {
  readonly filename: string
  readonly contentType: string
  readonly data: Uint8Array
  /** Set: an inline part the HTML references as `cid:<contentId>`. */
  readonly contentId: string | null
}

/** RFC 2231 `filename*` when the name is not a plain token. */
function filenameParam(name: string): string {
  if (/^[\x20-\x7e]*$/.test(name) && !/["\\]/.test(name)) return `filename="${name}"`
  return `filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
}

/** An attachment part, encoded once and shared by every recipient's copy. */
export function attachmentPart(a: Attachment): string {
  const disposition = a.contentId === null ? 'attachment' : 'inline'
  return [
    `Content-Type: ${a.contentType}`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: ${disposition}; ${filenameParam(a.filename)}`,
    ...(a.contentId === null ? [] : [`Content-ID: <${a.contentId}>`]),
    '',
    base64Lines(a.data),
  ].join(CRLF)
}

const boundary = () => `=_haraka_${randomUUID().replaceAll('-', '')}`

function multipart(subtype: string, parts: readonly string[]): string {
  const b = boundary()
  return `Content-Type: multipart/${subtype}; boundary="${b}"${CRLF}${CRLF}${parts.map((p) => `--${b}${CRLF}${p}${CRLF}`).join('')}--${b}--${CRLF}`
}

export interface BuiltContent {
  readonly text: string | null
  readonly html: string | null
  /** Encoded attachment parts (`attachmentPart`). */
  readonly attachments: readonly string[]
}

/** The MIME entity (its Content-* header fields, a blank line, its body) of the text, HTML and attachments. */
export function mimeBody(c: BuiltContent): string {
  const alternatives = [
    ...(c.text === null ? [] : [textPart('plain', c.text)]),
    ...(c.html === null ? [] : [textPart('html', c.html)]),
  ]
  const body = alternatives.length === 1 ? (alternatives[0] as string) : multipart('alternative', alternatives)
  return c.attachments.length === 0 ? body : multipart('mixed', [body, ...c.attachments])
}

/** RFC 5322 §3.3 date-time in UTC. */
export const rfc5322Date = (ms: number): string => new Date(ms).toUTCString().replace('GMT', '+0000')

export const messageId = (domain: string): string => `<${randomUUID()}@${domain}>`

/** The header block of a message: each field unfolded, by lower-cased name, in order. */
export function headerFields(message: string): { readonly name: string; readonly value: string }[] {
  const end = message.indexOf(`${CRLF}${CRLF}`)
  const block = end < 0 ? message : message.slice(0, end)
  const fields: { name: string; value: string }[] = []
  for (const line of block.split(CRLF)) {
    if (/^[ \t]/.test(line) && fields.length > 0) {
      const last = fields.at(-1) as { name: string; value: string }
      last.value += line
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) throw new MessageError('the raw message has a malformed header line')
    fields.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() })
  }
  return fields
}
