/**
 * RFC 5234 ABNF: rules read from RFC text, and a random generator over them (08 §8 "ABNF generator"). Prose rules
 * (`<any CHAR except ...>`) and rules whose values must agree (a literal's size and its bytes) get hand-written
 * generators through `overrides`.
 */

export type Node =
  | { readonly k: 'alt'; readonly of: readonly Node[] }
  | { readonly k: 'cat'; readonly of: readonly Node[] }
  | { readonly k: 'rep'; readonly min: number; readonly max: number; readonly of: Node }
  | { readonly k: 'rule'; readonly name: string }
  /** Case-insensitive string (RFC 5234 §2.3). */
  | { readonly k: 'str'; readonly v: string }
  | { readonly k: 'range'; readonly lo: number; readonly hi: number }
  | { readonly k: 'prose'; readonly v: string }

export type Grammar = Map<string, Node>

/** Rule definitions in RFC text: `name = ...` or `name =/ ...` with deeper-indented continuation lines. */
export function extractRules(text: string): { name: string; incremental: boolean; body: string }[] {
  const out: { name: string; incremental: boolean; body: string }[] = []
  let current: { name: string; incremental: boolean; body: string; indent: number } | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = uncomment(raw.replace(/\f/g, ''))
    const m = /^(\s*)([A-Za-z][A-Za-z0-9-]*)\s+=(\/?)\s*(.*)$/.exec(line)
    if (m && (m[1] as string).length <= 10) {
      if (current) out.push(current)
      current = {
        name: (m[2] as string).toLowerCase(),
        incremental: m[3] === '/',
        body: m[4] as string,
        indent: (m[1] as string).length,
      }
      continue
    }
    const indent = /^\s*/.exec(line)?.[0].length as number
    if (current && !line.trim() && raw.trim()) continue
    if (current && line.trim() && indent > current.indent) current.body += ` ${line.trim()}`
    else if (current) {
      out.push(current)
      current = null
    }
  }
  if (current) out.push(current)
  return out
}

/** One source line without its `;` comment (outside quoted strings and prose). */
export function uncomment(line: string): string {
  let quoted = false
  let prose = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (!prose && c === '"') quoted = !quoted
    else if (!quoted && c === '<') prose = true
    else if (prose && c === '>') prose = false
    else if (!quoted && !prose && c === ';') return line.slice(0, i).trimEnd()
  }
  return line.trimEnd()
}

/** Parses one rule body. Throws on syntax it does not know. */
export function parseNode(source: string): Node {
  const s = source.trim()
  let i = 0
  const ws = () => {
    while (s[i] === ' ' || s[i] === '\t') i++
  }
  const alt = (): Node => {
    const of = [cat()]
    ws()
    while (s[i] === '/') {
      i++
      of.push(cat())
      ws()
    }
    return of.length === 1 ? (of[0] as Node) : { k: 'alt', of }
  }
  const cat = (): Node => {
    const of: Node[] = []
    for (;;) {
      ws()
      const c = s[i]
      if (c === undefined || c === '/' || c === ')' || c === ']') break
      of.push(rep())
    }
    if (!of.length) throw new Error(`empty concatenation at ${i} in ${s}`)
    return of.length === 1 ? (of[0] as Node) : { k: 'cat', of }
  }
  const rep = (): Node => {
    const m = /^(\d*)(\*?)(\d*)/.exec(s.slice(i)) as RegExpExecArray
    i += m[0].length
    const el = element()
    if (!m[0]) return el
    const min = m[1] ? Number(m[1]) : 0
    const max = m[2] ? (m[3] ? Number(m[3]) : Number.POSITIVE_INFINITY) : min
    return { k: 'rep', min: m[2] || m[1] ? min : 1, max, of: el }
  }
  const element = (): Node => {
    const c = s[i]
    if (c === '(') {
      i++
      const n = alt()
      ws()
      if (s[i++] !== ')') throw new Error(`expected ) in ${s}`)
      return n
    }
    if (c === '[') {
      i++
      const n = alt()
      ws()
      if (s[i++] !== ']') throw new Error(`expected ] in ${s}`)
      return { k: 'rep', min: 0, max: 1, of: n }
    }
    if (c === '"') {
      const end = s.indexOf('"', i + 1)
      if (end < 0) throw new Error(`unterminated string in ${s}`)
      const v = s.slice(i + 1, end)
      i = end + 1
      return { k: 'str', v }
    }
    if (c === '<') {
      const end = s.indexOf('>', i)
      if (end < 0) throw new Error(`unterminated prose in ${s}`)
      const v = s.slice(i + 1, end)
      i = end + 1
      return { k: 'prose', v }
    }
    if (c === '%') {
      const m = /^%([xdb])([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+)|((?:\.[0-9A-Fa-f]+)+))?/.exec(s.slice(i))
      if (!m) throw new Error(`bad num-val in ${s}`)
      i += m[0].length
      const base = m[1] === 'x' ? 16 : m[1] === 'd' ? 10 : 2
      const lo = Number.parseInt(m[2] as string, base)
      if (m[3]) return { k: 'range', lo, hi: Number.parseInt(m[3], base) }
      if (m[4]) {
        const codes = [
          lo,
          ...m[4]
            .slice(1)
            .split('.')
            .map((x) => Number.parseInt(x, base)),
        ]
        return { k: 'cat', of: codes.map((code) => ({ k: 'range', lo: code, hi: code })) }
      }
      return { k: 'range', lo, hi: lo }
    }
    const m = /^[A-Za-z][A-Za-z0-9-]*/.exec(s.slice(i))
    if (!m) throw new Error(`unexpected "${c}" at ${i} in ${s}`)
    i += m[0].length
    return { k: 'rule', name: m[0].toLowerCase() }
  }
  const n = alt()
  ws()
  if (i < s.length) throw new Error(`trailing "${s.slice(i)}" in ${s}`)
  return n
}

