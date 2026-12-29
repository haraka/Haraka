import type { Cancellable, Uid } from 'haraka/core'
import type { MimePart } from '@haraka/message-index'
import { type AccountStore, type MessageMeta, type MetaField, StoreError } from '#store'
import {
  surrogateBodyStructure,
  surrogateEnvelope,
  surrogateHeader,
  surrogateReplacements,
  surrogateSize,
  surrogateSlice,
} from '#store/surrogate'
import type { FetchItem, Section } from '../ast.ts'
import type { FetchResponseItem } from '../responses.ts'

/** Sections at most this big are read into memory; bigger ones stream from the blob store. */
export const INLINE_SECTION = 64 * 1024

export interface FetchOptions {
  readonly uid: boolean
  /** CONDSTORE is enabled or CHANGEDSINCE was given: MODSEQ goes into every response (RFC 7162 §3.1.4). */
  readonly modseq: boolean
  /** CONDSTORE is enabled: a FETCH that set `\\Seen` reports the new MODSEQ with the FLAGS. */
  readonly condstore: boolean
  /**
   * The session cannot take UTF-8 (no ENABLE UTF8=ACCEPT): it gets the surrogate message of RFC 6858, and the UIDs
   * that differ from the original are added here for the DOWNGRADED code.
   */
  readonly downgraded?: Set<Uid>
}

type BodyItem = Extract<FetchItem, { item: 'BODY[]' | 'BINARY[]' | 'BINARY.SIZE' }>

const bodyItem = (i: FetchItem): i is BodyItem =>
  i.item === 'BODY[]' || i.item === 'BINARY[]' || i.item === 'BINARY.SIZE'

/** The metadata fields a FETCH needs. */
export function fetchFields(items: readonly FetchItem[], opts: FetchOptions): MetaField[] {
  const fields = new Set<MetaField>()
  if (opts.modseq) fields.add('modseq')
  for (const i of items) {
    switch (i.item) {
      case 'FLAGS':
        fields.add('flags')
        break
      case 'INTERNALDATE':
        fields.add('internalDate')
        break
      case 'SAVEDATE':
        fields.add('saveDate')
        break
      case 'RFC822.SIZE':
        fields.add('size')
        break
      case 'ENVELOPE':
        fields.add('envelope')
        break
      case 'BODY':
      case 'BODYSTRUCTURE':
        fields.add('bodyStructure')
        break
      case 'MODSEQ':
        fields.add('modseq')
        break
      case 'EMAILID':
      case 'THREADID':
        fields.add('ids')
        break
      case 'PREVIEW':
        fields.add('preview')
        break
      case 'UID':
        break
      default:
        fields.add('index')
        fields.add('blob')
    }
  }
  return [...fields]
}

/** Whether a FETCH sets `\Seen` (RFC 9051 §6.4.5: BODY[] without .PEEK, RFC822, RFC822.TEXT, BINARY[]). */
export function setsSeen(items: readonly FetchItem[]): boolean {
  return items.some(
    (i) =>
      i.item === 'RFC822' || i.item === 'RFC822.TEXT' || ((i.item === 'BODY[]' || i.item === 'BINARY[]') && !i.peek),
  )
}

const BODY_ITEMS = new Set<FetchItem['item']>([
  'BODY[]',
  'BINARY[]',
  'BINARY.SIZE',
  'RFC822',
  'RFC822.HEADER',
  'RFC822.TEXT',
])

/** Body items one FETCH may name: each one reads a section of every message it covers. */
export const MAX_BODY_ITEMS = 64

/** The items with exact repeats dropped, and how many of them read message bodies. */
export function distinctItems(items: readonly FetchItem[]): { items: FetchItem[]; bodies: number } {
  const seen = new Set<string>()
  const out: FetchItem[] = []
  let bodies = 0
  for (const i of items) {
    const key = JSON.stringify(i)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(i)
    if (BODY_ITEMS.has(i.item)) bodies++
  }
  return { items: out, bodies }
}

