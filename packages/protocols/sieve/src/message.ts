import { hasControl } from '@haraka/smtp/protocol'
import { decodeWords, type MessageIndex, type MimePart, messageIndexer, parseAddresses } from '@haraka/message-index'

/** One header field as it appears in the message; `raw` is the whole field (name, colon, value, folds), no CRLF. */
export interface HeaderField {
  readonly name: string
  readonly raw: string
}

export interface ParsedAddress {
  /** `local@domain`, or the local part alone when there is no domain. */
  readonly address: string
  readonly localpart: string
  readonly domain: string | null
}

const latin1 = new TextDecoder('latin1')
const utf8 = new TextDecoder('utf-8')

/** UTF-8 when valid, else ISO-8859-1, so 8-bit headers in legacy charsets stay readable byte for byte. */
export function decodeBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return latin1.decode(bytes)
  }
}

/** Header bytes read: past this, the complete lines in it are the header block. */
export const MAX_HEADER_BYTES = 1 << 20

/** Where the line holding the first blank line (`\r*\n`) begins and where the body after it starts, or null. */
function blankLine(bytes: Uint8Array): { readonly header: number; readonly body: number } | null {
  const limit = Math.min(bytes.length, MAX_HEADER_BYTES)
  let lineBegin = 0
  for (let i = 0; i < limit; i++) {
    if (bytes[i] !== 0x0a) continue
    let blank = true
    for (let j = lineBegin; j < i; j++) {
      if (bytes[j] !== 0x0d) {
        blank = false
        break
      }
    }
    if (blank) return { header: lineBegin, body: i + 1 }
    lineBegin = i + 1
  }
  return null
}

/**
 * Offset of the first body byte: after the blank line (`\r*\n`, including sSMTP/PHP 8 `\r\r\n`), or the whole
 * message. No blank line in the first `MAX_HEADER_BYTES` of a longer message: the complete lines there are the header
 * and the rest is body (v3 `end_data`). `bytes` holds at least the first `MAX_HEADER_BYTES` of a message of `size`.
 */
export function headerEnd(bytes: Uint8Array, size = bytes.length): { readonly header: number; readonly body: number } {
  const blank = blankLine(bytes)
  if (blank) return blank
  if (size <= MAX_HEADER_BYTES) return { header: size, body: size }
  const end = bytes.subarray(0, MAX_HEADER_BYTES).lastIndexOf(0x0a) + 1
  return { header: end, body: end }
}

