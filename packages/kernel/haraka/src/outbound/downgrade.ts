import { isAscii } from 'node:buffer'
import { downgradeAddress, isUtf8 } from './address.ts'
import { encodePhrase, encodeText, MessageError } from '../bulk-inject/mime.ts'

/** Where the header block of a message ends: the index of the blank line's start; -1 without one. */
export function headerEnd(message: Uint8Array): number {
  const text = Buffer.from(message.buffer, message.byteOffset, message.byteLength)
  if (text[0] === 0x0a || (text[0] === 0x0d && text[1] === 0x0a)) return 0
  const crlf = text.indexOf('\r\n\r\n')
  const lf = text.indexOf('\n\n')
  if (crlf < 0 && lf < 0) return -1
  return crlf >= 0 && (lf < 0 || crlf + 2 <= lf + 1) ? crlf + 2 : lf + 1
}

/** A stream read once, whose first bytes can be looked at before the rest is sent (a retry sees the same bytes). */
export class BodySource {
  readonly #body: ReadableStream<Uint8Array>
  readonly #max: number
  #reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  #read: Buffer = Buffer.alloc(0)
  #ended = false

  constructor(body: ReadableStream<Uint8Array>, max = 256 * 1024) {
    this.#body = body
    this.#max = max
  }

  /** The header block (through the line break of its last field); null when none ends within the first `max` bytes. */
  async head(): Promise<Buffer | null> {
    this.#reader ??= this.#body.getReader()
    for (;;) {
      const end = headerEnd(this.#read)
      if (end >= 0) return this.#read.subarray(0, end)
      if (this.#ended || this.#read.length >= this.#max) return null
      const { value, done } = await this.#reader.read()
      if (done) this.#ended = true
      else this.#read = Buffer.concat([this.#read, value])
    }
  }

  /** The message to send, with the header block replaced by `head` when given. */
  stream(head?: Buffer): ReadableStream<Uint8Array> {
    const reader = this.#reader
    if (reader === null) return this.#body
    const first = head ? Buffer.concat([head, this.#read.subarray(headerEnd(this.#read))]) : this.#read
    let sent = false
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(first)
          return
        }
        const { value, done } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel: (reason) => reader.cancel(reason),
    })
  }
}

/** A header block that has UTF-8 text (RFC 6532), as opposed to ASCII or legacy 8-bit text. */
export function hasUtf8Headers(head: Buffer): boolean {
  return !isAscii(head) && decode(head) !== null
}

function decode(head: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(head)
  } catch {
    return null
  }
}

class Undowngradable extends Error {}

const ADDRESS_FIELDS = new Set([
  'from',
  'sender',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'resent-from',
  'resent-sender',
  'resent-to',
  'resent-cc',
  'resent-bcc',
  'disposition-notification-to',
  'mail-followup-to',
  'mail-reply-to',
  'errors-to',
  'delivered-to',
  'x-original-to',
])

/** Fields with structure that RFC 2047 cannot carry: only the domain of an `<id@domain>` can change. */
const STRUCTURED_FIELDS =
  /^(message-id|in-reply-to|references|resent-message-id|content-id|return-path|received|authentication-results|list-[a-z-]+|content-type|content-disposition|content-location|mime-version|content-transfer-encoding|dkim-signature|arc-[a-z-]+)$/

/** The index of the first `char` outside quoted strings, comments and angle brackets; -1 without one. */
function topLevel(text: string, char: string): number {
  let quoted = false
  let comment = 0
  let angle = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c === '\\' && (quoted || comment > 0)) i++
    else if (quoted) quoted = c !== '"'
    else if (comment > 0) comment += c === '(' ? 1 : c === ')' ? -1 : 0
    else if (c === '"') quoted = true
    else if (c === '(') comment++
    else if (angle) angle = c !== '>'
    else if (c === char) return i
    else if (c === '<') angle = true
  }
  return -1
}

function splitList(value: string): string[] {
  const items: string[] = []
  for (let rest = value; ; ) {
    const comma = topLevel(rest, ',')
    if (comma < 0) return [...items, rest]
    items.push(rest.slice(0, comma))
    rest = rest.slice(comma + 1)
  }
}

/** The index after the quoted string or the comment (nesting allowed) that starts at `start`. */
function spanEnd(text: string, start: number): number {
  const quoted = text[start] === '"'
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (quoted) {
      if (i > start && c === '"') return i + 1
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i + 1
  }
  return text.length
}