/** BINARY[] of a part whose Content-Transfer-Encoding is not known (RFC 3516 §4.2): NO [UNKNOWN-CTE]. */
export class UnknownCte extends Error {}

/** The parts numbered directly under `part` (RFC 9051 §6.4.5): a multipart's children, or a message's body parts. */
function subparts(part: MimePart, top: boolean): readonly MimePart[] {
  if (part.children.length) return part.children
  const inner = top ? part : part.message
  if (!inner) return []
  return inner.children.length ? inner.children : [inner]
}

/** The byte range (and the part, for its encoding) a section names; null when the message has no such part. */
export function resolveSection(root: MimePart, s: Section): { start: number; end: number; part: MimePart } | null {
  let part = root
  for (const [i, n] of s.part.entries()) {
    const next = subparts(part, i === 0)[n - 1]
    if (!next) return null
    part = next
  }
  const top = s.part.length === 0
  const message = top ? root : part.message
  switch (s.text) {
    case undefined:
      return top ? { start: root.header.start, end: root.body.end, part } : { ...part.body, part }
    case 'MIME':
      return top ? null : { ...part.header, part }
    case 'TEXT':
      return message ? { ...message.body, part } : null
    default:
      return message ? { ...message.header, part } : null
  }
}

/** A transfer decoder fed one chunk at a time; `end` flushes what the last chunk left undecided. */
export interface PartDecoder {
  push(chunk: Uint8Array): Uint8Array
  end(): Uint8Array
  /** A decoder in this one's state, to resume from here later. */
  clone(): PartDecoder
}

const EQ = 0x3d
const CR = 0x0d
const LF = 0x0a
const isWs = (b: number) => b === 0x20 || b === 0x09
const hexValue = (b: number) =>
  b >= 0x30 && b <= 0x39 ? b - 0x30 : b >= 0x41 && b <= 0x46 ? b - 0x37 : b >= 0x61 && b <= 0x66 ? b - 0x57 : -1

/**
 * A whitespace run longer than any line may be (RFC 5322 §2.1.1) is data, never trailing whitespace: it is not held
 * back, so the decoder's state stays small enough to copy.
 */
const MAX_RUN = 998

interface QpState {
  readonly state: 'text' | 'eq' | 'run'
  readonly hex: number
  readonly soft: boolean
  readonly cr: boolean
  readonly held: Uint8Array
}

/**
 * RFC 2045 §6.7, including rule 3: trailing whitespace on a line is not part of the data. A byte state machine, so a
 * chunk boundary anywhere gives the same output and only an undecided `=`, whitespace run or CR is held back.
 */
