/**
 * A generic IMAP response tokenizer (test oracle, not used by the server): bytes to a tree of atoms, strings, NIL and
 * lists. An atom may carry a `[...]` section and a `<n>` origin, as FETCH keys do.
 */
export type Token =
  | { readonly t: 'atom'; readonly v: string }
  | { readonly t: 'string'; readonly v: Uint8Array; readonly form: 'quoted' | 'literal' | 'literal8' }
  | { readonly t: 'nil' }
  | { readonly t: 'list'; readonly items: readonly Token[] }

const SPECIAL = new Set([0x20, 0x28, 0x29, 0x0d, 0x0a, 0x22, 0x7b])

export class Tokenizer {
  readonly bytes: Uint8Array
  pos: number

  constructor(bytes: Uint8Array, pos = 0) {
    this.bytes = bytes
    this.pos = pos
  }

  get done(): boolean {
    return this.pos >= this.bytes.length || this.peek() === 0x0d || this.peek() === 0x0a
  }

  peek(): number {
    return this.bytes[this.pos] ?? -1
  }

  sp(): boolean {
    if (this.peek() !== 0x20) return false
    this.pos++
    return true
  }

  expect(c: string): void {
    if (this.peek() !== c.charCodeAt(0)) throw new Error(`expected ${c} at ${this.pos}`)
    this.pos++
  }

  /** Up to the next SP or the end of the line, raw. */
  word(): string {
    const start = this.pos
    while (!this.done && this.peek() !== 0x20) this.pos++
    return Buffer.from(this.bytes.subarray(start, this.pos)).toString('latin1')
  }

  /** The rest of the line, raw. */
  rest(): Uint8Array {
    const start = this.pos
    while (!this.done) this.pos++
    return this.bytes.subarray(start, this.pos)
  }

  token(): Token {
    const c = this.peek()
    if (c === 0x28) {
      this.pos++
      const items: Token[] = []
      while (this.peek() !== 0x29) {
        if (this.done) throw new Error('unterminated list')
        items.push(this.token())
        this.sp()
      }
      this.pos++
      return { t: 'list', items }
    }
    if (c === 0x22) return this.#quoted()
    if (c === 0x7b || (c === 0x7e && this.bytes[this.pos + 1] === 0x7b)) return this.#literal()
    return this.#atom()
  }

  /** Every token to the end of the line. */
  all(): Token[] {
    const out: Token[] = []
    while (!this.done) {
      out.push(this.token())
      this.sp()
    }
    return out
  }

  #quoted(): Token {
    this.pos++
    const out: number[] = []
    for (let c = this.peek(); c !== 0x22; c = this.peek()) {
      if (c === -1) throw new Error('unterminated quoted string')
      if (c === 0x5c) this.pos++
      out.push(this.peek())
      this.pos++
    }
    this.pos++
    return { t: 'string', v: Uint8Array.from(out), form: 'quoted' }
  }

  #literal(): Token {
    const binary = this.peek() === 0x7e
    if (binary) this.pos++
    const close = this.bytes.indexOf(0x7d, this.pos)
    const size = Number(
      Buffer.from(this.bytes.subarray(this.pos + 1, close))
        .toString('latin1')
        .replace('+', ''),
    )
    const start = close + 3
    this.pos = start + size
    return { t: 'string', v: this.bytes.subarray(start, start + size), form: binary ? 'literal8' : 'literal' }
  }

  #atom(): Token {
    const start = this.pos
    for (let c = this.peek(); c !== -1 && !SPECIAL.has(c); c = this.peek()) {
      if (c === 0x5b) {
        // a section: up to the matching "]", spaces and lists included
        let depth = 0
        for (; this.pos < this.bytes.length; this.pos++) {
          const d = this.peek()
          if (d === 0x5b) depth++
          else if (d === 0x5d && --depth === 0) break
        }
      }
      this.pos++
    }
    if (start === this.pos) throw new Error(`unexpected byte ${this.peek()} at ${this.pos}`)
    const v = Buffer.from(this.bytes.subarray(start, this.pos)).toString('latin1')
    return v.toUpperCase() === 'NIL' ? { t: 'nil' } : { t: 'atom', v }
  }
}

/** Scalar text of an atom or string; null for NIL. */
export function str(t: Token | undefined): string | null {
  if (!t) throw new Error('missing token')
  if (t.t === 'nil') return null
  if (t.t === 'atom') return t.v
  if (t.t === 'string') return new TextDecoder().decode(t.v)
  throw new Error('expected a string, got a list')
}

export function list(t: Token | undefined): readonly Token[] {
  if (t?.t === 'nil') return []
  if (t?.t !== 'list') throw new Error('expected a list')
  return t.items
}

export function num(t: Token | undefined): number {
  const s = str(t)
  if (s === null || !/^\d+$/.test(s)) throw new Error(`expected a number, got ${s}`)
  return Number(s)
}
