import { isAscii } from 'node:buffer'
import { Readable } from 'node:stream'
import type { BodyExtension, BodyStructure, Envelope, EnvelopeAddress, MimePart } from '@haraka/message-index'
import { encodePhrase, encodeText } from 'haraka/bulk-inject'
import {
  encodeComments,
  encodeMailbox,
  headerEnd,
  mapComments,
  splitFields,
  splitList,
  topLevel,
} from 'haraka/outbound/header-text'

/*
 * The surrogate message of RFC 6858 for a session that cannot take UTF-8 (IMAP without ENABLE UTF8=ACCEPT, POP3
 * without UTF8). RFC 6858 replaces an internationalized address by an invalid one and excises what has no ASCII form;
 * the RFC 6531 downgrade of outbound mail keeps addresses reachable by converting domains to A-labels, so the two
 * share only the RFC 2047 and header-parsing helpers.
 */

const NON_ASCII = /\P{ASCII}/u
const international = (text: string | null): boolean => text !== null && NON_ASCII.test(text)

/** RFC 6858 §2.1: the fields whose internationalized addresses become invalid ones. */
const ADDRESS_FIELDS = new Set([
  'bcc',
  'cc',
  'from',
  'reply-to',
  'resent-bcc',
  'resent-cc',
  'resent-from',
  'resent-sender',
  'resent-to',
  'return-path',
  'sender',
  'to',
])
const PARAMETERIZED_FIELDS = new Set(['content-type', 'content-disposition'])

/** `.invalid` never belongs to anyone (RFC 6858 §2.1, RFC 2606). */
const SURROGATE_MAILBOX = 'invalid'
const SURROGATE_HOST = 'internationalized-address.invalid'

/** The display name that tells the reader what the address was. */
const shown = (name: string | null, address: string): string => (name ? `${name} <${address}>` : address)

function surrogateMailbox(item: string): string {
  const open = topLevel(item, '<')
  const uncommented = (text: string) => mapComments(text, () => '').trim()
  const address = open < 0 ? uncommented(item) : item.slice(open + 1, item.lastIndexOf('>')).trim()
  if (!international(address)) return encodeMailbox(item, (text) => text)
  const name = open < 0 ? '' : uncommented(item.slice(0, open)).replace(/^"(.*)"$/s, '$1')
  return `${encodePhrase(shown(name, address))} <${SURROGATE_MAILBOX}@${SURROGATE_HOST}>${open < 0 ? '' : encodeComments(item.slice(item.lastIndexOf('>') + 1))}`
}

function surrogateAddressList(value: string): string {
  if (topLevel(value, ':') >= 0) return `${encodePhrase(value)} <${SURROGATE_MAILBOX}@${SURROGATE_HOST}>`
  return splitList(value)
    .map((item) => surrogateMailbox(item.trim()))
    .join(', ')
}

/** RFC 6858 §2.2: a parameter that is not ASCII is silently excised. */
function exciseParameters(value: string): string | null {
  const parts: string[] = []
  for (let rest = value; ; ) {
    const semicolon = topLevel(rest, ';')
    if (semicolon < 0) {
      parts.push(rest)
      break
    }
    parts.push(rest.slice(0, semicolon))
    rest = rest.slice(semicolon + 1)
  }
  const [type, ...params] = parts as [string, ...string[]]
  if (international(type)) return null
  return [type, ...params.filter((p) => !international(p))].join(';')
}

/** The field with only ASCII, or null when it is excised (RFC 6858 §2.4). */
function surrogateField(name: string, value: string): string | null {
  const key = name.toLowerCase()
  if (ADDRESS_FIELDS.has(key)) return surrogateAddressList(value)
  if (PARAMETERIZED_FIELDS.has(key)) return exciseParameters(value)
  if (key === 'subject') return encodeText(name, value.replace(/\t/g, ' ').trim())
  return null
}

/**
 * RFC 6858 for one header block (with its blank line when it has one): fields that are ASCII stay as written.
 * Null when the block is ASCII and needs nothing.
 */
