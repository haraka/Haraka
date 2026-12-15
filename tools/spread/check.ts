import fs from 'node:fs'
import path from 'node:path'

/**
 * Two grep gates over package sources, next to tools/redos:
 * - `copy-in-loop`: an accumulator rebuilt by copy inside a loop (`acc = [...acc, v]`, `o = { ...o, [k]: v }`,
 *   `m.set(k, [...(m.get(k) ?? []), v])`, a `reduce` callback that spreads its accumulator). Each step copies
 *   everything so far, so the loop is quadratic in its input.
 * - `spread-call`: a non-literal array spread into call arguments (`Math.max(...xs)`, `out.push(...xs)`). V8 puts each
 *   element on the stack and throws RangeError past about 120k of them. Forwarding a rest parameter is not flagged: its
 *   length is the caller's argument count, and the caller's own spread is checked.
 * A reviewed hit is listed in allowed.json by file and line text, never by line number, so the list survives edits
 * around it and a fixed hit leaves a stale entry that fails the gate.
 */

export type Kind = 'copy-in-loop' | 'spread-call'

export interface Hit {
  readonly file: string
  readonly line: number
  readonly kind: Kind
  /** The source line, trimmed, with runs of white space as one space. */
  readonly text: string
}

export interface Allowed {
  readonly file: string
  readonly kind: Kind
  readonly text: string
  /** `pending: <finding ID>` while a fix is on its way, else why the hit is bounded. */
  readonly why: string
}

const KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do'])
const CALL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await'])
const isWord = (c: string | undefined) => c !== undefined && /[\w$#]/.test(c)

/**
 * `source` with comments, string and template text and regex literals blanked to spaces (line breaks kept), so every
 * offset and line number still matches. Template `${…}` expressions stay code.
 */
export function codeOnly(source: string): string {
  const out = source.split('')
  const n = source.length
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' '
  }
  const templates: number[] = []
  let depth = 0
  let prev = ''
  let i = 0
  const template = () => {
    const start = i
    for (; i < n; i++) {
      const c = source[i]
      if (c === '\\') i++
      else if (c === '`') {
        blank(start, i)
        i++
        prev = 'x'
        return
      } else if (c === '$' && source[i + 1] === '{') {
        blank(start, i)
        i += 2
        templates.push(depth)
        prev = '('
        return
      }
    }
    blank(start, n)
  }
  while (i < n) {
    const c = source[i] as string
    if (c === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i)
      const stop = end < 0 ? n : end
      blank(i, stop)
      i = stop
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end < 0 ? n : end + 2
      blank(i, stop)
      i = stop
    } else if (c === '"' || c === "'") {
      const start = i
      for (i++; i < n && source[i] !== c && source[i] !== '\n'; i++) if (source[i] === '\\') i++
      blank(start + 1, i)
      i++
      prev = 'x'
    } else if (c === '`') {
      i++
      template()
    } else if (c === '/' && (prev === '' || (!isWord(prev.at(-1)) && !')]}'.includes(prev)) || KEYWORDS.has(prev))) {
      const start = i
      let inClass = false
      for (i++; i < n && source[i] !== '\n'; i++) {
        const d = source[i]
        if (d === '\\') i++
        else if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) break
      }
      blank(start + 1, i)
      i++
      while (i < n && /[a-z]/.test(source[i] as string)) i++
      prev = 'x'
    } else if (isWord(c)) {
      let j = i
      while (j < n && isWord(source[j])) j++
      prev = source.slice(i, j)
      i = j
    } else {
      if (c === '{') depth++
      else if (c === '}') {
        if (templates.length && templates.at(-1) === depth) {
          templates.pop()
          i++
          template()
          continue
        }
        depth--
      }
      if (!/\s/.test(c)) prev = c
      i++
    }
  }
  return out.join('')
}

const indentOf = (line: string) => line.length - line.trimStart().length

