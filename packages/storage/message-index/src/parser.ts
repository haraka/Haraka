import { asciiBytes, concat, startsWith } from './bytes.ts'
import { first, type HeaderField, parseHeader } from './header.ts'
import type { MimeLimits, MimeParseProblem } from './mime.ts'
import { type ParsedValue, parseStructured, paramValue, stripComments } from './params.ts'

export const DEFAULT_LIMITS: MimeLimits = {
  maxDepth: 64,
  maxParts: 5000,
  maxHeaderBytes: 1 << 20,
  maxHeaderTotal: 1 << 20,
  maxFields: 1000,
  maxFieldsTotal: 10_000,
}

/** The fields a part's index entry reads (`part.ts`, `bodystructure.ts`, `jmap.ts`). */
const MIME_FIELDS = [
  'content-type',
  'content-disposition',
  'content-transfer-encoding',
  'content-id',
  'content-location',
  'content-description',
  'content-language',
  'content-md5',
]
const PART_FIELDS: ReadonlySet<string> = new Set(MIME_FIELDS)
/** A message header adds what decides its MIME fields, the ENVELOPE and the thread keys. */
const MESSAGE_FIELDS: ReadonlySet<string> = new Set([
  ...MIME_FIELDS,
  'mime-version',
  'date',
  'subject',
  'from',
  'sender',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'in-reply-to',
  'message-id',
  'references',
])

/** A kept field's value past this is cut, after the structure the index reads was parsed from all of it. */
export const KEPT_VALUE = 8 * 1024
/** The parameters the index reads (`builder.ts`, `jmap.ts`, the boundary here): a cut or dropped field keeps these. */
const READ_PARAMS: ReadonlySet<string> = new Set(['charset', 'boundary', 'name', 'filename'])
/** Past the budget a part keeps only its parsed structure; NAME_MAX of common file systems bounds its parameters. */
const STRUCTURE_PARAM = 255

