import type { EncoderOptions } from '../responses.ts'
import { encodeMutf7 } from '../parser/mutf7.ts'

const ASTRING = new Uint8Array(256)
for (let c = 0x21; c < 0x7f; c++) ASTRING[c] = 1
for (const c of '(){%*"\\') ASTRING[c.charCodeAt(0)] = 0

const utf8 = new TextEncoder()
const utf8Fatal = new TextDecoder('utf-8', { fatal: true })
const INITIAL_CAPACITY = 512

export type Output = Uint8Array | ReadableStream<Uint8Array>

/** Collects output bytes; a stream ends the current chunk so it is written in place, with backpressure. */
export class Writer {
  readonly opts: EncoderOptions
  readonly #out: Output[] = []
  #buf = new Uint8Array(INITIAL_CAPACITY)
  #len = 0

  constructor(opts: EncoderOptions) {
    this.opts = opts
  }

  #ensure(extra: number): void {
    const need = this.#len + extra
    if (need <= this.#buf.length) return
    let cap = this.#buf.length * 2
    while (cap < need) cap *= 2
    const next = new Uint8Array(cap)
    next.set(this.#buf.subarray(0, this.#len))
    this.#buf = next
  }

  raw(s: string): this {
    const n = s.length
    this.#ensure(n)
    const buf = this.#buf
    let pos = this.#len
    for (let i = 0; i < n; i++) buf[pos++] = s.charCodeAt(i)
    this.#len = pos
    return this
  }

  bytes(b: Uint8Array): this {
    const n = b.length
    this.#ensure(n)
    this.#buf.set(b, this.#len)
    this.#len += n
    return this
  }

  stream(s: ReadableStream<Uint8Array>): this {
    this.#flush()
    this.#out.push(s)
    return this
  }

  #flush(): void {
    if (this.#len) {
      this.#out.push(this.#buf.slice(0, this.#len))
      this.#len = 0
    }
  }

  done(): Output[] {
    this.#flush()
    return this.#out
  }

  /** Text for resp-text and the like: one line; non-ASCII only once UTF-8 is allowed (RFC 9051 §9 `text`). */
  text(s: string): this {
    let line = ''
    for (const ch of s) {
      const c = ch.codePointAt(0) as number
      line += c === 0 || c === 0x0a || c === 0x0d ? ' ' : c > 0x7f && !this.opts.utf8 ? '?' : ch
    }
    return this.bytes(utf8.encode(line))
  }

  /** string = quoted / literal: quoted when it fits, a literal otherwise. */
  string(value: string | Uint8Array): this {
    if (typeof value === 'string') {
      const n = value.length
      if (n <= this.opts.maxQuoted) {
        let escaped = 0
        let asciiQuotable = true
        for (let i = 0; i < n; i++) {
          const c = value.charCodeAt(i)
          if (c === 0 || c === 0x0a || c === 0x0d || c > 0x7f) {
            asciiQuotable = false
            break
          }
          if (c === 0x22 || c === 0x5c) escaped++
        }
        if (asciiQuotable) {
          this.#ensure(n + escaped + 2)
          const buf = this.#buf
          let pos = this.#len
          buf[pos++] = 0x22
          for (let i = 0; i < n; i++) {
            const c = value.charCodeAt(i)
            if (c === 0x22 || c === 0x5c) buf[pos++] = 0x5c
            buf[pos++] = c
          }
          buf[pos++] = 0x22
          this.#len = pos
          return this
        }
      }
      const b = utf8.encode(value)
      return quotable(b, this.opts) ? this.#quoted(b) : this.literal(b, false)
    }
    return quotable(value, this.opts) ? this.#quoted(value) : this.literal(value, false)
  }

  nstring(value: string | Uint8Array | null): this {
    return value === null ? this.raw('NIL') : this.string(value)
  }

  /** astring = atom / string; never the bare atom NIL, which a client could read as nil. */
  astring(value: string): this {
    const n = value.length
    if (n > 0) {
      let atom = true
      for (let i = 0; i < n; i++) {
        const c = value.charCodeAt(i)
        if (c > 0x7f || ASTRING[c] !== 1) {
          atom = false
          break
        }
      }
      if (atom && !(n === 3 && /^nil$/i.test(value))) return this.raw(value)
    }
    return this.string(value)
  }

  /** A mailbox name in this session's form: UTF-8 under UTF8=ACCEPT/IMAP4rev2, modified UTF-7 otherwise. */
  mailbox(name: string): this {
    return this.astring(this.opts.utf8 ? name : encodeMutf7(name))
  }

  #quoted(b: Uint8Array): this {
    let escaped = 0
    for (const c of b) if (c === 0x22 || c === 0x5c) escaped++
    this.#ensure(b.length + escaped + 2)
    const buf = this.#buf
    let pos = this.#len
    buf[pos++] = 0x22
    for (const c of b) {
      if (c === 0x22 || c === 0x5c) buf[pos++] = 0x5c
      buf[pos++] = c
    }
    buf[pos++] = 0x22
    this.#len = pos
    return this
  }

  /** `{n}` CRLF bytes, or literal8 `~{n}`. */
  literal(b: Uint8Array, binary: boolean): this {
    return this.raw(`${binary ? '~' : ''}{${b.length}}\r\n`).bytes(b)
  }

  /** A section body: NIL, a buffered literal, or a streamed one of `size` bytes. */
  body(data: Uint8Array | ReadableStream<Uint8Array> | null, size: number, binary: boolean): this {
    if (data === null) return this.raw('NIL')
    if (data instanceof Uint8Array) return this.literal(data, binary && data.includes(0))
    return this.raw(`${binary ? '~' : ''}{${size}}\r\n`).stream(data)
  }

  list<T>(items: readonly T[], each: (item: T) => void, sep = ' '): this {
    this.raw('(')
    items.forEach((item, i) => {
      if (i) this.raw(sep)
      each(item)
    })
    return this.raw(')')
  }

  /** NIL for an empty list (body-fld-param, env addresses). */
  nlist<T>(items: readonly T[] | null, each: (item: T) => void): this {
    return items?.length ? this.list(items, each) : this.raw('NIL')
  }
}

/** QUOTED-CHAR: no CR, LF or NUL; 8-bit only as valid UTF-8 with UTF-8 on; and short enough. */
function quotable(b: Uint8Array, opts: EncoderOptions): boolean {
  if (b.length > opts.maxQuoted) return false
  let high = false
  for (const c of b) {
    if (c === 0 || c === 0x0a || c === 0x0d) return false
    if (c > 0x7f) high = true
  }
  if (!high) return true
  if (!opts.utf8) return false
  try {
    utf8Fatal.decode(b)
    return true
  } catch {
    return false
  }
}