function qpDecoder(
  from: QpState = { state: 'text', hex: -1, soft: false, cr: false, held: new Uint8Array(0) },
): PartDecoder {
  let state = from.state
  /** The first hex digit after `=`, as sent; -1 before it arrives. */
  let hex = from.hex
  /** The run follows an `=`: a line end after it is a soft break. */
  let soft = from.soft
  /** The run ends in a CR that may start the line end. */
  let cr = from.cr
  /** Whitespace of the run carried over from earlier chunks. */
  let held: Uint8Array[] = from.held.length ? [from.held] : []
  let heldBytes = from.held.length
  const decode = (chunk: Uint8Array, last: boolean): Uint8Array => {
    const out = Buffer.allocUnsafe(heldBytes + 4 + 2 * chunk.length)
    let n = 0
    /** This chunk's part of the run's whitespace. */
    let from = 0
    let to = 0
    const endRun = (keep: boolean, eol: boolean) => {
      if (keep) {
        if (soft) out[n++] = EQ
        for (const piece of held) {
          out.set(piece, n)
          n += piece.length
        }
        out.set(chunk.subarray(from, to), n)
        n += to - from
        if (cr) out[n++] = CR
      } else if (eol && !soft) {
        out[n++] = CR
        out[n++] = LF
      }
      held = []
      heldBytes = 0
      soft = false
      cr = false
      state = 'text'
    }
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i] as number
      if (state === 'eq') {
        if (hex >= 0) {
          state = 'text'
          const low = hexValue(b)
          if (low >= 0) {
            out[n++] = (hexValue(hex) << 4) | low
            continue
          }
          out[n++] = EQ
          out[n++] = hex
        } else if (hexValue(b) >= 0) {
          hex = b
          continue
        } else if (b === LF) {
          state = 'text'
          continue
        } else if (isWs(b) || b === CR) {
          state = 'run'
          soft = true
          cr = b === CR
          from = i
          to = cr ? i : i + 1
          continue
        } else {
          state = 'text'
          out[n++] = EQ
        }
      }
      if (state === 'run') {
        if (b === LF) {
          endRun(false, true)
          continue
        }
        if (!cr && isWs(b)) {
          if (heldBytes + to - from >= MAX_RUN) {
            endRun(true, false)
            state = 'run'
            from = i
          }
          to = i + 1
          continue
        }
        if (!cr && b === CR) {
          cr = true
          continue
        }
        endRun(true, false)
      }
      if (b === EQ) {
        state = 'eq'
        hex = -1
      } else if (isWs(b) || b === CR) {
        state = 'run'
        cr = b === CR
        from = i
        to = cr ? i : i + 1
      } else if (b === LF) {
        out[n++] = CR
        out[n++] = LF
      } else out[n++] = b
    }
    if (last) {
      if (state === 'eq' && hex >= 0) {
        out[n++] = EQ
        out[n++] = hex
      }
      if (state === 'run') endRun(cr, false)
      state = 'text'
    } else if (state === 'run' && to > from) {
      held.push(Uint8Array.prototype.slice.call(chunk, from, to))
      heldBytes += to - from
    }
    return out.subarray(0, n)
  }
  return {
    push: (chunk) => decode(chunk, false),
    end: () => decode(new Uint8Array(0), true),
    clone: () =>
      qpDecoder({ state, hex, soft, cr, held: held.length === 1 ? (held[0] as Uint8Array) : Buffer.concat(held) }),
  }
}

/** Node's base64 alphabet (standard and URL-safe); other octets are skipped, and the first `=` ends the data. */
const BASE64 = new Uint8Array(256)
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_') BASE64[c.charCodeAt(0)] = 1

function base64Decoder(
  from: { carry: Uint8Array; done: boolean } = { carry: new Uint8Array(0), done: false },
): PartDecoder {
  let carry = from.carry
  let done = from.done
  const decode = (chunk: Uint8Array, last: boolean): Uint8Array => {
    const chars = new Uint8Array(carry.length + chunk.length)
    chars.set(carry)
    let n = carry.length
    for (let i = 0; i < chunk.length && !done; i++) {
      const c = chunk[i] as number
      if (c === EQ) done = true
      else if (BASE64[c]) chars[n++] = c
    }
    const whole = last ? n : n - (n % 4)
    carry = chars.slice(whole, n)
    return Buffer.from(Buffer.from(chars.buffer, 0, whole).toString('latin1'), 'base64')
  }
  return {
    push: (chunk) => decode(chunk, false),
    end: () => decode(new Uint8Array(0), true),
    clone: () => base64Decoder({ carry, done }),
  }
}

const IDENTITY_DECODER: PartDecoder = {
  push: (chunk) => chunk,
  end: () => new Uint8Array(0),
  clone: () => IDENTITY_DECODER,
}

const IDENTITY = new Set(['7bit', '8bit', 'binary'])

/** The decoder for a Content-Transfer-Encoding; an unknown one is NO [UNKNOWN-CTE] (RFC 3516 §4.2). */
export function partDecoder(encoding: string): PartDecoder {
  const name = encoding.toLowerCase()
  if (IDENTITY.has(name)) return IDENTITY_DECODER
  if (name === 'base64') return base64Decoder()
  if (name === 'quoted-printable') return qpDecoder()
  throw new UnknownCte(`Unknown Content-Transfer-Encoding ${encoding}`)
}

