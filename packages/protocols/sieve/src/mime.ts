import { createHash, randomBytes } from 'node:crypto'
import { hasControl } from '@haraka/smtp/protocol'
import { decodeWords, type MimePart } from '@haraka/message-index'
import { decodeBytes, type HeaderField, indexIn, type SieveMessage } from './message.ts'
import { encodeAddressValue, encodeHeaderValue } from './mime-encode.ts'

export interface ParsedMimeHeader {
  /** Leading value before the first unquoted ";", comments stripped and trimmed. */
  readonly value: string
  /** Primary type (before "/") or the whole value when there is no "/". */
  readonly type: string
  /** Subtype (after "/"), or null when there is no "/". */
  readonly subtype: string | null
  /** Lower-cased parameter names → RFC 2231 / RFC 2047 decoded values. */
  readonly params: ReadonlyMap<string, string>
}

/**
 * Parses a structured MIME header field value (RFC 2045 / RFC 2183 / RFC 2231) in linear time.
 * Comments outside quoted strings are ignored; continuations (`name*0`, `name*1`) and extended values
 * (`name*=charset'lang'value`) are assembled per RFC 2231 §3–§4.
 */
export function parseMimeHeader(rawValue: string): ParsedMimeHeader {
  const tokens = splitSemicolons(stripComments(rawValue))
  const main = (tokens[0] ?? '').trim()
  const slash = main.indexOf('/')
  const type = (slash < 0 ? main : main.slice(0, slash)).trim()
  const subtype = slash < 0 ? null : main.slice(slash + 1).trim()

  const plain = new Map<string, string>()
  const extended = new Map<string, string>()
  const sections = new Map<string, Map<number, { value: string; encoded: boolean }>>()

  for (let i = 1; i < tokens.length; i++) {
    const seg = (tokens[i] as string).trim()
    const eq = seg.indexOf('=')
    if (eq <= 0) continue
    const rawName = seg.slice(0, eq).trim().toLowerCase()
    const rawVal = unquote(seg.slice(eq + 1).trim())
    const star = rawName.indexOf('*')
    if (star < 0) {
      if (!plain.has(rawName)) plain.set(rawName, decodeWords(rawVal))
      continue
    }
    const base = rawName.slice(0, star)
    const rest = rawName.slice(star + 1)
    if (rest === '') {
      if (!extended.has(base)) extended.set(base, decodeRfc2231(rawVal))
      continue
    }
    const encoded = rest.endsWith('*')
    const numStr = encoded ? rest.slice(0, -1) : rest
    if (!/^[0-9]+$/.test(numStr)) continue
    let map = sections.get(base)
    if (!map) {
      map = new Map()
      sections.set(base, map)
    }
    map.set(Number(numStr), { value: rawVal, encoded })
  }

  const params = new Map<string, string>(plain)
  for (const [name, map] of sections) {
    const ordered = [...map.entries()].sort(([a], [b]) => a - b)
    let charset: string | undefined
    const chunks: Uint8Array[] = []
    let anyEncoded = false
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i]?.[1]
      if (!entry) continue
      if (entry.encoded) {
        anyEncoded = true
        let body = entry.value
        if (i === 0) {
          const parsed = splitCharsetLang(body)
          charset = parsed.charset
          body = parsed.rest
        }
        chunks.push(percentDecodeBytes(body))
      } else {
        chunks.push(new TextEncoder().encode(entry.value))
      }
    }
    const joined = concatBytes(chunks)
    params.set(name, anyEncoded ? decodeWithCharset(joined, charset) : decodeWords(decodeBytes(joined)))
  }
  for (const [name, val] of extended) params.set(name, val)

  return { value: main, type, subtype, params }
}

/** Strips RFC 5322 parenthesised comments outside double-quoted strings, in one pass. */
function stripComments(s: string): string {
  let out = ''
  let inQuotes = false
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string
    if (inQuotes) {
      out += ch
      if (ch === '\\' && i + 1 < s.length) out += s[++i] as string
      else if (ch === '"') inQuotes = false
      continue
    }
    if (depth > 0) {
      if (ch === '\\' && i + 1 < s.length) i++
      else if (ch === '(') depth++
      else if (ch === ')') depth--
      continue
    }
    if (ch === '"') {
      inQuotes = true
      out += ch
    } else if (ch === '(') {
      depth = 1
      out += ' '
    } else {
      out += ch
    }
  }
  return out
}

/** Splits on `;` outside double-quoted strings. */
function splitSemicolons(s: string): string[] {
  const out: string[] = []
  let start = 0
  let inQuotes = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string
    if (inQuotes) {
      if (ch === '\\' && i + 1 < s.length) i++
      else if (ch === '"') inQuotes = false
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === ';') {
      out.push(s.slice(start, i))
      start = i + 1
    }
  }
  out.push(s.slice(start))
  return out
}

function unquote(s: string): string {
  if (s.length < 2 || s[0] !== '"' || s.at(-1) !== '"') return s
  let out = ''
  for (let i = 1; i < s.length - 1; i++) {
    const ch = s[i] as string
    if (ch === '\\' && i + 1 < s.length - 1) out += s[++i] as string
    else out += ch
  }
  return out
}