export function surrogateHeader(block: Uint8Array): Uint8Array | null {
  if (isAscii(block)) return null
  const text = Buffer.from(block.buffer, block.byteOffset, block.byteLength).toString('utf8')
  const { fields, eol } = splitFields(text)
  const kept: string[] = []
  for (const field of fields) {
    if (isAscii(Buffer.from(field))) {
      kept.push(field)
      continue
    }
    const colon = field.indexOf(':')
    if (colon < 1 || international(field.slice(0, colon))) continue
    const name = field.slice(0, colon)
    const value = field
      .slice(colon + 1)
      .replace(/\r?\n(?=[ \t])/g, '')
      .trim()
    let out: string | null
    try {
      out = surrogateField(name, value)
    } catch {
      out = null
    }
    if (out !== null) kept.push(`${name}: ${out.replace(/\r?\n/g, eol)}`)
  }
  const blank = /(?:\r?\n){2}$/.test(text) || /^\r?\n$/.test(text)
  return Buffer.from(`${kept.join(eol)}${kept.length ? eol : ''}${blank ? eol : ''}`)
}

/** An ENVELOPE string as ASCII text of RFC 2047 words on one line. */
const unfolded = (text: string): string => encodeText('envelope', text).replaceAll('\r\n ', ' ')

function surrogateEnvelopeAddress(a: EnvelopeAddress): EnvelopeAddress {
  if (![a.adl, a.mailbox, a.host].some(international)) {
    return international(a.name) ? { ...a, name: unfolded(a.name as string) } : a
  }
  if (a.host === null) return { name: null, adl: null, mailbox: SURROGATE_MAILBOX, host: null }
  const address = `${a.mailbox ?? ''}@${a.host}`
  return { name: unfolded(shown(a.name, address)), adl: null, mailbox: SURROGATE_MAILBOX, host: SURROGATE_HOST }
}

function mapList<T>(list: readonly T[] | null, map: (item: T) => T): readonly T[] | null {
  if (list === null) return null
  const mapped = list.map(map)
  return mapped.some((item, i) => item !== list[i]) ? mapped : list
}

const asciiOrNull = (text: string | null): string | null => (international(text) ? null : text)

/** The ENVELOPE a legacy session may see; the same object when nothing changes. */
export function surrogateEnvelope(e: Envelope): Envelope {
  const lists = {
    from: mapList(e.from, surrogateEnvelopeAddress),
    sender: mapList(e.sender, surrogateEnvelopeAddress),
    replyTo: mapList(e.replyTo, surrogateEnvelopeAddress),
    to: mapList(e.to, surrogateEnvelopeAddress),
    cc: mapList(e.cc, surrogateEnvelopeAddress),
    bcc: mapList(e.bcc, surrogateEnvelopeAddress),
  }
  const next: Envelope = {
    date: asciiOrNull(e.date),
    subject: international(e.subject) ? unfolded(e.subject as string) : e.subject,
    ...lists,
    inReplyTo: asciiOrNull(e.inReplyTo),
    messageId: asciiOrNull(e.messageId),
  }
  return (Object.keys(next) as (keyof Envelope)[]).every((k) => next[k] === e[k]) ? e : next
}