function decodeAll(decoder: PartDecoder, bytes: Uint8Array): Uint8Array {
  const head = decoder.push(bytes)
  const tail = decoder.end()
  return tail.length ? Buffer.concat([head, tail]) : head
}

export function decodeQp(input: Uint8Array): Uint8Array {
  return decodeAll(qpDecoder(), input)
}

/** BINARY[]: the part with its transfer encoding removed (RFC 3516). */
export function decodePart(bytes: Uint8Array, encoding: string): Uint8Array {
  return decodeAll(partDecoder(encoding), bytes)
}

/** Encoded octets between the places a large part's decoding can resume from. */
const MARK_EVERY = 8 * 1024

/**
 * What decoding one large part has learnt within one FETCH, shared by every BINARY item on it: its decoded size once
 * known, and marks (encoded offset, decoded offset, decoder state) to resume from. Each item then reads from the
 * nearest mark, so 64 reads near the end of a part decode it about once, not 128 times.
 */
class DecodedPart {
  readonly #open: (start: number) => Promise<ReadableStream<Uint8Array>>
  readonly #marks: { enc: number; dec: number; decoder: PartDecoder }[]
  #size: number | null = null

  constructor(open: (start: number) => Promise<ReadableStream<Uint8Array>>, decoder: PartDecoder) {
    this.#open = open
    this.#marks = [{ enc: 0, dec: 0, decoder }]
  }

