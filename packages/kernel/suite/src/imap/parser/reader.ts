import type { CommandFrame, LiteralData, SequenceRange, SequenceSet } from '../ast.ts'
import type { ResponseCode } from '../responses.ts'

/** Bounds on one command (08 §7); input past them is a BAD, never a deep recursion or a big allocation. */
export interface ParserLimits {
  readonly maxNesting: number
  readonly maxSequenceRanges: number
  readonly maxSearchKeys: number
}

export const defaultParserLimits: ParserLimits = { maxNesting: 32, maxSequenceRanges: 10_000, maxSearchKeys: 1000 }

/** Thrown inside the parser only; `parse` turns it into a `ParseError`. */
export class Fail extends Error {
  readonly code: ResponseCode | undefined
  constructor(reason: string, code?: ResponseCode) {
    super(reason)
    this.code = code
  }
}

const SP = 0x20
const DQUOTE = 0x22
const BACKSLASH = 0x5c
const MAX_U32 = 0xffff_ffff
const MAX_63 = 2n ** 63n - 1n

/** RFC 9051 atom-specials: ( ) { SP CTL % * " \ ] */
const ATOM = new Uint8Array(256)
for (let c = 0x21; c < 0x7f; c++) ATOM[c] = 1
for (const c of '(){%*"\\]') ATOM[c.charCodeAt(0)] = 0
/** ASTRING-CHAR = ATOM-CHAR / "]" */
const ASTRING = ATOM.slice()
ASTRING[0x5d] = 1
/** list-char = ATOM-CHAR / list-wildcards / resp-specials */
const LIST = ASTRING.slice()
LIST[0x25] = 1
LIST[0x2a] = 1

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** UTF-8 when valid, else one character per octet, so no input byte is lost. */
export function text(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  } catch {
    return latin1(bytes)
  }
}

export function latin1(bytes: Uint8Array): string {
  if (bytes instanceof Buffer) return bytes.toString('latin1')
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1')
}

export function isUtf8(bytes: Uint8Array): boolean {
  try {
    utf8.decode(bytes)
    return true
  } catch {
    return false
  }
}

/**
 * A cursor over one command frame: line pieces with a literal after each but the last. A literal sits where its
 * `{n}` marker ends a line piece. Every reader method either consumes what it names or throws `Fail`.
 */
export class Reader {
  readonly #frame: CommandFrame
  readonly limits: ParserLimits
  #li = 0
  #line: Uint8Array
  pos = 0
  #depth = 0

  constructor(frame: CommandFrame, limits: ParserLimits) {
    this.#frame = frame
    this.limits = limits
    this.#line = frame.lines[0] ?? new Uint8Array(0)
  }

  /** The byte at the cursor, or -1 at the end of a line piece. */
  peek(offset = 0): number {
    return this.#line[this.pos + offset] ?? -1
  }

  /** At the end of the whole command. */
  get done(): boolean {
    return this.pos >= this.#line.length && this.#li >= this.#frame.lines.length - 1
  }

  end(): void {
    if (!this.done) throw new Fail('Unexpected extra arguments')
  }

  sp(): void {
    if (this.peek() !== SP) throw new Fail(this.done ? 'Missing argument' : 'Expected a space')
    this.pos++
  }

  /** Consumes one space if present. */
  maybeSp(): boolean {
    if (this.peek() !== SP) return false
    this.pos++
    return true
  }

  char(c: string): void {
    if (!this.maybe(c)) throw new Fail(`Expected "${c}"`)
  }

  maybe(c: string): boolean {
    if (this.peek() !== c.charCodeAt(0)) return false
    this.pos++
    return true
  }

  /** Bounded nesting for parenthesised lists (08 §7). */
  enter(): void {
    if (++this.#depth > this.limits.maxNesting) throw new Fail('Too deeply nested')
  }

  leave(): void {
    this.#depth--
  }

  /** `(` x *(SP x) `)`; `empty` allows `()`. */
  list<T>(item: () => T, empty = false): T[] {
    this.char('(')
    this.enter()
    const out: T[] = []
    if (!(empty && this.peek() === 0x29)) {
      do out.push(item())
      while (this.maybeSp())
    }
    this.char(')')
    this.leave()
    return out
  }

  #run(table: Uint8Array): Uint8Array {
    const start = this.pos
    while (table[this.peek()] === 1) this.pos++
    return this.#line.subarray(start, this.pos)
  }