/** The first of each parameter the index reads (`paramValue` reads no other), each value cut to `cap`. */
function reduced(value: ParsedValue, cap: number): ParsedValue {
  const seen = new Set<string>()
  const params: (readonly [string, string])[] = []
  for (const [name, v] of value.params) {
    const lower = name.toLowerCase()
    if (!READ_PARAMS.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    params.push([name, v.slice(0, cap)])
  }
  return { type: value.type.slice(0, cap), subtype: value.subtype?.slice(0, cap) ?? null, params }
}

function octets(value: ParsedValue): number {
  let n = value.type.length + (value.subtype?.length ?? 0)
  for (const [name, v] of value.params) n += name.length + v.length
  return n
}

/** Lines longer than this are handled in pieces; a boundary is still found at a line's start. */
const SEGMENT = 1 << 16

export type NodeKind = 'leaf' | 'multipart' | 'message'

/** The parser's mutable part record; `part.ts` freezes it into a `MimePart`. */
export interface Node {
  section: string
  depth: number
  header: { start: number; end: number }
  body: { start: number; end: number }
  lines: number
  fields: HeaderField[]
  /**
   * The fields MIME reads. A message header (top level or embedded) without MIME-Version or Content-Type has none
   * (RFC 2045 §4), as in Dovecot; a body part's header always has them.
   */
  mimeFields: HeaderField[]
  /** First Content-Type, raw; null when absent. */
  contentType: ParsedValue | null
  /** First Content-Disposition with a type, raw; null otherwise. */
  disposition: ParsedValue | null
  /** Lower-cased `type/subtype` after defaults (RFC 2045 §5.2, RFC 2046 §5.1.5). */
  mediaType: string
  /** Lower-cased Content-Transfer-Encoding, `7bit` when absent. */
  encoding: string
  kind: NodeKind
  children: Node[]
  /** message/rfc822 and message/global with an identity encoding. */
  message: Node | null
  /** multipart/digest: children default to message/rfc822. */
  digest: boolean
  problems: Set<MimeParseProblem>
  /** Fields were dropped or cut by `MimeLimits.maxHeaderTotal`, `maxFields`, `maxFieldsTotal` or `KEPT_VALUE`. */
  headersTruncated: boolean
}

/** Receives the transfer-encoded body octets of leaf parts, in order, without the line break before a boundary. */
export interface BodySink {
  body(node: Node, bytes: Uint8Array): void
  /** after the last `body` call of a leaf, and after every non-leaf part */
  end(node: Node): void
}

interface Frame {
  node: Node
  phase: 'header' | 'body'
  headerBytes: Uint8Array[]
  headerSize: number
  bodyLf: number
  boundary: Uint8Array | null
  state: 'preamble' | 'parts' | 'epilogue'
  /** a multipart's current preamble, part or epilogue starts here: just after its last boundary line */
  regionStart: number
  pendingEol: Uint8Array | null
  /** the root of a message/rfc822 body: numbered as its container unless it is single-part */
  embedded: boolean
}

function newNode(section: string, depth: number, start: number): Node {
  return {
    section,
    depth,
    header: { start, end: start },
    body: { start, end: start },
    lines: 0,
    fields: [],
    mimeFields: [],
    contentType: null,
    disposition: null,
    mediaType: 'text/plain',
    encoding: '7bit',
    kind: 'leaf',
    children: [],
    message: null,
    digest: false,
    problems: new Set(),
    headersTruncated: false,
  }
}

/** The number a part's own subparts are numbered under: a single-part top-level message is part 1 (RFC 9051 §6.4.5). */
export function partNumber(node: Node): string {
  return node.section || '1'
}

/**
 * A streaming MIME parser (RFC 2045, 2046, 5322) over the stored bytes. It keeps header blocks (bounded) and never the
 * bodies; every part gets half-open header and body ranges. The line break before a boundary line belongs to the
 * boundary (RFC 2046 §5.1.1), so it is outside the preceding part's header or body.
 */
export class MimeParser {
  readonly root: Node
  readonly #limits: MimeLimits
  readonly #sink: BodySink | null
  readonly #frames: Frame[] = []
  #offset = 0
  #lf = 0
  #prevEol = 0
  #lineStart = true
  #carry: Uint8Array[] = []
  #carrySize = 0
  #parts = 1
  #headerKept = 0
  #fieldsKept = 0

  constructor(limits: MimeLimits = DEFAULT_LIMITS, sink: BodySink | null = null) {
    this.#limits = limits
    this.#sink = sink
    this.root = newNode('', 0, 0)
    this.#frames.push(this.#frame(this.root))
  }

  #frame(node: Node, embedded = false): Frame {
    return {
      embedded,
      node,
      phase: 'header',
      headerBytes: [],
      headerSize: 0,
      bodyLf: 0,
      boundary: null,
      state: 'preamble',
      regionStart: 0,
      pendingEol: null,
    }
  }

  push(chunk: Uint8Array): void {
    let at = 0
    while (at < chunk.length) {
      const lf = chunk.indexOf(10, at)
      if (lf < 0) {
        this.#hold(chunk.subarray(at))
        return
      }
      const piece = chunk.subarray(at, lf + 1)
      if (this.#carrySize) {
        this.#carry.push(piece)
        this.#emitCarry(true)
      } else this.#segment(piece, true)
      at = lf + 1
    }
  }

  #hold(piece: Uint8Array): void {
    this.#carry.push(piece)
    this.#carrySize += piece.length
    if (this.#carrySize < SEGMENT) return
    const all = concat(this.#carry)
    // keep a trailing CR with its LF so CRLF stays one line break
    const cut = all[all.length - 1] === 13 ? all.length - 1 : all.length
    this.#carry = cut < all.length ? [all.subarray(cut)] : []
    this.#carrySize = all.length - cut
    this.#segment(all.subarray(0, cut), false)
  }

  #emitCarry(terminated: boolean): void {
    const all = concat(this.#carry)
    this.#carry = []
    this.#carrySize = 0
    this.#segment(all, terminated)
  }

  /** Ends the input; returns the root. */
  end(): Node {
    if (this.#carrySize) this.#emitCarry(false)
    for (let i = this.#frames.length - 1; i >= 0; i--)
      this.#close(this.#frames[i] as Frame, this.#offset, this.#lf, false)
    this.#frames.length = 0
    return this.root
  }

  #segment(seg: Uint8Array, terminated: boolean): void {
    const start = this.#offset
    const first = this.#lineStart
    const eol = terminated ? (seg.length > 1 && seg[seg.length - 2] === 13 ? 2 : 1) : 0
    const boundary = first && seg[0] === 45 && seg[1] === 45 && this.#boundary(seg, start)
    if (!boundary) this.#content(seg, eol, first, start)
    this.#offset += seg.length
    this.#lineStart = terminated
    if (terminated) {
      this.#lf++
      this.#prevEol = eol
    }
  }

  /**
   * True when the line is a boundary of an open multipart. Boundaries match as a prefix, as deployed parsers do; when
   * several match, the longest wins, then the innermost.
   */
  #boundary(seg: Uint8Array, start: number): boolean {
    let i = -1
    for (let j = this.#frames.length - 1; j >= 0; j--) {
      const f = this.#frames[j] as Frame
      if (!f.boundary || f.phase !== 'body' || f.state === 'epilogue' || !startsWith(seg, f.boundary)) continue
      if (i < 0 || f.boundary.length > ((this.#frames[i] as Frame).boundary as Uint8Array).length) i = j
    }
    if (i < 0) return false
    const f = this.#frames[i] as Frame
    const boundary = f.boundary as Uint8Array
    this.#closeTo(i, start)
    const b = boundary.length
    f.regionStart = start + seg.length
    if (seg[b] === 45 && seg[b + 1] === 45) {
      f.state = 'epilogue'
      return true
    }
    f.state = 'parts'
    const parent = f.node
    if (this.#parts >= this.#limits.maxParts) {
      parent.problems.add('part-limit')
      return true
    }
    this.#parts++
    const child = newNode(
      `${parent.section ? `${parent.section}.` : ''}${parent.children.length + 1}`,
      parent.depth + 1,
      start + seg.length,
    )
    if (parent.digest) child.mediaType = 'message/rfc822'
    parent.children.push(child)
    this.#frames.push(this.#frame(child))
    return true
  }

  /**
   * Closes the parts above frame `i` at a boundary line starting at `start`. The line break before it belongs to the
   * boundary (RFC 2046 §5.1.1) and leaves the header or body of the deepest part holding it. The enclosing parts lose
   * it too when it was that part's body text; otherwise (an unterminated or empty part) they keep it, as Dovecot does.
   */
  #closeTo(i: number, start: number): void {
    const last = this.#frames.length - 1
    const end = start - this.#prevEol
    let owner = last
    while (owner > i && (this.#frames[owner] as Frame).node.header.start > end) owner--
    const o = this.#frames[owner] as Frame
    const afterBoundary = o.node.kind === 'multipart' && o.state !== 'preamble' && end < o.regionStart
    const inBody = o.phase === 'body' && end >= o.node.body.start && !afterBoundary
    for (let j = last; j > i; j--) {
      const trim = j >= owner ? !afterBoundary : inBody
      this.#close(this.#frames[j] as Frame, trim ? end : start, this.#lf - (trim ? 1 : 0), trim)
    }
    this.#frames.length = i + 1
  }

  #content(seg: Uint8Array, eol: number, first: boolean, start: number): void {
    const f = this.#frames[this.#frames.length - 1] as Frame
    if (f.phase === 'header') {
      if (first && eol === seg.length) {
        this.#headerDone(f, start + seg.length, this.#lf + 1)
        return
      }
      if (f.headerSize + seg.length > this.#limits.maxHeaderBytes) f.node.problems.add('header-limit')
      else {
        f.headerBytes.push(seg.slice())
        f.headerSize += seg.length
      }
      return
    }
    if (f.node.kind !== 'leaf' || !this.#sink) return
    if (f.pendingEol) this.#sink.body(f.node, f.pendingEol)
    this.#sink.body(f.node, seg.subarray(0, seg.length - eol))
    f.pendingEol = eol ? seg.subarray(seg.length - eol) : null
  }

  /** the header ends at `bodyStart`; decides what the body is and opens an embedded message unless `closing` */
  #headerDone(f: Frame, bodyStart: number, bodyLf: number, closing = false): void {
    const node = f.node
    f.phase = 'body'
    node.header.end = bodyStart
    node.body = { start: bodyStart, end: bodyStart }
    f.bodyLf = bodyLf
    const isRoot = node === this.root
    const isMessage = isRoot || f.embedded
    const limits = this.#limits
    const keep = isMessage ? MESSAGE_FIELDS : PART_FIELDS
    // the root header drives the envelope, the search text and the thread keys: only `maxHeaderBytes` bounds it
    const fits = isRoot || this.#headerKept + f.headerSize <= limits.maxHeaderTotal
    const room = isRoot
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.min(limits.maxFields, limits.maxFieldsTotal - this.#fieldsKept))
    const parsed = parseHeader(concat(f.headerBytes), fits ? room : 0, keep)
    f.headerBytes = []
    if (parsed.junk) node.problems.add('bad-header')
    const hasMime = !isMessage || first(parsed.fields, 'mime-version') || first(parsed.fields, 'content-type')
    const mimeOf = (fields: readonly HeaderField[]) =>
      hasMime ? [...fields] : fields.filter((h) => !/^content-/i.test(h.name))
    // the structure comes from the whole fields: what the index keeps of them may be cut or dropped below
    const mime = mimeOf(parsed.fields)
    const ct = first(mime, 'content-type')
    const disposition = first(mime, 'content-disposition')
    const cte = first(mime, 'content-transfer-encoding')
    if (disposition) {
      const value = parseStructured(disposition.value, false)
      if (value.type) node.disposition = value
    }
    if (ct) {
      node.contentType = parseStructured(ct.value, true)
      const { type, subtype } = node.contentType
      if (type && subtype) node.mediaType = `${type}/${subtype}`.toLowerCase()
      else {
        // RFC 2045 §5.2: an invalid Content-Type means text/plain; Dovecot reads a bare `multipart` as octets
        node.mediaType =
          type.toLowerCase() === 'multipart' && subtype === null ? 'application/octet-stream' : 'text/plain'
        node.problems.add('bad-header')
      }
    }
    if (cte) node.encoding = stripComments(cte.value).trim().toLowerCase() || '7bit'
    const { fields, partial } = isRoot
      ? { fields: parsed.fields, partial: new Map<string, number>() }
      : this.#keep(node, parsed.fields, keep, fits, room)
    if (isRoot) {
      this.#headerKept += f.headerSize
      this.#fieldsKept += fields.length
    }
    node.fields = [...fields]
    node.mimeFields = mimeOf(fields)
    if (parsed.dropped) node.headersTruncated = true
    // a cut or dropped field keeps the parameters the index reads, and every value is bounded
    const ctCap = partial.get('content-type')
    if (ctCap && node.contentType) {
      node.contentType = reduced(node.contentType, ctCap)
      const [mediaType, mediaSubtype] = node.mediaType.split('/') as [string, string]
      node.mediaType = `${mediaType.slice(0, ctCap)}/${mediaSubtype.slice(0, ctCap)}`
    }
    const dispositionCap = partial.get('content-disposition')
    if (dispositionCap && node.disposition) node.disposition = reduced(node.disposition, dispositionCap)
    node.encoding = node.encoding.slice(0, partial.get('content-transfer-encoding'))
    const [type, subtype] = node.mediaType.split('/') as [string, string]
    if (f.embedded && type !== 'multipart') node.section = `${node.section}.1`
    const nested = type === 'multipart' || node.mediaType === 'message/rfc822' || node.mediaType === 'message/global'
    if (nested && node.depth >= this.#limits.maxDepth) {
      node.problems.add('depth-limit')
      return
    }
    if (type === 'multipart') {
      node.kind = 'multipart'
      node.digest = subtype === 'digest'
      const boundary = paramValue((node.contentType as ParsedValue).params, 'boundary')
      if (boundary) f.boundary = asciiBytes(`--${boundary}`)
      else node.problems.add('missing-boundary')
    } else if (nested) {
      // Dovecot parses an encapsulated message whatever its Content-Transfer-Encoding says (RFC 2046 §5.2.1 allows only
      // identity encodings); the encoded text then reads as a header-less message
      node.kind = 'message'
      const inner = newNode(partNumber(node), node.depth + 1, bodyStart)
      node.message = inner
      this.#parts++
      if (closing) this.#close(this.#frame(inner, true), bodyStart, bodyLf, false)
      else this.#frames.push(this.#frame(inner, true))
    }
  }

  /**
   * The fields a part's index entry keeps, charged to the message's budget. The first field of each `keep` name comes
   * ahead of the others and is cut to `KEPT_VALUE`; it draws on the budget and the field caps, and past them on a reserve
   * of the same size, so a part over the budget still keeps its structure fields while the reserve lasts. Returns the
   * kept fields and, for each structure field cut or dropped, how much of its parsed value the part keeps.
   */
  #keep(
    node: Node,
    all: readonly HeaderField[],
    keep: ReadonlySet<string>,
    fits: boolean,
    room: number,
  ): { fields: HeaderField[]; partial: Map<string, number> } {
    const { maxHeaderTotal, maxFields, maxFieldsTotal } = this.#limits
    const taken = new Set<string>()
    const kept = all.map((field) => {
      const lower = field.name.toLowerCase()
      const priority = keep.has(lower) && !taken.has(lower)
      if (priority) taken.add(lower)
      if (!priority || field.raw.length <= KEPT_VALUE)
        return { field, lower, size: field.name.length + 1 + field.raw.length, priority }
      const cut = { name: field.name, raw: field.raw.slice(0, KEPT_VALUE), value: field.value.slice(0, KEPT_VALUE) }
      const value =
        lower === 'content-type' ? node.contentType : lower === 'content-disposition' ? node.disposition : null
      const structure = value ? octets(reduced(value, KEPT_VALUE)) : 0
      return { field: cut, lower, size: field.name.length + 1 + KEPT_VALUE + structure, priority }
    })
    let others = room
    let reserved = Math.max(0, Math.min(maxFields, 2 * maxFieldsTotal - this.#fieldsKept))
    const admitted = new Set<number>()
    for (const [i, k] of kept.entries()) {
      if (!k.priority || reserved === 0 || this.#headerKept + k.size > 2 * maxHeaderTotal) continue
      admitted.add(i)
      reserved--
      others--
      this.#headerKept += k.size
    }
    // a header over the budget keeps only its structure fields
    for (const [i, k] of kept.entries()) {
      if (k.priority || !fits || others <= 0) continue
      admitted.add(i)
      others--
      this.#headerKept += k.size
    }
    this.#fieldsKept += admitted.size
    const fields: HeaderField[] = []
    const partial = new Map<string, number>()
    for (const [i, k] of kept.entries()) {
      if (admitted.has(i)) fields.push(k.field)
      if (admitted.has(i) && k.field === all[i]) continue
      node.headersTruncated = true
      if (!k.priority) continue
      partial.set(k.lower, admitted.has(i) ? KEPT_VALUE : STRUCTURE_PARAM)
      if (admitted.has(i)) continue
      // a dropped field's structure stays with the part, and costs what it keeps
      const value =
        k.lower === 'content-type' ? node.contentType : k.lower === 'content-disposition' ? node.disposition : null
      if (value) this.#headerKept += octets(reduced(value, STRUCTURE_PARAM))
    }
    return { fields, partial }
  }

  /** closes a part at `end` (`endLf` LFs before it); `trimmed`: a boundary took the line break before `end` */
  #close(f: Frame, end: number, endLf: number, trimmed: boolean): void {
    const node = f.node
    if (f.phase === 'header') this.#headerDone(f, Math.max(node.header.start, end), endLf, true)
    if (end < node.body.start) {
      node.header.end = Math.max(node.header.start, end)
      node.body = { start: node.header.end, end: node.header.end }
    } else {
      node.body.end = end
      node.lines = endLf - f.bodyLf
    }
    if (f.pendingEol && !trimmed && node.kind === 'leaf') this.#sink?.body(node, f.pendingEol)
    if (node.kind === 'multipart') {
      if (!node.children.length) {
        node.problems.add('missing-boundary')
        const empty = newNode(`${node.section ? `${node.section}.` : ''}1`, node.depth + 1, node.body.end)
        empty.problems.add('missing-boundary')
        node.children.push(empty)
      } else if (f.state !== 'epilogue') node.problems.add('truncated')
    }
    this.#sink?.end(node)
  }
}