function splitCharsetLang(s: string): { charset: string | undefined; rest: string } {
  const q1 = s.indexOf("'")
  if (q1 < 0) return { charset: undefined, rest: s }
  const q2 = s.indexOf("'", q1 + 1)
  if (q2 < 0) return { charset: undefined, rest: s }
  return { charset: s.slice(0, q1).trim() || undefined, rest: s.slice(q2 + 1) }
}

function decodeRfc2231(s: string): string {
  const { charset, rest } = splitCharsetLang(s)
  return decodeWithCharset(percentDecodeBytes(rest), charset)
}

function percentDecodeBytes(s: string): Uint8Array {
  const out: number[] = []
  const hex = (c: number) =>
    c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0x25 && i + 2 < s.length) {
      const a = hex(s.charCodeAt(i + 1))
      const b = hex(s.charCodeAt(i + 2))
      if (a >= 0 && b >= 0) {
        out.push(a * 16 + b)
        i += 2
        continue
      }
    }
    const bytes = new TextEncoder().encode(s[i] as string)
    for (const byte of bytes) out.push(byte)
  }
  return new Uint8Array(out)
}

function decodeWithCharset(bytes: Uint8Array, charset: string | undefined): string {
  if (!charset) return decodeBytes(bytes)
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return decodeBytes(bytes)
  }
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Pre-order depth-first traversal of MIME parts (RFC 5703 §3.1). */
export function* walkMimeParts(part: MimePart, includeSelf: boolean): Generator<MimePart> {
  if (includeSelf) yield part
  for (const child of part.children) yield* walkMimeParts(child, true)
  if (part.message) yield* walkMimeParts(part.message, true)
}

/** Extracts values for a `header :mime` content option (RFC 5703 §4.1). */
export function extractMimeOption(
  rawField: HeaderField,
  option:
    | { readonly kind: 'type' | 'subtype' | 'contenttype' }
    | { readonly kind: 'param'; readonly params: readonly string[] },
): string[] {
  const rawVal = rawField.raw.slice(rawField.raw.indexOf(':') + 1).replace(/[\r\n]/g, '')
  const parsed = parseMimeHeader(rawVal)
  switch (option.kind) {
    case 'type':
      return parsed.type ? [parsed.type] : []
    case 'subtype':
      return parsed.subtype !== null && parsed.subtype !== '' ? [parsed.subtype] : []
    case 'contenttype':
      return parsed.value ? [parsed.value] : []
    case 'param': {
      const out: string[] = []
      for (const name of option.params) {
        const v = parsed.params.get(name.toLowerCase())
        if (v !== undefined) out.push(v)
      }
      return out
    }
  }
}

const enc = new TextEncoder()

/** Normalises line endings to CRLF for emitted MIME parts. */
function toCrlf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
}

export interface PartReplacement {
  readonly start: number
  readonly end: number
  readonly bytes: Uint8Array
}

export interface RootReplacement {
  readonly mime: boolean
  readonly subject: string | null
  readonly from: string | null
  readonly replacement: string
}

export interface EncloseSpec {
  readonly subject: string | null
  readonly headers: readonly string[]
  readonly text: string
}

/** Encodes a non-root MIME part replacement (RFC 5703 §5). */
export function encodePartReplacement(replacement: string, mime: boolean): Uint8Array {
  const body = toCrlf(replacement)
  if (mime) return enc.encode(body)
  return enc.encode(`Content-Type: text/plain; charset=utf-8\r\n\r\n${body}`)
}

const MIME_CONTENT_HEADERS = new Set([
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
  'content-id',
  'content-description',
  'content-language',
  'content-location',
  'content-md5',
])

/** The message an edit produced: new bytes in memory, the original's ranges read from it as the message goes out. */
export interface EditedMessage {
  readonly size: number
  /** Bytes held in memory: header fields, replacements, the enclose wrapper. */
  readonly held: number
  /** A fresh reader of the whole edited message. */
  open(): ReadableStream<Uint8Array>
}

type Segment = Uint8Array | { readonly start: number; readonly end: number }

async function* segmentBytes(msg: SieveMessage, segments: readonly Segment[]): AsyncGenerator<Uint8Array> {
  const cursor = msg.cursor()
  try {
    for (const s of segments) {
      if (s instanceof Uint8Array) yield s
      else yield* cursor.read(s.start, s.end)
    }
  } finally {
    await cursor.close()
  }
}