/** RFC 2231 extended value: the UTF-8 octets, percent-encoded. */
const extendedValue = (value: string): string =>
  `UTF-8''${[...Buffer.from(value)].map((b) => (/[A-Za-z0-9!#$&+.^_`|~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('')}`

type Params = readonly (readonly [string, string])[]

/** A parameter with a non-ASCII value in its RFC 2231 form: the header it came from shows that form. */
function asciiParams(params: Params): Params {
  if (!params.some(([, v]) => international(v))) return params
  return params.map(([k, v]) => (international(v) ? ([`${k}*`, extendedValue(v)] as const) : ([k, v] as const)))
}

type Extension = BodyExtension & { readonly params?: Params }

function asciiExtension(ext: Extension): Extension {
  const dsp = ext.disposition
  const dspParams = dsp && asciiParams(dsp.params)
  const disposition =
    !dsp || international(dsp.type)
      ? null
      : dspParams === dsp.params
        ? dsp
        : { type: dsp.type, params: dspParams as Params }
  const language = ext.language?.some(international) ? ext.language.filter((l) => !international(l)) : ext.language
  const location = asciiOrNull(ext.location)
  const params = ext.params && asciiParams(ext.params)
  if (disposition === dsp && language === ext.language && location === ext.location && params === ext.params) return ext
  return { ...ext, disposition, language: language?.length ? language : null, location, ...(params ? { params } : {}) }
}

/** The BODYSTRUCTURE a legacy session may see: no non-ASCII description, id or location; parameters in RFC 2231 form. */
export function surrogateBodyStructure(b: BodyStructure): BodyStructure {
  if (b.kind === 'multipart') {
    const parts = b.parts.map(surrogateBodyStructure)
    const ext = asciiExtension(b.ext) as typeof b.ext
    return parts.every((p, i) => p === b.parts[i]) && ext === b.ext ? b : { ...b, parts, ext }
  }
  const params = asciiParams(b.params)
  const message = b.message && {
    envelope: surrogateEnvelope(b.message.envelope),
    body: surrogateBodyStructure(b.message.body),
  }
  const ext = asciiExtension(b.ext) as typeof b.ext
  const id = asciiOrNull(b.id)
  const description = asciiOrNull(b.description)
  const same =
    params === b.params &&
    ext === b.ext &&
    id === b.id &&
    description === b.description &&
    message?.envelope === b.message?.envelope &&
    message?.body === b.message?.body
  return same ? b : { ...b, params, id, description, message, ext }
}

/** The header ranges of a message: its own, each part's, each embedded message's, in byte order. */
export function headerRanges(root: MimePart): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  const walk = (part: MimePart): void => {
    out.push(part.header)
    if (part.message) walk(part.message)
    for (const child of part.children) walk(child)
  }
  walk(root)
  return out.sort((a, b) => a.start - b.start)
}

export interface Replacement {
  readonly start: number
  readonly end: number
  readonly bytes: Uint8Array
}

type OpenRange = (start: number, end: number) => Promise<ReadableStream<Uint8Array>>

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/** The header blocks inside `within` that RFC 6858 changes, with what replaces each. */
export async function surrogateReplacements(
  root: MimePart,
  within: { readonly start: number; readonly end: number },
  open: OpenRange,
): Promise<Replacement[]> {
  const out: Replacement[] = []
  for (const range of headerRanges(root)) {
    if (range.start < within.start || range.end > within.end || range.end === range.start) continue
    const bytes = surrogateHeader(await readAll(await open(range.start, range.end)))
    if (bytes !== null) out.push({ ...range, bytes })
  }
  return out
}

/** The octets of `[within.start, within.end)` after `replacements`; RFC 6858 §3 offsets and sizes count these. */
export const surrogateSize = (within: { start: number; end: number }, replacements: readonly Replacement[]): number =>
  replacements.reduce((n, r) => n + r.bytes.length - (r.end - r.start), within.end - within.start)

/** Octets [from, to) of the surrogate of `within`, counted from `within.start`, read as they are sent. */
export function surrogateSlice(
  open: OpenRange,
  within: { readonly start: number; readonly end: number },
  replacements: readonly Replacement[],
  from: number,
  to: number,
): ReadableStream<Uint8Array> {
  async function* pieces(): AsyncGenerator<Uint8Array> {
    let sent = 0
    /** The part of this piece inside [from, to), as offsets into the piece. */
    const clip = (length: number): [number, number] => {
      const lo = Math.max(from, sent) - sent
      const hi = Math.min(to, sent + length) - sent
      sent += length
      return [lo, hi]
    }
    const raw = async function* (start: number, end: number): AsyncGenerator<Uint8Array> {
      const [lo, hi] = clip(end - start)
      if (hi > lo) yield* await open(start + lo, start + hi)
    }
    let at = within.start
    for (const r of replacements) {
      if (r.start > at) yield* raw(at, r.start)
      const [lo, hi] = clip(r.bytes.length)
      if (hi > lo) yield r.bytes.subarray(lo, hi)
      at = r.end
    }
    if (at < within.end) yield* raw(at, within.end)
  }
  return Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>
}

/** The most of a message start scanned for its header block: a longer one is no header. */
export const HEADER_SCAN = 256 * 1024

/** Whether the start of a message, read in full from `stream`, has an 8-bit octet in its header block. */
export async function hasEightBitHeader(stream: ReadableStream<Uint8Array>): Promise<boolean> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  const head = Buffer.concat(chunks)
  const end = headerEnd(head)
  return !isAscii(end < 0 ? head : head.subarray(0, end))
}
