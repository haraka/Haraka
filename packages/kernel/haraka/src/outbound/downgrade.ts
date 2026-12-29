import { isAscii } from 'node:buffer'
import { downgradeAddress, isUtf8 } from './address.ts'
import { encodeText, MessageError } from '../bulk-inject/mime.ts'
import { decodeUtf8, encodeMailbox, headerEnd, splitFields, splitList, topLevel } from './header-text.ts'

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
  return !isAscii(head) && decodeUtf8(head) !== null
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

function addressPart(text: string, field: string): string {
  const ascii = downgradeAddress(text)
  if (ascii === null) throw new Undowngradable(`${field}: ${text} has a local part that is not ASCII`)
  return ascii
}

function downgradeAddressList(value: string, field: string): string {
  if (topLevel(value, ':') >= 0) throw new Undowngradable(`${field}: an address group holds text that is not ASCII`)
  return splitList(value)
    .map((item) => encodeMailbox(item.trim(), (text) => addressPart(text, field)))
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
  const text = decodeUtf8(head)
  if (isAscii(head) || text === null) return { head }
  const { fields, eol } = splitFields(text)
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