/** Applies part replacements (inside bodyStart..end) and header changes: the edited message, streamed. */
export async function editMessage(
  msg: SieveMessage,
  headers: readonly HeaderField[],
  partReplacements: readonly PartReplacement[],
  rootReplacement: RootReplacement | null,
  enclose: EncloseSpec | null,
  host = 'localhost',
): Promise<EditedMessage> {
  let segments: Segment[]
  if (rootReplacement) segments = [buildRootReplaced(headers, rootReplacement)]
  else {
    const head = enc.encode(`${headers.map((h) => `${h.raw}\r\n`).join('')}\r\n`)
    segments = [head, ...rangeReplacements(msg.bodyStart, msg.size, partReplacements)]
  }
  if (enclose) segments = await buildEnclosed(msg, segments, headers, enclose, host)
  let size = 0
  let held = 0
  for (const s of segments) {
    if (s instanceof Uint8Array) held += s.length
    else size += s.end - s.start
  }
  size += held
  const open = () => {
    const chunks = segmentBytes(msg, segments)
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        const next = await chunks.next()
        if (next.done) c.close()
        else c.enqueue(next.value)
      },
      async cancel() {
        await chunks.return(undefined)
      },
    })
  }
  return { size, held, open }
}

function buildRootReplaced(headers: readonly HeaderField[], rep: RootReplacement): Uint8Array {
  const kept: HeaderField[] = []
  for (const h of headers) {
    const lower = h.name.toLowerCase()
    if (MIME_CONTENT_HEADERS.has(lower)) continue
    if (rep.subject !== null && lower === 'subject') continue
    if (rep.from !== null && lower === 'from') continue
    kept.push(h)
  }
  if (rep.from !== null) kept.push({ name: 'From', raw: `From: ${encodeAddressValue(rep.from, 6)}` })
  if (rep.subject !== null) kept.push({ name: 'Subject', raw: `Subject: ${encodeHeaderValue(rep.subject, 9)}` })
  kept.push({ name: 'MIME-Version', raw: 'MIME-Version: 1.0' })
  const headText = kept.map((h) => `${h.raw}\r\n`).join('')
  const body = toCrlf(rep.replacement)
  if (rep.mime) return enc.encode(`${headText}${body}`)
  return enc.encode(`${headText}Content-Type: text/plain; charset=utf-8\r\n\r\n${body}`)
}

function rangeReplacements(bodyStart: number, size: number, replacements: readonly PartReplacement[]): Segment[] {
  // Drop nested replacements superseded by an enclosing replacement, then splice in offset order.
  const sorted = [...replacements].sort((a, b) => a.start - b.start || b.end - a.end)
  const out: Segment[] = []
  let cursor = bodyStart
  for (const r of sorted) {
    if (r.start < bodyStart || r.start < cursor) continue
    if (r.start > cursor) out.push({ start: cursor, end: r.start })
    out.push(r.bytes)
    cursor = r.end
  }
  if (cursor < size) out.push({ start: cursor, end: size })
  return out
}

const ENCLOSE_COPY = new Set(['from', 'to', 'cc', 'date', 'subject'])

async function uniqueBoundary(msg: SieveMessage, inner: readonly Segment[], text: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of segmentBytes(msg, inner)) hash.update(chunk)
  let seed = hash.update(text).digest('hex').slice(0, 24)
  let boundary = `=_haraka_enclose_${seed}`
  while ((await indexIn(segmentBytes(msg, inner), enc.encode(boundary))) >= 0 || text.includes(boundary)) {
    seed = createHash('sha256').update(seed).digest('hex').slice(0, 24)
    boundary = `=_haraka_enclose_${seed}`
  }
  return boundary
}

/** RFC 5703 §6: wraps `inner` as a `message/rfc822` attachment with an introductory `text/plain` part. */
async function buildEnclosed(
  msg: SieveMessage,
  inner: readonly Segment[],
  headers: readonly HeaderField[],
  spec: EncloseSpec,
  host: string,
): Promise<Segment[]> {
  const boundary = await uniqueBoundary(msg, inner, spec.text)
  const outHeaders: string[] = []
  for (const h of headers) {
    const lower = h.name.toLowerCase()
    if (!ENCLOSE_COPY.has(lower)) continue
    if (spec.subject !== null && lower === 'subject') continue
    outHeaders.push(h.raw)
  }
  if (spec.subject !== null) outHeaders.push(`Subject: ${encodeHeaderValue(spec.subject, 9)}`)
  let hasMessageId = false
  for (const h of spec.headers) {
    const colon = h.indexOf(':')
    if (colon <= 0) continue
    const name = h.slice(0, colon).trim()
    const val = h.slice(colon + 1).trim()
    if (!/^[!-9;-~]+$/.test(name) || hasControl(val)) continue
    if (name.toLowerCase() === 'message-id') hasMessageId = true
    outHeaders.push(`${name}: ${val}`)
  }
  // RFC 5322 §3.6.4 / RFC 5703 §6: outer enclosing message must not reuse the inner message's Message-ID
  if (!hasMessageId) outHeaders.push(`Message-ID: <${randomBytes(12).toString('hex')}@${host}>`)
  outHeaders.push('MIME-Version: 1.0')
  outHeaders.push(`Content-Type: multipart/mixed; boundary="${boundary}"`)

  const prefix = enc.encode(
    `${outHeaders.join('\r\n')}\r\n\r\n--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${toCrlf(spec.text)}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
  )
  const suffix = enc.encode(`\r\n--${boundary}--\r\n`)
  return [prefix, ...inner, suffix]
}
