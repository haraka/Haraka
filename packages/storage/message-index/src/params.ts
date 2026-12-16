import { decodeStrict } from './charset.ts'

/** A structured MIME header value (RFC 2045 §5.1, RFC 2183): the leading token(s) and the parameters in wire order. */
export interface ParsedValue {
  /** Raw case. For Content-Type, `type`; `subtype` is set when a `/` followed. */
  readonly type: string
  readonly subtype: string | null
  /** Raw-case names; RFC 2231 continuations merged and charset-decoded to UTF-8 under the base name. */
  readonly params: readonly (readonly [string, string])[]
}

const TSPECIALS = '()<>@,;:\\"/[]?='

/** Strips RFC 5322 comments (nested, with quoted-pairs) outside quoted strings. */
export function stripComments(text: string): string {
  let out = ''
  let depth = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c === '\\' && (quoted || depth)) {
      if (!depth) out += c + (text[i + 1] ?? '')
      i++
      continue
    }
    if (depth) {
      if (c === '(') depth++
      else if (c === ')') depth--
      continue
    }
    if (c === '"') quoted = !quoted
    else if (c === '(' && !quoted) {
      depth = 1
      continue
    }
    out += c
  }
  return out
}

class Cursor {
  i = 0
  readonly s: string
  constructor(s: string) {
    this.s = s
  }
  ws(): void {
    while (this.i < this.s.length && /[ \t\r\n]/.test(this.s[this.i] as string)) this.i++
  }
  peek(): string | undefined {
    return this.s[this.i]
  }
  token(): string {
    const start = this.i
    while (this.i < this.s.length) {
      const c = this.s[this.i] as string
      if (c <= ' ' || c === '\x7f' || TSPECIALS.includes(c)) break
      this.i++
    }
    return this.s.slice(start, this.i)
  }
  /** a quoted-string, unescaped; null when unterminated */
  quoted(): string | null {
    let out = ''
    for (this.i++; this.i < this.s.length; this.i++) {
      const c = this.s[this.i] as string
      if (c === '"') {
        this.i++
        return out
      }
      if (c === '\\') this.i++
      out += this.s[this.i] ?? ''
    }
    return null
  }
}

function percentBytes(text: string): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === '%' ? text.slice(i + 1, i + 3) : ''
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      out.push(Number.parseInt(hex, 16))
      i += 2
    } else out.push(...Buffer.from(text[i] as string, 'utf8'))
  }
  return Uint8Array.from(out)
}

interface Section {
  index: number
  extended: boolean
  value: string
}

/** RFC 2231 §3–4: `name*0*=charset'lang'%xx`, `name*1=...`, merged and decoded to UTF-8. */
function mergeContinuations(raw: readonly (readonly [string, string])[]): [string, string][] {
  const out: [string, string][] = []
  const groups = new Map<string, { at: number; name: string; sections: Section[]; indexes: Set<number> }>()
  for (const [name, value] of raw) {
    const m = /^(.+?)\*(?:(\d+)(\*)?|)$/.exec(name)
    if (!m) {
      out.push([name, value])
      continue
    }
    const base = m[1] as string
    const key = base.toLowerCase()
    let g = groups.get(key)
    if (!g) {
      g = { at: out.length, name: base, sections: [], indexes: new Set() }
      groups.set(key, g)
      out.push([base, ''])
    }
    const index = m[2] === undefined ? 0 : Number(m[2])
    // a repeated section is invalid (RFC 2231 §3): the first one counts
    if (g.indexes.has(index)) continue
    g.indexes.add(index)
    g.sections.push({ index, extended: m[2] === undefined || !!m[3], value })
  }
  for (const g of groups.values()) {
    const sections = g.sections.sort((a, b) => a.index - b.index)
    let charset = 'us-ascii'
    const bytes: Uint8Array[] = []
    for (const [n, s] of sections.entries()) {
      let v = s.value
      if (s.extended && n === 0) {
        const m = /^([^']*)'[^']*'(.*)$/s.exec(v)
        if (m) {
          charset = m[1] || 'us-ascii'
          v = m[2] as string
        }
      }
      bytes.push(s.extended ? percentBytes(v) : Buffer.from(v, 'utf8'))
    }
    out[g.at] = [
      g.name,
      decodeStrict(Buffer.concat(bytes), charset) ??
        sections
          .map((s) => s.value)
          .join('')
          .replace(/^[^']*'[^']*'/, ''),
    ]
  }
  return out
}

/**
 * Parses `type/subtype; a=b; c="d"` leniently: comments are ignored, a parameter without `=value` is skipped together
 * with the text up to the next `;` after it, and an unterminated quoted value is dropped.
 */
export function parseStructured(text: string, withSubtype: boolean): ParsedValue {
  const c = new Cursor(stripComments(text))
  c.ws()
  const type = c.token()
  let subtype: string | null = null
  c.ws()
  if (withSubtype && c.peek() === '/') {
    c.i++
    c.ws()
    subtype = c.token()
  }
  const params: [string, string][] = []
  if (!type) return { type, subtype, params }
  for (;;) {
    const semi = c.s.indexOf(';', c.i)
    if (semi < 0) break
    c.i = semi + 1
    c.ws()
    const name = c.token()
    c.ws()
    if (!name || c.peek() !== '=') {
      const next = c.s.indexOf(';', c.i + 1)
      c.i = next < 0 ? c.s.length : next
      continue
    }
    c.i++
    c.ws()
    const value = c.peek() === '"' ? c.quoted() : c.token()
    if (value === null) break
    params.push([name, value])
  }
  return { type, subtype, params: mergeContinuations(params) }
}

export function paramValue(params: readonly (readonly [string, string])[], name: string): string | undefined {
  const lower = name.toLowerCase()
  return params.find(([n]) => n.toLowerCase() === lower)?.[1]
}