  sliceLatin1(start: number, end: number): string {
    const line = this.#line
    if (line instanceof Buffer) return line.toString('latin1', start, end)
    return Buffer.from(line.buffer, line.byteOffset + start, end - start).toString('latin1')
  }

  atom(): string {
    const start = this.pos
    while (ATOM[this.peek()] === 1) this.pos++
    if (start === this.pos) throw new Fail(this.done ? 'Missing argument' : 'Expected an atom')
    return this.sliceLatin1(start, this.pos)
  }

  /** An atom, upper-cased: command names, keywords, options. */
  word(): string {
    return this.atom().toUpperCase()
  }

  /** A keyword made of letters, digits, `.`, `-`, `=`; stops at `[`, `<` and atom-specials. */
  name(): string {
    const start = this.pos
    for (
      let c = this.peek();
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2e ||
      c === 0x2d ||
      c === 0x3d ||
      c === 0x5f;
      c = this.peek()
    )
      this.pos++
    if (start === this.pos) throw new Fail(this.done ? 'Missing argument' : 'Expected a keyword')
    return this.sliceLatin1(start, this.pos).toUpperCase()
  }

  /** The literal whose `{n}` / `~{n}` marker starts at the cursor, if one does. */
  #literalAt(binary: boolean): LiteralData | null {
    const c = this.peek()
    const start = this.pos + (c === 0x7e ? 1 : 0)
    if (c !== 0x7b && !(c === 0x7e && this.peek(1) === 0x7b)) return null
    if (c === 0x7e && !binary) throw new Fail('literal8 not allowed here')
    if (!/^\{\d+\+?\}$/.test(latin1(this.#line.subarray(start))) || this.#li >= this.#frame.literals.length)
      throw new Fail('Invalid literal')
    const literal = this.#frame.literals[this.#li] as LiteralData
    this.#li++
    this.#line = this.#frame.lines[this.#li] as Uint8Array
    this.pos = 0
    return literal
  }

  /**
   * A literal or literal8 holding a whole message (APPEND); may be streamed. A plain literal is *CHAR8, so NUL needs
   * literal8 (RFC 9051 §9, RFC 3516); a streamed one is checked by whoever reads the stream.
   */
  literal(binary: boolean): LiteralData {
    const literal = this.#literalAt(binary)
    if (!literal) throw new Fail('Expected a literal')
    if (literal.kind === 'buffered' && !literal.binary && literal.bytes.includes(0)) throw new Fail('NUL in literal')
    return literal
  }

  /** string = quoted / literal (RFC 9051), or literal8 where `binary` allows it. */
  stringBytes(binary = false): Uint8Array {
    if (this.peek() === DQUOTE) return this.#quoted()
    const literal = this.#literalAt(binary)
    if (!literal) throw new Fail(this.done ? 'Missing argument' : 'Expected a string')
    if (literal.kind === 'streamed') throw new Fail('Literal too large for this argument')
    if (!literal.binary && literal.bytes.includes(0)) throw new Fail('NUL in literal')
    return literal.bytes
  }

  string(): string {
    return text(this.stringBytes())
  }

  #quoted(): Uint8Array {
    this.pos++
    const out: number[] = []
    for (;;) {
      const c = this.peek()
      if (c === DQUOTE) break
      if (c === -1 || c === 0 || c === 0x0d)
        throw new Fail(c === -1 ? 'Unterminated quoted string' : 'Invalid character in quoted string')
      if (c === BACKSLASH) {
        const next = this.peek(1)
        if (next !== DQUOTE && next !== BACKSLASH) throw new Fail('Invalid escape in quoted string')
        this.pos++
      }
      out.push(this.peek())
      this.pos++
    }
    this.pos++
    const bytes = Uint8Array.from(out)
    // RFC 9051 QUOTED-CHAR allows UTF8-2..4; any other 8-bit octet is invalid
    if (out.some((b) => b > 0x7f) && !isUtf8(bytes)) throw new Fail('Invalid UTF-8 in quoted string')
    return bytes
  }

  /** astring = 1*ASTRING-CHAR / string */
  astringBytes(): Uint8Array {
    const c = this.peek()
    if (c === DQUOTE || c === 0x7b || (c === 0x7e && this.peek(1) === 0x7b)) return this.stringBytes()
    const bytes = this.#run(ASTRING)
    if (!bytes.length) throw new Fail(this.done ? 'Missing argument' : 'Expected a string')
    return bytes
  }

  astring(): string {
    return text(this.astringBytes())
  }

  /** list-mailbox = 1*list-char / string */
  listMailboxBytes(): Uint8Array {
    const c = this.peek()
    if (c === DQUOTE || c === 0x7b) return this.stringBytes()
    const bytes = this.#run(LIST)
    if (!bytes.length) throw new Fail(this.done ? 'Missing argument' : 'Expected a mailbox pattern')
    return bytes
  }

  /** nil = "NIL", case-insensitive; consumed only when it is exactly the next token. */
  nil(): boolean {
    const p = this.pos
    if ((this.peek() | 0x20) !== 0x6e || (this.peek(1) | 0x20) !== 0x69 || (this.peek(2) | 0x20) !== 0x6c) return false
    if (ATOM[this.peek(3)] === 1) return false
    this.pos = p + 3
    return true
  }

  nstring(): string | null {
    return this.nil() ? null : this.string()
  }

  #digits(): string {
    const start = this.pos
    while (this.peek() >= 0x30 && this.peek() <= 0x39) this.pos++
    if (start === this.pos) throw new Fail(this.done ? 'Missing argument' : 'Expected a number')
    return this.sliceLatin1(start, this.pos)
  }

