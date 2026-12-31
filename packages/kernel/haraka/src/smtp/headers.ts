/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { isUtf8 } from 'node:buffer'
import { assertHeaderField, type HeaderEditor, type HeaderField } from '#core'
import { decodeWords } from '@haraka/message-index'

const FOLD = /\r?\n(?=[ \t])/g

/** One edit, for the transaction's change log. `index` is the field's position after an add, before a remove. */
export type HeaderChange =
  | { readonly op: 'add'; readonly index: number; readonly field: HeaderField }
  | { readonly op: 'remove'; readonly index: number; readonly field: HeaderField }

function hasWhitespace(s: string, end: number): boolean {
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) return true
  }
  return false
}

/**
 * The header block, parsed once at the end of headers (00 §3.2.3). Edits keep the live list that output uses; the
 * bytes as received stay in the body. Names match case-insensitively.
 */
export class Headers implements HeaderEditor {
  readonly #fields: HeaderField[]
  readonly #onChange: ((change: HeaderChange) => void) | undefined
  /** Parsed fields of a block that is not UTF-8: the field as received, one latin1 char per byte. */
  #received: Map<HeaderField, HeaderField> | null = null
  /**
   * Lines of the block that are not fields (an mbox `From ` line, a line without a colon), as received with their
   * CRLFs, keyed by the field they came before; `null` is after the last field. Output keeps them as v3 did.
   */
  #unparsed: Map<HeaderField | null, string> | null = null

  constructor(fields: HeaderField[] = [], onChange?: (change: HeaderChange) => void) {
    this.#fields = fields
    this.#onChange = onChange
  }