const LOOP = /(?:^|[^\w$.])(?:for|while|do)\b|\.(?:reduce|reduceRight|forEach)\(/

/** The last line of the block that `lines[i]` opens: the lines below it indented deeper (sources are Biome-formatted). */
function blockEnd(lines: readonly string[], i: number): number {
  const indent = indentOf(lines[i] as string)
  let end = i
  for (let j = i + 1; j < lines.length; j++) {
    const next = lines[j] as string
    if (next.trim() === '') continue
    if (indentOf(next) <= indent) break
    end = j
  }
  return end
}

/** Per line: inside a loop, a loop line or the block below it. */
function loopLines(lines: readonly string[]): boolean[] {
  const inLoop = lines.map(() => false)
  for (const [i, line] of lines.entries()) {
    if (!LOOP.test(line)) continue
    for (let j = i, end = blockEnd(lines, i); j <= end; j++) inLoop[j] = true
  }
  return inLoop
}

/** The index of the last non-space character before `at`, or -1. */
function prevChar(code: string, at: number): number {
  let i = at - 1
  while (i >= 0 && /\s/.test(code[i] as string)) i--
  return i
}

/** The expression from `from` up to its top-level `,` or the closing bracket around it. */
function operand(code: string, from: number): string {
  let depth = 0
  let i = from
  for (; i < code.length; i++) {
    const c = code[i] as string
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) {
      if (depth === 0) break
      depth--
    } else if (c === ',' && depth === 0) break
  }
  return code.slice(from, i)
}

/** The text inside the bracket that opens at `open`. */
function literalBody(code: string, open: number): string {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    const c = code[i] as string
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c) && --depth === 0) return code.slice(open + 1, i)
  }
  return code.slice(open + 1)
}

/** `(x ?? [])`, `x || {}` and `(x as T)` read as `x`; white space dropped. */
function bare(expr: string): string {
  let e = expr.replace(/\s+as\s+[\w$.|<>[\] ]+(?=\))/g, '').replace(/\s+/g, '')
  for (;;) {
    const next = e.replace(/^\((.*)\)$/, '$1').replace(/(?:\?\?|\|\|)(?:\[\]|\{\})$/, '')
    if (next === e) return e
    e = next
  }
}

