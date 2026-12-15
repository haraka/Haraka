/** RFC 6376 §3.4 canonicalization, header and body. */
export type Canon = 'simple' | 'relaxed'

const CR = 0x0d
const LF = 0x0a
const SP = 0x20
const HT = 0x09

/** §3.4.2: lower-case name, unfold, runs of WSP to one SP, no WSP around the colon or at the end. */
export function relaxedHeader(name: string, raw: string): string {
  const value = raw
    .replace(/\r\n/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
  return `${name.toLowerCase().trim()}:${value}\r\n`
}

/** §3.4.1: the field exactly as it came, with its CRLF. */
export const simpleHeader = (name: string, raw: string): string => `${name}:${raw}\r\n`

/**
 * A streaming body canonicalizer (§3.4.3/§3.4.4): chunks in, canonical bytes out, so the body hash is computed while
 * the message streams (06 M11). A line passes on as it arrives; only what may still turn out to be its end is held:
 * a CR that may start a CRLF, relaxed white space that may trail, and empty lines until a non-empty one proves them
 * inner. At the end an empty body becomes CRLF for `simple` and nothing for `relaxed`.
 */
export class BodyCanonicalizer {
  readonly #relaxed: boolean
  /** Empty lines seen and not yet written. */
  #blank = 0
  /** The current line has content written. */
  #started = false
  /** Relaxed: white space seen since the last content of the line. */
  #space = false
  #pendingCr = false
  #wrote = false

  constructor(canon: Canon) {
    this.#relaxed = canon === 'relaxed'
  }

  /** Feeds a chunk; returns the canonical bytes that are final. Bare LF counts as a line end. */
  update(chunk: Uint8Array): Uint8Array {
    const b = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    // a line end becomes CRLF, every other byte at most itself, and the held empty lines come out ahead of content
    const out = new Output(2 * b.length + 2 * this.#blank + 4)
    let start = 0
    if (this.#pendingCr) {
      this.#pendingCr = false
      if (b[0] === LF) {
        this.#endLine(out)
        start = 1
      } else this.#text(out, CR_BYTE, 0, 1)
    }
    for (let lf = b.indexOf(LF, start); lf >= 0; lf = b.indexOf(LF, start)) {
      this.#text(out, b, start, lf > start && b[lf - 1] === CR ? lf - 1 : lf)
      this.#endLine(out)
      start = lf + 1
    }
    let end = b.length
    if (end > start && b[end - 1] === CR) {
      this.#pendingCr = true
      end--
    }
    this.#text(out, b, start, end)
    return out.bytes()
  }

  /** The rest of the canonical body. */
  final(): Uint8Array {
    const out = new Output(2 * this.#blank + 5)
    if (this.#pendingCr) this.#text(out, CR_BYTE, 0, 1)
    this.#pendingCr = false
    if (this.#started) this.#endLine(out)
    if (!this.#wrote && !this.#relaxed) out.crlf()
    return out.bytes()
  }

  /** Line content without a line end. */
  #text(out: Output, b: Buffer, start: number, end: number): void {
    if (!this.#relaxed) {
      if (end > start) {
        this.#content(out)
        out.copy(b, start, end)
      }
      return
    }
    let i = start
    while (i < end) {
      if (b[i] === SP || b[i] === HT) {
        this.#space = true
        i++
        continue
      }
      let j = i + 1
      while (j < end && b[j] !== SP && b[j] !== HT) j++
      this.#content(out)
      if (this.#space) out.byte(SP)
      this.#space = false
      out.copy(b, i, j)
      i = j
    }
  }

  /** The line has content: the empty lines before it were inner. */
  #content(out: Output): void {
    if (this.#started) return
    for (; this.#blank > 0; this.#blank--) out.crlf()
    this.#started = true
  }

  #endLine(out: Output): void {
    if (this.#started) {
      out.crlf()
      this.#wrote = true
    } else this.#blank++
    this.#started = false
    this.#space = false
  }
}

const CR_BYTE = Buffer.from([CR])

/** Canonical bytes written into one buffer sized for the worst case. */
class Output {
  readonly #buf: Buffer
  #at = 0

  constructor(size: number) {
    this.#buf = Buffer.allocUnsafe(size)
  }

  copy(b: Buffer, start: number, end: number): void {
    this.#at += b.copy(this.#buf, this.#at, start, end)
  }

  byte(b: number): void {
    this.#buf[this.#at++] = b
  }

  crlf(): void {
    this.#buf[this.#at++] = CR
    this.#buf[this.#at++] = LF
  }

  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.#at)
  }
}
