import type { BodyStreamOptions, Cancellable } from '#core'
import { Spool } from '#core/spool'
import { type MimeTree, messageIndexer } from '@haraka/message-index'
import type { MimeBody } from './hooks.ts'
import { type HeaderChange, Headers } from './headers.ts'

const CR = 0x0d
const LF = 0x0a
const DOT = 0x2e
const NUL = 0x00
/** v3 `headers.max_lines` × a generous line: a header block longer than this is treated as body. */
const MAX_HEADER_BYTES = 1 << 20

const ENDING_DOT_LF = Buffer.from('.\r\n')
const ENDING_DOT_CRLF = Buffer.from('\r\n.\r\n')
const ENDING_DOT_UNIX = Buffer.from('.\n')
const ENDING_DOT_UNIX_NL = Buffer.from('\n.\n')
const SINGLE_CR = Buffer.from('\r')
const NL_CRLF = Buffer.from('\r\n')
const NL_UNIX = Buffer.from('\n')

/**
 * Bytes of message bodies held in memory by all SMTP sessions of one process. A body that cannot take more moves to
 * its spool file; with spooling off (`spool_after = -1`) its transaction is answered 452 at end of data. Without it,
 * concurrent DATA of maximum-size messages exhausts the process memory.
 */
export class BodyBudget {
  readonly max: number
  #used = 0

  /** `max` 0: no limit. */
  constructor(max: number) {
    this.max = max
  }

  get used(): number {
    return this.#used
  }

  take(n: number): boolean {
    if (this.max > 0 && this.#used + n > this.max) return false
    this.#used += n
    return true
  }

  release(n: number): void {
    this.#used -= n
  }
}

/** Where bodies go once they are too big for memory (v3 connection.ini `spool_after`, `spool_dir`). */
export interface SpoolSettings {
  /** Bytes kept in memory before the body moves to a spool file; negative: never. */
  readonly after: number
  readonly dir: string
}

const NEVER: SpoolSettings = { after: -1, dir: '' }

/**
 * The message during and after DATA (00 §3.2.3): the chunks the engine handed over, kept as received (dot-unstuffed,
 * CRLF), headers parsed once when the blank line arrives. Past `spool.after` bytes, or when the process budget is
 * full, the bytes move to an encrypted spool file (`Spool`). Every `stream()` is an independent reader.
 */
export class MessageBody implements MimeBody {
  readonly #chunks: Buffer[] = []
  #size = 0
  #complete = false
  /** Offset of the first body byte, after the blank line; 0 until the header block is parsed. */
  #bodyStart = 0
  #parsed = false
  /** Linear scan state for the header/body blank line (`\r+\n`, including sSMTP/PHP 8 `\r\r\n`, v3 #3649). */
  #lineBegin = 0
  #lineOnlyCr = true
  #lineCrCount = 0
  #headers: Headers | null = null
  #tree: Promise<MimeTree> | null = null
  readonly #onChange: ((change: HeaderChange) => void) | undefined
  readonly #settings: SpoolSettings
  readonly #budget: BodyBudget | null
  /** Bytes counted in `#budget`. */
  #held = 0
  #spool: Spool | null = null
  /** Spooled: the chunks of the first MiB until the header block is parsed, then the raw header block. */
  #head: Buffer[] = []

  constructor(
    onChange?: (change: HeaderChange) => void,
    spool: SpoolSettings = NEVER,
    budget: BodyBudget | null = null,
  ) {
    this.#onChange = onChange
    this.#settings = spool
    this.#budget = budget
  }

  get size(): number {
    return this.#size
  }

  get complete(): boolean {
    return this.#complete
  }

  /** The spool file the body moved to; null while it is in memory. */
  get spool(): Spool | null {
    return this.#spool
  }

  get spooled(): boolean {
    return this.#spool !== null
  }

  /** The spool's write error: the message is incomplete and the transaction must fail. */
  get failed(): Error | null {
    return this.#spool?.error ?? null
  }

  get headers(): Headers {
    this.#headers ??= new Headers([], this.#onChange)
    return this.#headers
  }

  /** True once the header block has been parsed. */
  get headersParsed(): boolean {
    return this.#parsed
  }

