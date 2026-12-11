import type { Cancellable, Uid } from 'haraka/core'
import type { MimePart } from '@haraka/message-index'
import { type AccountStore, type MessageMeta, type MetaField, StoreError } from 'haraka-suite/store'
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

/** RFC 2045 §6.7, including rule 3: trailing whitespace on a line is not part of the data. */
export function decodeQp(input: Uint8Array): Uint8Array {
  const text = Buffer.from(input).toString('latin1')
  const out: number[] = []
  for (const raw of text.split(/(?<=\n)/)) {
    const eol = raw.endsWith('\r\n') ? 2 : raw.endsWith('\n') ? 1 : 0
    const line = raw.slice(0, raw.length - eol).replace(/(?<![ \t])[ \t]+$/, '')
    const soft = line.endsWith('=')
    const body = soft ? line.slice(0, -1) : line
    for (let i = 0; i < body.length; i++) {
      const c = body[i] as string
      const hex = c === '=' ? body.slice(i + 1, i + 3) : ''
      if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(Number.parseInt(hex, 16))
        i += 2
      } else out.push(c.charCodeAt(0))
    }
    if (!soft && eol) out.push(0x0d, 0x0a)
  }
  return Uint8Array.from(out)
}

/** BINARY[]: the part with its transfer encoding removed (RFC 3516). */
export function decodePart(bytes: Uint8Array, encoding: string): Uint8Array {
  switch (encoding.toLowerCase()) {
    case '7bit':
    case '8bit':
    case 'binary':
      return bytes
    case 'base64':
      return Buffer.from(Buffer.from(bytes).toString('latin1'), 'base64')
    case 'quoted-printable':
      return decodeQp(bytes)
    default:
      throw new UnknownCte(`Unknown Content-Transfer-Encoding ${encoding}`)
  }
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

/** One BODY[]/BINARY[]/BINARY.SIZE item of one message. */
async function body(
  store: AccountStore,
  meta: MessageMeta,
  item: BodyItem | { item: 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT' },
  signal: Cancellable,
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
  if (item.item === 'BINARY[]' || item.item === 'BINARY.SIZE') {
    const raw =
      range.end > range.start
        ? await readAll(await store.openPart({ blob, start: range.start, end: range.end }, signal))
        : new Uint8Array(0)
    const multipart = range.part !== null && range.part.children.length > 0
    const decoded = multipart ? raw : decodePart(raw, range.part?.transferEncoding ?? '7bit')
    if (item.item === 'BINARY.SIZE') return { item: 'BINARY.SIZE', section, size: decoded.length }
    const [from, to] = clip(decoded.length, partial)
    return {
      item: 'BINARY[]',
      section,
      origin: partial ? from : null,
      size: to - from,
      data: decoded.subarray(from, to),
    }
  }
  const out = named ? (item.item as 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT') : 'BODY[]'
  if (section.fields) {
    const header = await readAll(await store.openPart({ blob, start: range.start, end: range.end }, signal))
    const data = filterHeader(header, section.fields, section.text === 'HEADER.FIELDS.NOT')
    const [from, to] = clip(data.length, partial)
    return { item: 'BODY[]', section, origin: partial ? from : null, size: to - from, data: data.subarray(from, to) }
  }
  const [from, to] = clip(range.end - range.start, partial)
  const size = to - from
  if (size === 0)
    return { item: out, section: respSection, origin: partial ? from : null, size: 0, data: new Uint8Array(0) }
  const stream = await store.openPart({ blob, start: range.start + from, end: range.start + to }, signal)
  if (size > INLINE_SECTION)
    return { item: out, section: respSection, origin: partial ? from : null, size, data: stream }
  let data = await readAll(stream)
  // RFC 3516 §4.3: NUL cannot go in a literal; the client gets it as base64 and can ask for BINARY[]
  if (data.includes(0)) data = Buffer.from(Buffer.from(data).toString('base64'))
  return { item: out, section: respSection, origin: partial ? from : null, size: data.length, data }
}

/**
 * The FETCH data items of one message in the order asked, UID first for UID FETCH, MODSEQ when CONDSTORE applies,
 * and FLAGS when this FETCH set `\Seen` without asking for them (RFC 9051 §6.4.5).
 */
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
    case 'ENVELOPE':
      return { item: 'ENVELOPE', envelope: meta.envelope as NonNullable<MessageMeta['envelope']> }
    case 'BODY':
    case 'BODYSTRUCTURE':
      return { item: i.item, body: meta.bodyStructure as NonNullable<MessageMeta['bodyStructure']> }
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
    const item = metaItem(meta, i, opts.flags)
    if (item !== null) out.push(item)
  }
  appendFetchTail(out, meta, opts, plan)
  return out
}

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
  for (const i of items) {
    if (i.item === 'UID' || i.item === 'MODSEQ') continue
    const item = metaItem(meta, i, opts.flags)
    if (item !== null) out.push(item)
    else out.push(await body(store, meta, bodyItem(i) ? i : (i as { item: 'RFC822' }), signal))
  }
  appendFetchTail(out, meta, opts, plan)
  return out
}