/** Rules of several texts; later `=/` extend, later `=` replace. Rules that fail to parse are reported, not fatal. */
export function grammar(texts: readonly string[]): { rules: Grammar; errors: string[] } {
  const rules: Grammar = new Map()
  const errors: string[] = []
  for (const text of texts) {
    for (const r of extractRules(text)) {
      let node: Node
      try {
        node = parseNode(r.body)
      } catch (e) {
        errors.push(`${r.name}: ${(e as Error).message}`)
        continue
      }
      const prev = rules.get(r.name)
      rules.set(
        r.name,
        r.incremental && prev ? { k: 'alt', of: [...(prev.k === 'alt' ? prev.of : [prev]), node] } : node,
      )
    }
  }
  return { rules, errors }
}

export interface Random {
  int(lo: number, hi: number): number
}

/** A small seeded PRNG (mulberry32), so a failing input can be regenerated from its seed. */
export function prng(seed: number): Random {
  let a = seed >>> 0
  return {
    int(lo, hi) {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      const x = ((t ^ (t >>> 14)) >>> 0) / 4294967296
      return lo + Math.floor(x * (hi - lo + 1))
    },
  }
}

export type Override = (gen: Generator) => string

/** Generates strings of a grammar; past `maxDepth` it takes the cheapest alternative and minimum repetitions. */
export class Generator {
  readonly rules: Grammar
  readonly random: Random
  readonly overrides: Readonly<Record<string, Override>>
  readonly maxDepth: number
  readonly #cost = new Map<string, number>()
  #depth = 0

  constructor(rules: Grammar, random: Random, overrides: Readonly<Record<string, Override>> = {}, maxDepth = 12) {
    this.rules = rules
    this.random = random
    this.overrides = overrides
    this.maxDepth = maxDepth
    this.#costs()
  }

  /** Fixed point of the shortest expansion of each rule. */
  #costs(): void {
    for (let changed = true; changed; ) {
      changed = false
      for (const [name, node] of this.rules) {
        const c = name in this.overrides ? 1 : this.costOf(node)
        if (c < (this.#cost.get(name) ?? Number.POSITIVE_INFINITY)) {
          this.#cost.set(name, c)
          changed = true
        }
      }
    }
  }

  costOf(n: Node): number {
    switch (n.k) {
      case 'alt':
        return Math.min(...n.of.map((x) => this.costOf(x)))
      case 'cat':
        return n.of.reduce((a, x) => a + this.costOf(x), 0)
      case 'rep':
        return n.min === 0 ? 0 : n.min * this.costOf(n.of)
      case 'rule':
        return n.name in this.overrides ? 1 : (this.#cost.get(n.name) ?? Number.POSITIVE_INFINITY)
      default:
        return 1
    }
  }

  rule(name: string): string {
    const override = this.overrides[name]
    if (override) return override(this)
    const node = this.rules.get(name)
    if (!node) throw new Error(`undefined rule ${name}`)
    this.#depth++
    try {
      return this.node(node)
    } finally {
      this.#depth--
    }
  }

  node(n: Node): string {
    const r = this.random
    const deep = this.#depth > this.maxDepth
    switch (n.k) {
      case 'alt': {
        if (!deep) return this.node(n.of[r.int(0, n.of.length - 1)] as Node)
        const costs = n.of.map((x) => this.costOf(x))
        return this.node(n.of[costs.indexOf(Math.min(...costs))] as Node)
      }
      case 'cat':
        return n.of.map((x) => this.node(x)).join('')
      case 'rep': {
        const count = deep ? n.min : r.int(n.min, Math.min(n.max, n.min + 3))
        let out = ''
        for (let i = 0; i < count; i++) out += this.node(n.of)
        return out
      }
      case 'rule':
        return this.rule(n.name)
      case 'str': {
        let out = ''
        for (const ch of n.v) out += r.int(0, 1) ? ch.toUpperCase() : ch.toLowerCase()
        return out
      }
      case 'range':
        return String.fromCodePoint(r.int(n.lo, n.hi))
      case 'prose':
        throw new Error(`prose rule <${n.v}> needs an override`)
    }
  }
}