  /** The decoded size, or a count of at least `limit` when the part is larger. */
  async length(limit: number): Promise<number> {
    if (this.#size !== null) return this.#size
    const mark = this.#marks.at(-1) as { enc: number; dec: number; decoder: PartDecoder }
    if (mark.dec >= limit) return mark.dec
    const decoder = mark.decoder.clone()
    const reader = (await this.#open(mark.enc)).getReader()
    let enc = mark.enc
    let dec = mark.dec
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        this.#size = dec + decoder.end().length
        return this.#size
      }
      dec += decoder.push(value).length
      enc += value.length
      if (enc - (this.#marks.at(-1)?.enc ?? 0) >= MARK_EVERY) this.#marks.push({ enc, dec, decoder: decoder.clone() })
      if (dec >= limit) {
        await reader.cancel()
        return dec
      }
    }
  }

  /** Decoded octets [from, from + take), read from the last mark before them. */
  async range(from: number, take: number): Promise<ReadableStream<Uint8Array>> {
    let mark = this.#marks[0] as { enc: number; dec: number; decoder: PartDecoder }
    for (const m of this.#marks) if (m.dec <= from) mark = m
    return decodedRange(await this.#open(mark.enc), mark.decoder.clone(), from - mark.dec, take)
  }
}

/** Decoded octets [skip, skip + take) of `source`, decoded as they are read; the source is cancelled after them. */
function decodedRange(
  source: ReadableStream<Uint8Array>,
  decoder: PartDecoder,
  skip: number,
  take: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  const end = skip + take
  let pos = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read()
        const piece = done ? decoder.end() : decoder.push(value)
        const lo = Math.max(0, skip - pos)
        const hi = Math.min(piece.length, end - pos)
        pos += piece.length
        if (hi > lo) controller.enqueue(piece.subarray(lo, hi))
        if (done || pos >= end) {
          if (!done) await reader.cancel()
          controller.close()
          return
        }
        if (hi > lo) return
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  for await (const chunk of stream) parts.push(chunk)
  return parts.length === 1 ? (parts[0] as Uint8Array) : Buffer.concat(parts)
}

/** RFC 9051 HEADER.FIELDS (NOT): the matching (or other) fields in their order, then the blank line. */
export function filterHeader(header: Uint8Array, names: readonly string[], not: boolean): Uint8Array {
  const wanted = new Set(names.map((n) => n.toLowerCase()))
  const text = Buffer.from(header).toString('latin1')
  const out: string[] = []
  let keep = false
  for (const line of text.split(/(?<=\n)/)) {
    if (line === '\r\n' || line === '\n') break
    if (line[0] !== ' ' && line[0] !== '\t') {
      const colon = line.indexOf(':')
      const name = (colon < 0 ? line : line.slice(0, colon)).trim().toLowerCase()
      keep = colon > 0 && wanted.has(name) !== not
    }
    if (keep) out.push(line.endsWith('\n') ? line : `${line}\r\n`)
  }
  out.push('\r\n')
  return Buffer.from(out.join(''), 'latin1')
}

function clip(size: number, partial: { offset: number; length: number } | undefined): [number, number] {
  if (!partial) return [0, size]
  const start = Math.min(size, partial.offset)
  return [start, Math.min(size, start + partial.length)]
}

/** BINARY[] and BINARY.SIZE (RFC 3516). A part above `INLINE_SECTION` is decoded as it streams. */
async function binary(
  store: AccountStore,
  blob: NonNullable<MessageMeta['blob']>,
  range: { start: number; end: number; part: MimePart | null },
  section: Section,
  item: 'BINARY[]' | 'BINARY.SIZE',
  partial: { offset: number; length: number } | undefined,
  parts: Map<string, DecodedPart>,
  signal: Cancellable,
): Promise<FetchResponseItem> {
  const multipart = range.part !== null && range.part.children.length > 0
  const encoding = multipart ? 'binary' : (range.part?.transferEncoding ?? '7bit')
  const decoder = partDecoder(encoding)
  const encoded = range.end - range.start
  const open = (at = 0) => store.openPart({ blob, start: range.start + at, end: range.end }, signal)
  if (encoded <= INLINE_SECTION) {
    const decoded = encoded > 0 ? decodeAll(decoder, await readAll(await open())) : new Uint8Array(0)
    if (item === 'BINARY.SIZE') return { item, section, size: decoded.length }
    const [from, to] = clip(decoded.length, partial)
    return { item, section, origin: partial ? from : null, size: to - from, data: decoded.subarray(from, to) }
  }
  const identity = IDENTITY.has(encoding.toLowerCase())
  const key = `${range.start}:${range.end}:${encoding.toLowerCase()}`
  const part = parts.get(key) ?? new DecodedPart(open, decoder)
  parts.set(key, part)
  const limit = partial ? partial.offset + partial.length : Number.POSITIVE_INFINITY
  const size = identity ? encoded : await part.length(limit)
  if (item === 'BINARY.SIZE') return { item, section, size }
  const [from, to] = clip(size, partial)
  const origin = partial ? from : null
  if (to === from) return { item, section, origin, size: 0, data: new Uint8Array(0) }
  const data = identity
    ? await store.openPart({ blob, start: range.start + from, end: range.start + to }, signal)
    : await part.range(from, to - from)
  return { item, section, origin, size: to - from, data }
}

/**
 * A literal is `*CHAR8` (RFC 9051 §9), so BODY[] sends NUL as 0x80, as Dovecot does: the size stays known without
 * reading the section first, and BINARY[] has the exact octets.
 */
function withoutNul(bytes: Uint8Array): Uint8Array {
  if (!bytes.includes(0)) return bytes
  const out = Uint8Array.from(bytes)
  for (let i = out.indexOf(0); i >= 0; i = out.indexOf(0, i + 1)) out[i] = 0x80
  return out
}

const nulTo80 = () =>
  new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => controller.enqueue(withoutNul(chunk)),
  })

/** One BODY[]/BINARY[]/BINARY.SIZE item of one message. */
async function body(
  store: AccountStore,
  meta: MessageMeta,
  item: BodyItem | { item: 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT' },
  parts: Map<string, DecodedPart>,
  signal: Cancellable,
  downgraded: Set<Uid> | undefined,
): Promise<FetchResponseItem> {
  const index = meta.index
  const blob = meta.blob
  if (!index || !blob) throw new StoreError('STORE_NO_MESSAGE', `message ${meta.uid} has no index`)
  const section: Section =
    item.item === 'RFC822'
      ? { part: [] }
      : item.item === 'RFC822.HEADER'
        ? { part: [], text: 'HEADER' }
        : item.item === 'RFC822.TEXT'
          ? { part: [], text: 'TEXT' }
          : (item as BodyItem).section
  const resolved = resolveSection(index.root, section)
  const range = resolved ?? { start: 0, end: 0, part: null }
  const partial = 'partial' in item ? item.partial : undefined
  const named = item.item === 'RFC822' || item.item === 'RFC822.HEADER' || item.item === 'RFC822.TEXT'
  const respSection = named ? null : section
  if (item.item === 'BINARY[]' || item.item === 'BINARY.SIZE')
    return binary(store, blob, range, section, item.item, partial, parts, signal)
  const out = named ? (item.item as 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT') : 'BODY[]'
  if (section.fields) {
    const header = await readAll(await store.openPart({ blob, start: range.start, end: range.end }, signal))
    const filtered = filterHeader(header, section.fields, section.text === 'HEADER.FIELDS.NOT')
    const surrogate = downgraded && surrogateHeader(filtered)
    if (surrogate) downgraded.add(meta.uid)
    const data = surrogate || filtered
    const [from, to] = clip(data.length, partial)
    return { item: 'BODY[]', section, origin: partial ? from : null, size: to - from, data: data.subarray(from, to) }
  }
  const open = (start: number, end: number) => store.openPart({ blob, start, end }, signal)
  const replacements = downgraded && resolved ? await surrogateReplacements(index.root, range, open) : []
  if (replacements.length) downgraded?.add(meta.uid)
  const [from, to] = clip(surrogateSize(range, replacements), partial)
  const size = to - from
  if (size === 0)
    return { item: out, section: respSection, origin: partial ? from : null, size: 0, data: new Uint8Array(0) }
  const stream = replacements.length
    ? surrogateSlice(open, range, replacements, from, to)
    : await open(range.start + from, range.start + to)
  if (size > INLINE_SECTION)
    return { item: out, section: respSection, origin: partial ? from : null, size, data: stream.pipeThrough(nulTo80()) }
  const data = withoutNul(await readAll(stream))
  return { item: out, section: respSection, origin: partial ? from : null, size, data }
}

/** Precomputed per-FETCH flags so 100k-message FETCH loops avoid rescanning `items` and allocating promises. */
export interface FetchPlan {
  readonly hasUid: boolean
  readonly hasFlags: boolean
  readonly hasModseq: boolean
  readonly hasBody: boolean
}

export function planFetch(items: readonly FetchItem[]): FetchPlan {
  let hasUid = false
  let hasFlags = false
  let hasModseq = false
  let hasBody = false
  for (const i of items) {
    if (i.item === 'UID') hasUid = true
    else if (i.item === 'FLAGS') hasFlags = true
    else if (i.item === 'MODSEQ') hasModseq = true
    else if (
      i.item !== 'INTERNALDATE' &&
      i.item !== 'SAVEDATE' &&
      i.item !== 'RFC822.SIZE' &&
      i.item !== 'ENVELOPE' &&
      i.item !== 'BODY' &&
      i.item !== 'BODYSTRUCTURE' &&
      i.item !== 'EMAILID' &&
      i.item !== 'THREADID' &&
      i.item !== 'PREVIEW'
    )
      hasBody = true
  }
  return { hasUid, hasFlags, hasModseq, hasBody }
}

function metaItem(
  meta: MessageMeta,
  i: FetchItem,
  flags: (meta: MessageMeta) => readonly string[],
  downgraded: Set<Uid> | undefined,
): FetchResponseItem | null {
  switch (i.item) {
    case 'FLAGS':
      return { item: 'FLAGS', flags: flags(meta) }
    case 'INTERNALDATE':
      return { item: 'INTERNALDATE', date: meta.internalDate as number }
    case 'SAVEDATE':
      return { item: 'SAVEDATE', date: meta.saveDate ?? null }
    case 'RFC822.SIZE':
      return { item: 'RFC822.SIZE', size: meta.size as number }
    case 'ENVELOPE': {
      const envelope = meta.envelope as NonNullable<MessageMeta['envelope']>
      const shown = downgraded ? surrogateEnvelope(envelope) : envelope
      if (shown !== envelope) downgraded?.add(meta.uid)
      return { item: 'ENVELOPE', envelope: shown }
    }
    case 'BODY':
    case 'BODYSTRUCTURE': {
      const body = meta.bodyStructure as NonNullable<MessageMeta['bodyStructure']>
      const shown = downgraded ? surrogateBodyStructure(body) : body
      if (shown !== body) downgraded?.add(meta.uid)
      return { item: i.item, body: shown }
    }
    case 'EMAILID':
      return { item: 'EMAILID', id: meta.emailId ?? null }
    case 'THREADID':
      return { item: 'THREADID', id: meta.threadId ?? null }
    case 'PREVIEW':
      return { item: 'PREVIEW', text: meta.preview ?? null }
    default:
      return null
  }
}

function appendFetchTail(
  out: FetchResponseItem[],
  meta: MessageMeta,
  opts: FetchOptions & { readonly addFlags: boolean; readonly flags: (meta: MessageMeta) => readonly string[] },
  plan: FetchPlan,
): void {
  if (opts.addFlags && !plan.hasFlags) out.push({ item: 'FLAGS', flags: opts.flags(meta) })
  if ((opts.modseq || (opts.addFlags && opts.condstore) || plan.hasModseq) && meta.modseq !== undefined)
    out.push({ item: 'MODSEQ', modseq: meta.modseq })
}

/** Synchronous metadata-only FETCH response builder (zero Promises when `plan.hasBody` is false). */
export function fetchMetaResponse(
  meta: MessageMeta,
  items: readonly FetchItem[],
  opts: FetchOptions & { readonly addFlags: boolean; readonly flags: (meta: MessageMeta) => readonly string[] },
  plan: FetchPlan = planFetch(items),
): FetchResponseItem[] {
  const out: FetchResponseItem[] = []
  if (opts.uid || plan.hasUid) out.push({ item: 'UID', uid: meta.uid })
  for (const i of items) {
    const item = metaItem(meta, i, opts.flags, opts.downgraded)
    if (item !== null) out.push(item)
  }
  appendFetchTail(out, meta, opts, plan)
  return out
}

/**
 * The FETCH data items of one message in the order asked, UID first for UID FETCH, MODSEQ when CONDSTORE applies,
 * and FLAGS when this FETCH set `\Seen` without asking for them (RFC 9051 §6.4.5).
 */
export async function fetchResponse(
  store: AccountStore,
  meta: MessageMeta,
  items: readonly FetchItem[],
  opts: FetchOptions & { readonly addFlags: boolean; readonly flags: (meta: MessageMeta) => readonly string[] },
  signal: Cancellable,
  plan: FetchPlan = planFetch(items),
): Promise<FetchResponseItem[]> {
  if (!plan.hasBody) return fetchMetaResponse(meta, items, opts, plan)
  const out: FetchResponseItem[] = []
  const uid: Uid = meta.uid
  if (opts.uid || plan.hasUid) out.push({ item: 'UID', uid })
  const parts = new Map<string, DecodedPart>()
  for (const i of items) {
    if (i.item === 'UID' || i.item === 'MODSEQ') continue
    const item = metaItem(meta, i, opts.flags, opts.downgraded)
    if (item !== null) out.push(item)
    else out.push(await body(store, meta, bodyItem(i) ? i : (i as { item: 'RFC822' }), parts, signal, opts.downgraded))
  }
  appendFetchTail(out, meta, opts, plan)
  return out
}