  /**
   * Parses a header block (without the blank separator line). A block that is not UTF-8 (8-bit legacy charsets,
   * outside RFC 6532) reads with U+FFFD in place of bad bytes, and its fields keep their bytes as received for output:
   * rewriting them would break a DKIM signature over them.
   */
  static parse(block: string | Uint8Array, onChange?: (change: HeaderChange) => void): Headers {
    if (typeof block === 'string') return Headers.#of(splitFields(block), onChange)
    const bytes = Buffer.from(block.buffer, block.byteOffset, block.byteLength)
    if (isUtf8(bytes)) return Headers.#of(splitFields(bytes.toString('utf8')), onChange)
    const split = splitFields(bytes.toString('latin1'))
    const h = Headers.#of(
      { ...split, fields: split.fields.map((f) => ({ name: fromLatin1(f.name), raw: fromLatin1(f.raw) })) },
      onChange,
    )
    h.#received = new Map(split.fields.map((f, i) => [h.#fields[i] as HeaderField, f]))
    return h
  }

  static #of({ fields, unparsed }: SplitBlock, onChange?: (change: HeaderChange) => void): Headers {
    const h = new Headers(fields, onChange)
    if (unparsed.size > 0) h.#unparsed = new Map([...unparsed].map(([i, lines]) => [fields[i] ?? null, lines]))
    return h
  }

  get(name: string): readonly string[] {
    const lower = name.toLowerCase()
    const out: string[] = []
    for (const f of this.#fields) if (f.name.toLowerCase() === lower) out.push(unfold(f.raw))
    return out
  }

  first(name: string): string | undefined {
    const lower = name.toLowerCase()
    for (const f of this.#fields) if (f.name.toLowerCase() === lower) return unfold(f.raw)
    return undefined
  }

  decoded(name: string): readonly string[] {
    return this.get(name).map((v) => decodeWords(v))
  }

  has(name: string): boolean {
    return this.first(name) !== undefined
  }

  fields(): readonly HeaderField[] {
    return this.#fields
  }

  get size(): number {
    let n = 2
    for (const lines of this.#unparsed?.values() ?? []) n += Buffer.byteLength(lines, this.#encoding)
    for (const f of this.#fields) {
      const received = this.#received?.get(f)
      n += received
        ? received.name.length + 1 + received.raw.length + 2
        : Buffer.byteLength(f.name) + 1 + Buffer.byteLength(f.raw) + 2
    }
    return n
  }

  add(name: string, value: string): void {
    assertHeaderField(name, value)
    const field = { name, raw: ` ${value}` }
    this.#fields.push(field)
    this.#moveUnparsed(null, field)
    this.#onChange?.({ op: 'add', index: this.#fields.length - 1, field })
  }

  prepend(name: string, value: string): void {
    assertHeaderField(name, value)
    const field = { name, raw: ` ${value}` }
    this.#fields.unshift(field)
    this.#onChange?.({ op: 'add', index: 0, field })
  }

  insert(index: number, name: string, value: string): void {
    assertHeaderField(name, value)
    const field = { name, raw: ` ${value}` }
    const at = Math.max(0, Math.min(index, this.#fields.length))
    if (at === this.#fields.length) this.#moveUnparsed(null, field)
    this.#fields.splice(at, 0, field)
    this.#onChange?.({ op: 'add', index: at, field })
  }

  remove(name: string, match?: string | RegExp): number {
    const lower = name.toLowerCase()
    let removed = 0
    for (let i = this.#fields.length - 1; i >= 0; i--) {
      const f = this.#fields[i] as HeaderField
      if (f.name.toLowerCase() !== lower) continue
      if (match !== undefined && !(typeof match === 'string' ? unfold(f.raw) === match : match.test(f.raw))) continue
      this.#fields.splice(i, 1)
      this.#moveUnparsed(f, this.#fields[i] ?? null)
      this.#onChange?.({ op: 'remove', index: i, field: f })
      removed++
    }
    return removed
  }

  /**
   * Renames, in place, the fields named `name` whose unfolded value `match` accepts; a field received in another charset
   * keeps its bytes. The change log records each as a remove and an add at its index.
   */
  rename(name: string, to: string, match: (value: string) => boolean): number {
    const lower = name.toLowerCase()
    let renamed = 0
    for (const [i, f] of this.#fields.entries()) {
      if (f.name.toLowerCase() !== lower || !match(unfold(f.raw))) continue
      const field = { name: to, raw: f.raw }
      this.#fields[i] = field
      const received = this.#received?.get(f)
      if (received !== undefined) {
        this.#received?.delete(f)
        this.#received?.set(field, { name: to, raw: received.raw })
      }
      this.#moveUnparsed(f, field)
      this.#onChange?.({ op: 'remove', index: i, field: f })
      this.#onChange?.({ op: 'add', index: i, field })
      renamed++
    }
    return renamed
  }

  replace(next: readonly HeaderField[]): void {
    const old = this.#fields
    const present = new Set(old)
    const kept = new Set<HeaderField>()
    for (const f of next) {
      if (present.has(f)) kept.add(f)
      else assertHeaderField(f.name, f.raw)
    }
    // as `remove` does, a dropped field's unparsed lines go to the field after it
    let following: HeaderField | null = null
    for (let i = old.length - 1; i >= 0; i--) {
      const f = old[i] as HeaderField
      if (kept.has(f)) following = f
      else this.#moveUnparsed(f, following)
    }
    // as `add` does, the first new field after the last kept one takes the lines after the block
    let tail = next.length
    while (tail > 0 && !kept.has(next[tail - 1] as HeaderField)) tail--
    if (tail < next.length) this.#moveUnparsed(null, next[tail] as HeaderField)
    const onChange = this.#onChange
    if (onChange !== undefined) {
      for (let i = old.length - 1; i >= 0; i--) {
        const f = old[i] as HeaderField
        if (!kept.has(f)) onChange({ op: 'remove', index: i, field: f })
      }
      for (const [i, f] of next.entries()) if (!kept.has(f)) onChange({ op: 'add', index: i, field: f })
    }
    old.length = 0
    for (const f of next) old.push(f)
  }

  /** The block as it goes on the wire, with the blank separator line. */
  render(): Buffer {
    const received = this.#received
    const unparsed = this.#unparsed
    if (received === null && unparsed === null) return Buffer.from(`${this.#fields.map(fieldLine).join('')}\r\n`)
    const out: Buffer[] = []
    for (const f of this.#fields) {
      const before = unparsed?.get(f)
      if (before !== undefined) out.push(Buffer.from(before, this.#encoding))
      const r = received?.get(f)
      out.push(r ? Buffer.from(fieldLine(r), 'latin1') : Buffer.from(fieldLine(f)))
    }
    const after = unparsed?.get(null)
    if (after !== undefined) out.push(Buffer.from(after, this.#encoding))
    out.push(CRLF)
    return Buffer.concat(out)
  }

  /** The encoding of the unparsed lines: latin1 keeps the bytes of a block that is not UTF-8. */
  get #encoding(): BufferEncoding {
    return this.#received === null ? 'utf8' : 'latin1'
  }

  #moveUnparsed(from: HeaderField | null, to: HeaderField | null): void {
    const unparsed = this.#unparsed
    const lines = unparsed?.get(from)
    if (unparsed === null || lines === undefined) return
    unparsed.delete(from)
    unparsed.set(to, lines + (unparsed.get(to) ?? ''))
  }
}

const CRLF = Buffer.from('\r\n')

const fieldLine = (f: HeaderField): string =>
  `${f.name}:${f.raw.includes('\n') ? f.raw.replace(/\r?\n/g, '\r\n') : f.raw}\r\n`

const fromLatin1 = (s: string): string => Buffer.from(s, 'latin1').toString('utf8')

interface SplitBlock {
  readonly fields: HeaderField[]
  /** Lines that are not fields, keyed by the index of the field they came before (`fields.length`: after the last). */
  readonly unparsed: Map<number, string>
}

function splitFields(block: string): SplitBlock {
  const fields: HeaderField[] = []
  const unparsed = new Map<number, string>()
  const len = block.length
  let start = 0
  while (start <= len) {
    let end = block.indexOf('\n', start)
    while (end >= 0 && end + 1 < len) {
      const next = block.charCodeAt(end + 1)
      if (next !== 0x20 && next !== 0x09) break
      end = block.indexOf('\n', end + 1)
    }
    const nextStart = end < 0 ? len + 1 : end + 1
    let lineEnd = end < 0 ? len : end
    while (lineEnd > start && block.charCodeAt(lineEnd - 1) === 0x0d) lineEnd--
    const line = start === 0 && lineEnd === len ? block : block.slice(start, lineEnd)
    start = nextStart
    const colon = line.indexOf(':')
    let nameEnd = colon
    while (nameEnd > 0 && (line.charCodeAt(nameEnd - 1) === 0x20 || line.charCodeAt(nameEnd - 1) === 0x09)) nameEnd--
    if (colon <= 0 || nameEnd === 0 || hasWhitespace(line, nameEnd)) {
      if (end < 0 && line === '') continue
      const last = fields[fields.length - 1]
      const c0 = line.charCodeAt(0)
      const pending = unparsed.get(fields.length)
      // A fold continues what it follows: the field, or the unparsed line before it
      if (pending === undefined && last !== undefined && (c0 === 0x20 || c0 === 0x09))
        fields[fields.length - 1] = { ...last, raw: `${last.raw}\r\n${line}` }
      else unparsed.set(fields.length, `${pending ?? ''}${line}\r\n`)
      continue
    }
    fields.push({ name: line.slice(0, nameEnd), raw: line.slice(colon + 1) })
  }
  return { fields, unparsed }
}

/** RFC 5322 §2.2.3 unfolding; the leading space after the colon is dropped. */
export function unfold(raw: string): string {
  const s = raw.includes('\n') ? raw.replace(FOLD, '') : raw
  let start = 0
  while (start < s.length && (s.charCodeAt(start) === 0x20 || s.charCodeAt(start) === 0x09)) start++
  let end = s.length
  while (end > start && (s.charCodeAt(end - 1) === 0x20 || s.charCodeAt(end - 1) === 0x09)) end--
  return start === 0 && end === s.length ? s : s.slice(start, end)
}