export function parseHeaderFields(text: string): HeaderField[] {
  const out: { name: string; raw: string }[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    const last = out.at(-1)
    if ((line[0] === ' ' || line[0] === '\t') && last) {
      last.raw += `\r\n${line}`
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    out.push({ name: line.slice(0, colon).trim(), raw: line })
  }
  return out
}

/** RFC 5228 §5.7: unfolded, RFC 2047-decoded, leading and trailing whitespace removed. */
export function fieldValue(field: HeaderField): string {
  const value = field.raw.slice(field.raw.indexOf(':') + 1).replace(/[\r\n]/g, '')
  return decodeWords(value).trim()
}

/** RFC 5228 §5.1: the address test only reads headers that carry address lists. */
export const ADDRESS_HEADERS = new Set([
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
  'return-path',
  'delivered-to',
  'envelope-to',
  'x-original-to',
  'disposition-notification-to',
  'original-recipient',
  'errors-to',
  'mail-followup-to',
  'mail-reply-to',
])

/** Mailboxes of an address list; group names are skipped, the members kept (RFC 5228 §5.1). */
export function addressesOf(value: string): ParsedAddress[] {
  const out: ParsedAddress[] = []
  for (const a of parseAddresses(value)) {
    if (a.mailbox === null || a.host === null) continue
    if (a.mailbox === 'MISSING_MAILBOX' || a.mailbox === 'SYNTAX_ERROR') continue
    // a quoted local part may hold a line break; such an address would break any header or command it reaches
    if (hasControl(a.mailbox)) continue
    const domain = a.host === 'MISSING_DOMAIN' || a.host === '' ? null : a.host
    out.push({ address: domain === null ? a.mailbox : `${a.mailbox}@${domain}`, localpart: a.mailbox, domain })
  }
  return out
}

/** An envelope address: `local@domain`, empty for the null reverse-path. */
export function splitAddress(address: string): ParsedAddress {
  const at = address.lastIndexOf('@')
  if (at < 0) return { address, localpart: address, domain: null }
  return { address, localpart: address.slice(0, at), domain: address.slice(at + 1) }
}

type Opener = () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>

/** Bytes handed on at a time: what a read through a cursor or a window holds. */
const PIECE = 64 * 1024
const EMPTY = new Uint8Array(0)

/** Reads byte ranges of a message in ascending order, in one pass over it. */
export class MessageCursor {
  readonly #bytes: Uint8Array | null
  readonly #open: Opener | null
  #chunks: AsyncIterator<Uint8Array> | null = null
  #at = 0
  #pending: Uint8Array = EMPTY

  constructor(bytes: Uint8Array | null, open: Opener | null) {
    this.#bytes = bytes
    this.#open = open
  }

  /** Bytes [start, end) in pieces of at most 64 KiB; `start` is not before the end of the previous read. */
  async *read(start: number, end: number): AsyncGenerator<Uint8Array> {
    if (this.#bytes) {
      const stop = Math.min(end, this.#bytes.length)
      for (let at = start; at < stop; at += PIECE) yield this.#bytes.subarray(at, Math.min(stop, at + PIECE))
      return
    }
    this.#chunks ??= (await (this.#open as Opener)()).values()
    while (start < end) {
      if (this.#pending.length === 0) {
        const next = await this.#chunks.next()
        if (next.done) return
        this.#pending = next.value
      }
      const pendingEnd = this.#at + this.#pending.length
      if (pendingEnd <= start) {
        this.#at = pendingEnd
        this.#pending = EMPTY
        continue
      }
      const to = Math.min(end, pendingEnd, start + PIECE) - this.#at
      const piece = this.#pending.subarray(start - this.#at, to)
      this.#pending = this.#pending.subarray(to)
      this.#at += to
      start = this.#at
      yield piece
    }
  }

  async close(): Promise<void> {
    await this.#chunks?.return?.()
  }
}

/** Offset of the first (or last) `needle` in `chunks`, or -1. */
export async function indexIn(chunks: AsyncIterable<Uint8Array>, needle: Uint8Array, last = false): Promise<number> {
  let found = -1
  let carry: Buffer = Buffer.alloc(0)
  let carryAt = 0
  for await (const chunk of chunks) {
    const buf = Buffer.concat([carry, chunk])
    const i = last ? buf.lastIndexOf(needle) : buf.indexOf(needle)
    if (i >= 0) {
      found = carryAt + i
      if (!last) return found
    }
    const keep = Math.min(buf.length, needle.length - 1)
    carry = buf.subarray(buf.length - keep)
    carryAt += buf.length - keep
  }
  return found
}

/** A message as Sieve sees it, in memory or read again through a re-openable stream. Immutable. */
export class SieveMessage {
  readonly size: number
  readonly bodyStart: number
  readonly headers: readonly HeaderField[]
  readonly #bytes: Uint8Array | null
  readonly #open: Opener | null
  #root: MimePart | undefined

  /** The whole message; or with `open`, its first bytes (at least the header block) and the rest read through it. */
  constructor(bytes: Uint8Array, index?: MessageIndex, open?: Opener) {
    this.#bytes = open ? null : bytes
    this.#open = open ?? null
    this.size = index?.size ?? bytes.length
    const end = headerEnd(bytes, this.size)
    this.bodyStart = end.body
    this.headers = parseHeaderFields(decodeBytes(bytes.subarray(0, end.header)))
    this.#root = index?.root
  }

  /** A message read through `open` whenever a test needs its bytes; only the header block stays in memory. */
  static async stream(open: Opener, index: MessageIndex): Promise<SieveMessage> {
    const chunks: Uint8Array[] = []
    let total = 0
    let onlyCr = true
    scan: for await (const chunk of await open()) {
      const piece = chunk.subarray(0, MAX_HEADER_BYTES - total)
      chunks.push(piece)
      total += piece.length
      for (const b of piece) {
        if (b === 0x0a) {
          if (onlyCr) break scan
          onlyCr = true
        } else if (b !== 0x0d) onlyCr = false
      }
      if (total >= MAX_HEADER_BYTES) break
    }
    return new SieveMessage(Buffer.concat(chunks), index, open)
  }

  get root(): MimePart {
    if (!this.#root) {
      const b = messageIndexer.builder()
      b.push(this.#bytes as Uint8Array)
      this.#root = b.end({ blob: '' as never, internalDate: 0 }).root
    }
    return this.#root
  }

  cursor(): MessageCursor {
    return new MessageCursor(this.#bytes, this.#open)
  }

  /** Bytes [start, end) in pieces. */
  async *range(start: number, end: number): AsyncGenerator<Uint8Array> {
    const cursor = this.cursor()
    try {
      yield* cursor.read(start, end)
    } finally {
      await cursor.close()
    }
  }

  /** Bytes [start, end) whole: the caller bounds the range. */
  async slice(start: number, end: number): Promise<Uint8Array> {
    if (this.#bytes) return this.#bytes.subarray(start, end)
    const chunks: Uint8Array[] = []
    for await (const chunk of this.range(start, end)) chunks.push(chunk)
    return Buffer.concat(chunks)
  }

  /** The text of bytes [start, end) in `charset` (none: UTF-8 when valid, else ISO-8859-1); past `limit`, in windows. */
  async text(start: number, end: number, limit: number, charset?: string): Promise<string | LargeText> {
    if (end - start > limit) return new LargeText(this, start, end, '', charset)
    return charsetDecode(await this.slice(start, end), charset)
  }

  /** A part's body with its transfer encoding removed and text converted from its charset; past `limit`, in windows. */
  async decodedText(part: MimePart, limit: number): Promise<string | LargeText> {
    const { start, end } = part.body
    const charset = part.contentType.params.charset
    if (end - start > limit) return new LargeText(this, start, end, part.transferEncoding, charset)
    return charsetDecode(transferDecode(await this.slice(start, end), part.transferEncoding), charset)
  }

  /** One MIME part's own header block; past `MAX_HEADER_BYTES`, its complete lines there. */
  async partHeaders(part: MimePart): Promise<HeaderField[]> {
    const end = Math.min(part.header.end, part.header.start + MAX_HEADER_BYTES)
    let bytes = await this.slice(part.header.start, end)
    if (end < part.header.end) bytes = bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1)
    return parseHeaderFields(decodeBytes(bytes))
  }

  /** Offset of the first (or last) `needle` in bytes [start, end), or -1. */
  async indexOf(needle: Uint8Array, start: number, end: number, last = false): Promise<number> {
    const i = await indexIn(this.range(start, end), needle, last)
    return i < 0 ? i : start + i
  }
}

/**
 * A body value too large to read whole: its text decoded window by window as it is read. `:contains` searches it
 * whole; other match types see its start (`prefix`).
 */
export class LargeText {
  readonly #msg: SieveMessage
  readonly #start: number
  readonly #end: number
  readonly #encoding: string
  readonly #charset: string | undefined

  constructor(msg: SieveMessage, start: number, end: number, encoding: string, charset: string | undefined) {
    this.#msg = msg
    this.#start = start
    this.#end = end
    this.#encoding = encoding
    this.#charset = charset
  }

  async *#bytes(): AsyncGenerator<Uint8Array> {
    const decode = transferDecoder(this.#encoding)
    for await (const raw of this.#msg.range(this.#start, this.#end)) {
      const out = decode(raw, false)
      if (out.length) yield out
    }
    const tail = decode(EMPTY, true)
    if (tail.length) yield tail
  }

  /** Whether the transfer-decoded bytes are valid UTF-8. */
  async isUtf8(): Promise<boolean> {
    const check = new TextDecoder('utf-8', { fatal: true })
    const valid = (bytes?: Uint8Array) => {
      try {
        check.decode(bytes, { stream: bytes !== undefined })
        return true
      } catch {
        return false
      }
    }
    for await (const b of this.#bytes()) if (!valid(b)) return false
    return valid()
  }

  /** The decoder `charsetDecode` would use for the whole value. */
  async #decoder(): Promise<InstanceType<typeof TextDecoder>> {
    if (this.#charset) {
      try {
        return new TextDecoder(this.#charset)
      } catch {
        return new TextDecoder('utf-8')
      }
    }
    return new TextDecoder((await this.isUtf8()) ? 'utf-8' : 'latin1')
  }

  async *pieces(): AsyncGenerator<string> {
    const decoder = await this.#decoder()
    for await (const b of this.#bytes()) {
      const text = decoder.decode(b, { stream: true })
      if (text) yield text
    }
    const tail = decoder.decode()
    if (tail) yield tail
  }

  /** The first `n` characters. */
  async prefix(n: number): Promise<string> {
    let out = ''
    for await (const text of this.pieces()) {
      out += text
      if (out.length >= n) break
    }
    return out.slice(0, n)
  }
}

/** Transfer decoding chunk by chunk: `last` flushes what an encoded sequence across chunks left over. */
function transferDecoder(encoding: string): (raw: Uint8Array, last: boolean) => Uint8Array {
  if (encoding === 'base64') {
    let carry = ''
    return (raw, last) => {
      const text = carry + latin1.decode(raw).replace(/[^A-Za-z0-9+/]/g, '')
      const cut = last ? text.length : text.length - (text.length % 4)
      carry = text.slice(cut)
      return new Uint8Array(Buffer.from(text.slice(0, cut), 'base64'))
    }
  }
  if (encoding === 'quoted-printable') {
    let held: Uint8Array[] = []
    return (raw, last) => {
      // a run of blanks after a held "=" stays held: only what ends it decides between soft break and literal, and
      // joining it again for each chunk would cost quadratic time
      if (!last && held.length && blanks(raw)) {
        held.push(raw)
        return EMPTY
      }
      const bytes = held.length ? Buffer.concat([...held, raw]) : raw
      const cut = last ? bytes.length : qpSafeEnd(bytes)
      held = cut < bytes.length ? [bytes.subarray(cut)] : []
      return qpDecode(bytes.subarray(0, cut))
    }
  }
  return (raw) => raw
}

const blanks = (bytes: Uint8Array) => bytes.every((b) => b === 0x20 || b === 0x09 || b === 0x0d)

/** Where QP-encoded bytes can be cut: before a last "=" that more bytes may still complete (hex pair, soft break). */
function qpSafeEnd(bytes: Uint8Array): number {
  const eq = bytes.lastIndexOf(0x3d)
  if (eq < 0) return bytes.length
  const tail = bytes.subarray(eq + 1)
  return tail.length < 2 || blanks(tail) ? eq : bytes.length
}

export function transferDecode(raw: Uint8Array, encoding: string): Uint8Array {
  return transferDecoder(encoding)(raw, true)
}

function qpDecode(raw: Uint8Array): Uint8Array {
  const out: number[] = []
  const hex = (c: number | undefined) => {
    if (c === undefined) return -1
    if (c >= 0x30 && c <= 0x39) return c - 0x30
    if (c >= 0x41 && c <= 0x46) return c - 0x37
    if (c >= 0x61 && c <= 0x66) return c - 0x57
    return -1
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as number
    if (c !== 0x3d) {
      out.push(c)
      continue
    }
    const a = hex(raw[i + 1])
    const b = hex(raw[i + 2])
    if (a >= 0 && b >= 0) {
      out.push(a * 16 + b)
      i += 2
      continue
    }
    // soft line break: "=" then optional whitespace, then the line end
    let j = i + 1
    while (raw[j] === 0x20 || raw[j] === 0x09) j++
    if (raw[j] === 0x0d && raw[j + 1] === 0x0a) i = j + 1
    else if (raw[j] === 0x0a) i = j
    else if (j >= raw.length) i = j
    else out.push(c)
  }
  return new Uint8Array(out)
}

/** RFC 5173 §5: unknown or broken charsets are read as UTF-8 with replacement characters. */
export function charsetDecode(bytes: Uint8Array, charset: string | undefined): string {
  if (!charset) return decodeBytes(bytes)
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return utf8.decode(bytes)
  }
}
