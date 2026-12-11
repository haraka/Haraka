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
 * the message streams (06 M11). Trailing empty lines are held back until a non-empty line proves them inner; at the end
 * an empty body becomes CRLF for `simple` and nothing for `relaxed`.
 */
export class BodyCanonicalizer {
  readonly #relaxed: boolean
  /** Empty lines seen and not yet written. */
  #blank = 0
  #line: number[] = []
  #pendingCr = false
  #wrote = false

  constructor(canon: Canon) {
    this.#relaxed = canon === 'relaxed'
  }

  /** Feeds a chunk; returns the canonical bytes that are final. Bare LF counts as a line end. */
  update(chunk: Uint8Array): Uint8Array {
    const out: number[] = []
    for (const b of chunk) {
      if (this.#pendingCr) {
        this.#pendingCr = false
        if (b === LF) {
          this.#endLine(out)
          continue
        }
        this.#line.push(CR)
      }
      if (b === CR) this.#pendingCr = true
      else if (b === LF) this.#endLine(out)
      else this.#line.push(b)
    }
    return Uint8Array.from(out)
  }

  /** The rest of the canonical body. */
  final(): Uint8Array {
    if (this.#pendingCr) this.#line.push(CR)
    const out: number[] = []
    if (this.#line.length) this.#endLine(out)
    if (!this.#wrote && !this.#relaxed) out.push(CR, LF)
    return Uint8Array.from(out)
  }

  #endLine(out: number[]): void {
    let line = this.#line
    this.#line = []
    if (this.#relaxed) line = reduceWsp(line)
    if (line.length === 0) {
      this.#blank++
      return
    }
    for (; this.#blank > 0; this.#blank--) out.push(CR, LF)
    for (const b of line) out.push(b)
    out.push(CR, LF)
    this.#wrote = true
  }
}

function reduceWsp(line: number[]): number[] {
  const out: number[] = []
  let ws = false
  for (const b of line) {
    if (b === SP || b === HT) {
      ws = true
      continue
    }
    if (ws) out.push(SP)
    ws = false
    out.push(b)
  }
  return out
}