/** `text` with each comment (parentheses included) replaced by `replace` of its content; quoted strings are skipped. */
function mapComments(text: string, replace: (inner: string) => string): string {
  let out = ''
  for (let i = 0; i < text.length; ) {
    const c = text[i] as string
    if (c !== '"' && c !== '(') {
      out += c
      i++
      continue
    }
    const end = spanEnd(text, i)
    out += c === '"' ? text.slice(i, end) : replace(text.slice(i + 1, end - (text[end - 1] === ')' ? 1 : 0)))
    i = end
  }
  return out
}

/** Each comment with non-ASCII text becomes an encoded word (RFC 2047 §5 (1)). */
const downgradeComments = (text: string): string => mapComments(text, (inner) => `(${encodeText('comment', inner)})`)

const dequote = (phrase: string): string =>
  /^"(?:[^"\\]|\\.)*"$/.test(phrase) ? phrase.slice(1, -1).replace(/\\(.)/g, '$1') : phrase

function addressPart(text: string, field: string): string {
  const ascii = downgradeAddress(text)
  if (ascii === null) throw new Undowngradable(`${field}: ${text} has a local part that is not ASCII`)
  return ascii
}

function downgradeMailbox(item: string, field: string): string {
  if (isAscii(Buffer.from(item))) return item
  const open = topLevel(item, '<')
  if (open < 0) {
    const comments: string[] = []
    const bare = mapComments(item, (inner) => {
      comments.push(`(${encodeText('comment', inner)})`)
      return ''
    })
    return [addressPart(bare.trim(), field), ...comments].join(' ')
  }
  const close = item.lastIndexOf('>')
  const phrase = downgradeComments(item.slice(0, open)).trim()
  const name = isAscii(Buffer.from(phrase)) ? phrase : encodePhrase(dequote(phrase))
  return `${name ? `${name} ` : ''}<${addressPart(item.slice(open + 1, close).trim(), field)}>${downgradeComments(item.slice(close + 1))}`
}

function downgradeAddressList(value: string, field: string): string {
  if (topLevel(value, ':') >= 0) throw new Undowngradable(`${field}: an address group holds text that is not ASCII`)
  return splitList(value)
    .map((item) => downgradeMailbox(item.trim(), field))
    .join(', ')
}

function downgradeAngles(value: string, field: string): string {
  const out = value.replace(/<([^<>]*)>/g, (_, inner: string) => `<${addressPart(inner, field)}>`)
  if (isUtf8(out)) throw new Undowngradable(`${field} holds text that is not ASCII`)
  return out
}

function downgradeField(name: string, value: string): string {
  const key = name.toLowerCase()
  if (ADDRESS_FIELDS.has(key)) return downgradeAddressList(value, name)
  if (STRUCTURED_FIELDS.test(key)) return downgradeAngles(value, name)
  return encodeText(name, value.replace(/\t/g, ' ').trim())
}

export type Downgraded = { readonly head: Buffer } | { readonly refused: string }

/**
 * RFC 6531 §3.7.2 for a peer without SMTPUTF8: a header block with UTF-8 text sent as ASCII. Display names, comments
 * and unstructured fields become RFC 2047 encoded words and a domain its A-label. A UTF-8 local part, or text in a
 * field that has no encoded form, is refused with the field's name.
 */
export function downgradeHead(head: Buffer): Downgraded {
  const text = decode(head)
  if (isAscii(head) || text === null) return { head }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const fields: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    if (/^[ \t]/.test(line) && fields.length > 0) fields[fields.length - 1] += `${eol}${line}`
    else fields.push(line)
  }
  try {
    const out = fields.map((field) => {
      if (isAscii(Buffer.from(field))) return field
      const colon = field.indexOf(':')
      const name = field.slice(0, colon)
      if (colon < 1 || isUtf8(name)) throw new Undowngradable(`header field name ${name} is not ASCII`)
      const unfolded = field.slice(colon + 1).replace(/\r?\n(?=[ \t])/g, '')
      return `${name}: ${downgradeField(name, unfolded.trim()).replace(/\r?\n/g, eol)}`
    })
    return { head: Buffer.from(`${out.join(eol)}${eol}`) }
  } catch (err) {
    if (err instanceof Undowngradable || err instanceof MessageError) return { refused: err.message }
    throw err
  }
}