/** What a literal starting at `at` is assigned to or stored back into: `x =`, `m.set(k,` as `m.get(k)`. */
function targetOf(code: string, at: number): string | undefined {
  const lineStart = code.lastIndexOf('\n', at - 1) + 1
  const before = code.slice(lineStart, at).trimEnd()
  if (before.endsWith('=') && !/[=!<>]=$|=>$/.test(before.slice(-2))) {
    const lhs = before.slice(0, -1).trimEnd()
    return bare(lhs.slice(lhs.search(/[\w$#.[\]]+$/)))
  }
  const set = /([\w$#.]+)\.set\(([^,()]+),$/.exec(before.replace(/\s+/g, ''))
  if (set) return `${set[1]}.get(${set[2]})`
  return undefined
}

/** The accumulator parameter of a `reduce` callback opened on this line. */
const reduceAcc = (line: string) => /\.reduce(?:Right)?\(\s*\(?\s*([\w$]+)/.exec(line)?.[1]

/**
 * An object literal body that can grow from step to step: a computed key or a second spread. `{ ...o, n: o.n + 1 }`
 * copies a fixed set of keys, so a loop of them stays linear.
 */
function addsKeys(body: string): boolean {
  let depth = 0
  let first = true
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (depth === 0 && c === ',') first = false
    if ('([{'.includes(c)) {
      if (c === '[' && depth === 0 && /(?:^|,)\s*$/.test(body.slice(0, i))) return true
      depth++
    } else if (')]}'.includes(c)) depth--
    else if (depth === 0 && !first && body.startsWith('...', i)) return true
  }
  return false
}

/** The `(` at `open` starts a parameter list: a typed rest parameter, or `=>`, `{` or a return type after its `)`. */
function isDeclaration(code: string, open: number, rest: string): boolean {
  if (/^\s*[\w$]+\??\s*:/.test(rest)) return true
  let depth = 0
  let i = open
  for (; i < code.length; i++) {
    if (code[i] === '(') depth++
    else if (code[i] === ')' && --depth === 0) break
  }
  const after = code.slice(i + 1, i + 40).trimStart()
  return after.startsWith('=>') || after.startsWith('{') || /^:\s*[\w$<{[(]/.test(after)
}

/** The `(` at `open` follows a callee: a name, `)`, `]` or a generic `>`, not `if (`, `for (` or `function f(`. */
function isCall(code: string, open: number): boolean {
  const end = prevChar(code, open) + 1
  const before = code.slice(Math.max(0, end - 80), end)
  const last = before.at(-1)
  if (last === ')' || last === ']' || last === '>') return true
  if (!isWord(last)) return false
  const word = /[\w$#]+$/.exec(before)?.[0] as string
  if (CALL_KEYWORDS.has(word)) return false
  return !/\bfunction\s*\*?\s*[\w$]*$/.test(before)
}

export function scan(source: string, file: string): Hit[] {
  const code = codeOnly(source)
  const lines = code.split('\n')
  const raw = source.split('\n')
  const inLoop = loopLines(lines)
  const starts: number[] = []
  for (let i = 0, at = 0; i < lines.length; at += (lines[i] as string).length + 1, i++) starts.push(at)
  const lineAt = (offset: number) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if ((starts[mid] as number) <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  const found = new Map<string, Hit>()
  const hit = (kind: Kind, index: number) => {
    const text = (raw[index] as string).trim().replace(/\s+/g, ' ')
    found.set(`${index}\0${kind}`, { file, line: index + 1, kind, text })
  }

  const accumulators: { name: string; from: number; until: number }[] = []
  for (const [i, line] of lines.entries()) {
    const name = reduceAcc(line)
    if (name !== undefined) accumulators.push({ name, from: i, until: blockEnd(lines, i) })
  }
  const restParams = new Set<string>()

  const stack: { open: string; at: number }[] = []
  for (let i = 0; i < code.length; i++) {
    const c = code[i] as string
    if ('([{'.includes(c)) stack.push({ open: c, at: i })
    else if (')]}'.includes(c)) stack.pop()
    else if (c === '.' && code.startsWith('...', i)) {
      const top = stack.at(-1)
      const spread = operand(code, i + 3)
      const line = lineAt(i)
      if (top && top.at === prevChar(code, i) && (top.open === '[' || top.open === '{')) {
        const source = bare(spread)
        const target = targetOf(code, top.at)
        const reduce = accumulators.some((a) => a.name === source && line >= a.from && line <= a.until)
        const grows = top.open === '[' || addsKeys(literalBody(code, top.at))
        if (inLoop[line] && grows && (target === source || reduce)) hit('copy-in-loop', lineAt(top.at))
      } else if (top?.open === '(' && !spread.trimStart().startsWith('[')) {
        const name = spread.trim()
        if (isDeclaration(code, top.at, spread)) restParams.add(name.replace(/[?:][\s\S]*$/, '').trim())
        else if (isCall(code, top.at) && !restParams.has(name)) hit('spread-call', line)
      }
      i += 2
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind))
}

const key = (file: string, kind: Kind, text: string) => `${file}\0${kind}\0${text}`

/** Hits no allowed entry covers, and allowed entries that match no hit (fixed since: remove them). */
export function review(hits: readonly Hit[], allowed: readonly Allowed[]): { unreviewed: Hit[]; stale: Allowed[] } {
  const listed = new Set(allowed.map((a) => key(a.file, a.kind, a.text)))
  const seen = new Set(hits.map((h) => key(h.file, h.kind, h.text)))
  return {
    unreviewed: hits.filter((h) => !listed.has(key(h.file, h.kind, h.text))),
    stale: allowed.filter((a) => !seen.has(key(a.file, a.kind, a.text))),
  }
}

export const ALLOWED_FILE = path.join(import.meta.dirname, 'allowed.json')
export const SOURCES = ['packages/*/*/src/**/*.{ts,tsx}']

export const loadAllowed = (file = ALLOWED_FILE): Allowed[] => JSON.parse(fs.readFileSync(file, 'utf8')) as Allowed[]

export function findHits(root: string): Hit[] {
  return fs
    .globSync(SOURCES, { cwd: root })
    .sort()
    .flatMap((f) => scan(fs.readFileSync(path.join(root, f), 'utf8'), f))
}

/** Exit code 1 when a hit under `root` is not in allowed.json, an entry has no reason, or an entry is stale. */
export function main(root: string, out: (line: string) => void, allowed: readonly Allowed[] = loadAllowed()): number {
  const { unreviewed, stale } = review(findHits(root), allowed)
  const unexplained = allowed.filter((a) => !a.why.trim())
  for (const h of unreviewed) out(`${h.kind}: ${h.file}:${h.line} ${h.text}`)
  for (const a of stale) out(`stale entry in tools/spread/allowed.json: ${a.kind} ${a.file} ${a.text}`)
  for (const a of unexplained) out(`no why in tools/spread/allowed.json: ${a.kind} ${a.file} ${a.text}`)
  return unreviewed.length || stale.length || unexplained.length ? 1 : 0
}

if (import.meta.main) process.exitCode = main(process.cwd(), console.log)