  /** False when the process budget is full and spooling is off: the transaction ends with 452. */
  push(chunk: Uint8Array): boolean {
    if (chunk.length === 0) return true
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const before = this.#size
    if (this.#spool === null) {
      const spill = this.#settings.after >= 0
      if (spill && before + buf.length > this.#settings.after) this.#spill()
      else if (this.#budget !== null && !this.#budget.take(buf.length)) {
        if (!spill) return false
        this.#spill()
      } else {
        this.#held += buf.length
        this.#chunks.push(buf)
      }
    }
    if (this.#spool !== null) {
      this.#spool.write(buf)
      if (!this.#parsed && before < MAX_HEADER_BYTES) this.#head.push(buf)
    }
    this.#size += buf.length
    if (!this.#parsed && before < MAX_HEADER_BYTES) this.#findSeparator(before, buf)
    return true
  }

  /** Marks the body complete; resolves once a spool has every byte on disk (else see `failed`). */
  end(): Promise<void> {
    this.#complete = true
    if (!this.#parsed) this.#parseAtEnd()
    return this.#spool?.end().catch(() => undefined) ?? Promise.resolve()
  }

  /** Releases the memory budget and closes the spool file (end of the transaction). */
  async dispose(): Promise<void> {
    this.#budget?.release(this.#held)
    this.#held = 0
    await this.#spool?.close()
  }

  #spill(): void {
    this.#spool = new Spool(this.#settings.dir)
    for (const c of this.#chunks) this.#spool.write(c)
    this.#head = this.#parsed
      ? [Buffer.concat([...this.#range(0, this.#bodyStart)])]
      : [...this.#range(0, Math.min(this.#size, MAX_HEADER_BYTES))]
    this.#chunks.length = 0
    this.#budget?.release(this.#held)
    this.#held = 0
  }

  /**
   * Scans the new chunk in linear time for a blank line (`\r+\n`: `\r\n`, or `\r\r\n` from sSMTP / PHP 8 mail(),
   * v3 #3649), keeping state across chunk boundaries without copying. Lines are found with `indexOf`; only the leading
   * CRs of each line are looked at.
   */
  #findSeparator(from: number, chunk: Buffer): void {
    const limit = Math.min(chunk.length, MAX_HEADER_BYTES - from)
    for (let start = 0; start < limit; ) {
      const nl = chunk.indexOf(LF, start)
      const end = nl < 0 || nl >= limit ? limit : nl
      for (let i = start; this.#lineOnlyCr && i < end; i++) {
        if (chunk[i] === CR) this.#lineCrCount++
        else this.#lineOnlyCr = false
      }
      if (end === limit) return
      if (this.#lineOnlyCr && this.#lineCrCount >= 1) {
        this.#parseHeaders(this.#lineBegin, from + nl + 1)
        return
      }
      this.#lineBegin = from + nl + 1
      this.#lineOnlyCr = true
      this.#lineCrCount = 0
      start = nl + 1
    }
  }

  /**
   * No blank line: a short message is all header block; past the 1 MiB head limit the header block is the complete
   * lines of that first MiB and the rest is body (v3 transaction.end_data also split a separator-less message).
   */
  #parseAtEnd(): void {
    if (this.#size <= MAX_HEADER_BYTES) {
      this.#parseHeaders(this.#size, this.#size)
      return
    }
    const head = this.#headBytes(MAX_HEADER_BYTES)
    const end = head.lastIndexOf(LF) + 1
    this.#parseHeaders(end, end)
  }

  #parseHeaders(end: number, bodyStart: number): void {
    this.#bodyStart = bodyStart
    this.#parsed = true
    const head = this.#headBytes(bodyStart)
    this.#headers = Headers.parse(head.subarray(0, end), this.#onChange)
    if (this.#spool !== null) this.#head = [Buffer.from(head)]
  }

  /** The first `n` bytes as received; `n` is within the header limit. */
  #headBytes(n: number): Buffer {
    if (this.#spool === null) return this.#slice(0, n)
    const head = this.#head.length === 1 ? (this.#head[0] as Buffer) : Buffer.concat(this.#head)
    return head.subarray(0, n)
  }

  #slice(start: number, end: number): Buffer {
    if (this.#chunks.length === 1) return (this.#chunks[0] as Buffer).subarray(start, end)
    const all = Buffer.concat(this.#chunks, this.#size)
    this.#chunks.length = 0
    this.#chunks.push(all)
    return all.subarray(start, end)
  }

  /** The raw bytes in `[start, end)` as received. */
  *#range(start: number, end: number): Generator<Buffer> {
    let pos = 0
    for (const c of this.#chunks) {
      const cEnd = pos + c.length
      if (cEnd > start && pos < end) yield c.subarray(Math.max(0, start - pos), Math.min(c.length, end - pos))
      pos = cEnd
      if (pos >= end) return
    }
  }

  /** Where a reader with `opts` starts in the raw bytes, and the rendered header block it reads first. */
  #plan(opts: BodyStreamOptions): { readonly head: Buffer | null; readonly start: number } {
    if (opts.edited === false) return { head: null, start: opts.skipHeaders ? this.#bodyStart : 0 }
    return { head: opts.skipHeaders ? null : Buffer.from(this.headers.render()), start: this.#bodyStart }
  }

  *#parts(opts: BodyStreamOptions): Generator<Buffer> {
    const { head, start } = this.#plan(opts)
    if (head !== null) yield head
    yield* this.#range(start, this.#size)
  }

  async *#spooledParts(spool: Spool, opts: BodyStreamOptions): AsyncGenerator<Buffer> {
    const { head, start } = this.#plan(opts)
    if (head !== null) yield head
    yield* spool.read(start, this.#size)
  }

  stream(opts: BodyStreamOptions = {}): ReadableStream<Uint8Array> {
    if (this.#spool !== null) return pullFrom(transformAsync(this.#spooledParts(this.#spool, opts), opts))
    const parts = transform(this.#parts(opts), opts)
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = parts.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
    })
  }

  async bytes(opts: BodyStreamOptions = {}, signal?: Cancellable): Promise<Uint8Array> {
    signal?.throwIfAborted()
    const bufs: Buffer[] = []
    let total = 0
    if (this.#spool !== null) {
      for await (const b of transformAsync(this.#spooledParts(this.#spool, opts), opts)) {
        signal?.throwIfAborted()
        bufs.push(b)
        total += b.length
      }
      return Buffer.concat(bufs, total)
    }
    // Fast path: raw single-chunk body with no transforms and no header re-rendering.
    if (
      opts.edited === false &&
      opts.lineEndings !== 'lf' &&
      !opts.dotStuffed &&
      !opts.endingDot &&
      this.#chunks.length === 1
    ) {
      const c = this.#chunks[0] as Buffer
      return opts.skipHeaders ? c.subarray(this.#bodyStart) : c
    }
    for (const b of transform(this.#parts(opts), opts)) {
      bufs.push(b)
      total += b.length
    }
    if (bufs.length === 0) return Buffer.alloc(0)
    if (bufs.length === 1) return bufs[0] as Buffer
    return Buffer.concat(bufs, total)
  }

  /** The replacement is in memory already (milter SMFIR_REPLBODY): the body leaves its spool. */
  replaceBody(bytes: Uint8Array): void {
    const head = this.#headBytes(this.#bodyStart)
    const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const all = Buffer.concat([head, body], head.length + body.length)
    void this.#spool?.close()
    this.#spool = null
    this.#head = []
    this.#chunks.length = 0
    this.#chunks.push(all)
    this.#size = all.length
    this.#tree = null
    this.#budget?.release(this.#held)
    // the replacement is in memory already: one over the budget cannot be refused, only left uncounted
    this.#held = this.#budget?.take(all.length) ? all.length : 0
  }

  /** An empty body with this one's spool settings and memory budget, to write a rewrite of this message into. */
  successor(): MessageBody {
    return new MessageBody(undefined, this.#settings, this.#budget)
  }

  /**
   * Takes the bytes of `next`, a complete rewrite of this message with the same header block (`successor`); this body
   * keeps its parsed, possibly edited, headers.
   */
  adopt(next: MessageBody): void {
    void this.#spool?.close()
    this.#budget?.release(this.#held)
    this.#chunks.length = 0
    for (const c of next.#chunks) this.#chunks.push(c)
    this.#spool = next.#spool
    this.#head = next.#head
    this.#held = next.#held
    this.#size = next.#size
    this.#tree = null
    next.#chunks.length = 0
    next.#spool = null
    next.#held = 0
  }

  mime(signal?: Cancellable): Promise<MimeTree> {
    this.#tree ??= messageIndexer.tree(
      (range) => {
        if (this.#spool !== null) return this.#spool.stream(range.start, range.end)
        const it = this.#range(range.start, range.end)
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = it.next()
            if (next.done) controller.close()
            else controller.enqueue(next.value)
          },
        })
      },
      this.#size,
      signal,
    )
    return this.#tree
  }
}

function pullFrom(parts: AsyncIterator<Buffer>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await parts.next()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    async cancel() {
      await parts.return?.()
    },
  })
}

/** Line-ending conversion, dot-stuffing and the end dot, across chunk boundaries. */
class Transform {
  readonly #lf: boolean
  readonly #stuff: boolean
  readonly #endingDot: boolean
  #last = LF
  #lineStart = true
  #pendingCr = false

  constructor(opts: BodyStreamOptions) {
    this.#lf = opts.lineEndings === 'lf'
    this.#stuff = opts.dotStuffed === true
    this.#endingDot = opts.endingDot === true
  }

  /** The bytes of `p` as output; empty when it ends in a held CR. */
  push(p: Buffer): Buffer {
    const len = p.length
    if (!this.#lf && !this.#stuff) {
      this.#last = p[len - 1] as number
      return p
    }
    const lf = this.#lf
    const stuff = this.#stuff
    let lineStart = this.#lineStart
    let pendingCr = this.#pendingCr
    // Worst case: every byte is a bare LF (expanded to CRLF) or leading dot (doubled) + 1 carried CR.
    const out = Buffer.allocUnsafe(len * 2 + 1)
    let w = 0
    for (let i = 0; i < len; i++) {
      const b = p[i] as number
      if (pendingCr) {
        pendingCr = false
        if (b === LF) {
          if (!lf) out[w++] = CR
          out[w++] = LF
          lineStart = true
          continue
        }
        // RFC 5321 §2.3.8: a peer may end a line at a bare CR, so on the wire it ends one, and a dot after it is stuffed
        if (stuff) {
          if (!lf) out[w++] = CR
          out[w++] = LF
          lineStart = true
        } else {
          out[w++] = CR
          lineStart = false
        }
      }
      if (b === CR) {
        pendingCr = true
        continue
      }
      if (b === LF) {
        if (!lf) out[w++] = CR
        out[w++] = LF
        lineStart = true
        continue
      }
      // A next hop that drops NULs would read <NUL>.<CRLF> as the end of DATA; one that does not drops the added dot
      if (lineStart && (b === DOT || b === NUL) && stuff) out[w++] = DOT
      lineStart = false
      out[w++] = b
    }
    this.#lineStart = lineStart
    this.#pendingCr = pendingCr
    return out.subarray(0, w)
  }

  /** What follows the last part: a held CR, the end dot. */
  *end(): Generator<Buffer> {
    if (!this.#lf && !this.#stuff) {
      if (this.#endingDot) yield this.#last === LF ? ENDING_DOT_LF : ENDING_DOT_CRLF
      return
    }
    const lf = this.#lf
    if (this.#pendingCr) {
      this.#lineStart = this.#stuff
      yield this.#stuff ? (lf ? NL_UNIX : NL_CRLF) : SINGLE_CR
    }
    if (this.#endingDot) {
      if (lf) yield this.#lineStart ? ENDING_DOT_UNIX : ENDING_DOT_UNIX_NL
      else yield this.#lineStart ? ENDING_DOT_LF : ENDING_DOT_CRLF
    }
  }
}

function* transform(parts: Iterable<Buffer>, opts: BodyStreamOptions): Generator<Buffer> {
  const t = new Transform(opts)
  for (const p of parts) {
    if (p.length === 0) continue
    const out = t.push(p)
    if (out.length > 0) yield out
  }
  yield* t.end()
}

async function* transformAsync(parts: AsyncIterable<Buffer>, opts: BodyStreamOptions): AsyncGenerator<Buffer> {
  const t = new Transform(opts)
  for await (const p of parts) {
    if (p.length === 0) continue
    const out = t.push(p)
    if (out.length > 0) yield out
  }
  yield* t.end()
}