  /** number (32-bit); `nz` = nz-number. */
  number(nz = false): number {
    const d = this.#digits()
    const n = Number(d)
    if (n > MAX_U32 || d.length > 10) throw new Fail('Number out of range')
    if (nz && (n === 0 || d[0] === '0')) throw new Fail('Expected a non-zero number')
    return n
  }

  /** number64, as a JS number: values above 2^53 are refused, being far past any size or offset limit. */
  number64(nz = false): number {
    const d = this.#digits()
    const n = Number(d)
    if (!Number.isSafeInteger(n)) throw new Fail('Number out of range')
    if (nz && (n === 0 || d[0] === '0')) throw new Fail('Expected a non-zero number')
    return n
  }

  /** mod-sequence-value (1..2^63-1), or mod-sequence-valzer with `zero`. */
  modseq(zero = false): bigint {
    const d = this.#digits()
    const n = d.length > 19 ? MAX_63 + 1n : BigInt(d)
    if (n > MAX_63 || (!zero && n === 0n)) throw new Fail('Invalid mod-sequence')
    return n
  }

  /** sequence-set, or `$` (RFC 5182) when `saved` is allowed. */
  sequenceSet(saved = true): SequenceSet {
    if (this.peek() === 0x24) {
      if (!saved) throw new Fail('$ not allowed here')
      this.pos++
      return { type: 'saved' }
    }
    const ranges: SequenceRange[] = []
    do {
      if (ranges.length >= this.limits.maxSequenceRanges) throw new Fail('Too many sequence ranges')
      const a = this.#seqNumber()
      ranges.push([a, this.maybe(':') ? this.#seqNumber() : a])
    } while (this.maybe(','))
    return { type: 'set', ranges }
  }

  #seqNumber(): number | '*' {
    if (this.maybe('*')) return '*'
    return this.number(true)
  }

  /** The rest of the current line piece, raw (for X-UNKNOWN). */
  rest(): Uint8Array {
    const bytes = this.#line.subarray(this.pos)
    this.pos = this.#line.length
    return bytes
  }

  /** Raw argument pieces of an unknown command: line pieces and literals in order. */
  raw(): Uint8Array[] {
    const out: Uint8Array[] = []
    for (;;) {
      const piece = this.rest()
      if (piece.length) out.push(piece)
      if (this.#li >= this.#frame.literals.length) return out
      const literal = this.#frame.literals[this.#li] as LiteralData
      if (literal.kind === 'buffered') out.push(literal.bytes)
      this.#li++
      this.#line = this.#frame.lines[this.#li] as Uint8Array
      this.pos = 0
    }
  }
}
