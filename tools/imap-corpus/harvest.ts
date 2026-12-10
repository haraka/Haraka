import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

/**
 * RFC example harvester (08 §8): every `C:`/`S:` exchange in the RFC texts becomes a golden-file entry. Example
 * lines are reassembled into whole commands and responses: literals (`{n}`) take the following lines (RFC authors
 * miscount them, so the marker is rewritten to the real size and the entry says so), lines wrapped inside an open
 * parenthesis are joined with one space, and `S: + ...` continuations inside a command are dropped.
 */

export interface CorpusEntry {
  /** `rfc<n>:<line>` of the first example line. */
  readonly id: string
  readonly rfc: number
  readonly side: 'C' | 'S'
  /** Wire text with CRLF between line pieces; literal contents inline. */
  readonly text: string
  /** Literal markers whose size was corrected: `[as printed, real]`. */
  readonly fixedLiterals?: readonly (readonly [number, number])[]
}

export interface ExampleLine {
  readonly side: 'C' | 'S'
  readonly text: string
  readonly line: number
  readonly indent: number
}

const PAGE_BREAK = /^\f?(RFC \d+ .*\d{4}|.*\[Page \d+\])$/

/**
 * `C:`/`S:` example lines with their 1-based line numbers; page headers and footers are skipped. A deeper-indented
 * line without a prefix right after an example line wraps it: joined with one space (none after `,`, before `)`, or
 * after an RFC 8792 `\` fold). After a literal marker such a line is literal content instead.
 */
export function exampleLines(rfcText: string): ExampleLine[] {
  const out: ExampleLine[] = []
  let last: { line: ExampleLine; at: number } | null = null
  const content = new Set<ExampleLine>()
  for (const [i, raw] of rfcText.split(/\r?\n/).entries()) {
    if (PAGE_BREAK.test(raw)) continue
    const m = /^(\s+(?:Example:\s+)?)([CS]):(?: (.*))?$/.exec(raw)
    if (m) {
      const side = m[2] as 'C' | 'S'
      const line = { side, text: stripComment(m[3] ?? ''), line: i + 1, indent: (m[1] as string).length }
      out.push(line)
      last = { line, at: i }
      continue
    }
    const indent = /^\s*/.exec(raw)?.[0].length as number
    const piece = raw.trim()
    if (!last || last.at !== i - 1 || !piece || piece.startsWith('//') || indent < last.line.indent) continue
    const prev: ExampleLine = last.line
    // literal content printed without its prefix, after the marker or after the server's "+"
    const before = out[out.length - 2]
    const literal: boolean =
      content.has(prev) ||
      LITERAL.test(prev.text) ||
      (prev.side === 'S' && prev.text.startsWith('+') && before !== undefined && LITERAL.test(before.text))
    const line: ExampleLine = literal
      ? { ...prev, side: literal && prev.side === 'S' ? ('C' as const) : prev.side, text: piece, line: i + 1 }
      : { ...prev, text: join(prev.text, stripComment(piece)) }
    if (line.line === prev.line) {
      out[out.length - 1] = line
    } else {
      out.push(line)
      content.add(line)
    }
    last = { line, at: i }
  }
  return out
}

/** Drops an editorial ` //...` comment outside quoted strings, and trailing spaces. */
export function stripComment(text: string): string {
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted && c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (!quoted && c === '/' && text[i + 1] === '/' && (i === 0 || text[i - 1] === ' '))
      return text.slice(0, i).trimEnd()
  }
  return text.trimEnd()
}

function join(a: string, b: string): string {
  if (a.endsWith('\\')) return `${a.slice(0, -1)}${b}`
  if (a.endsWith(',') || b.startsWith(')')) return `${a}${b}`
  return `${a} ${b}`
}

/** Parentheses still open at the end of `text`, ignoring quoted strings. */
export function openParens(text: string): number {
  let depth = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted && c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (!quoted && (c === '(' || c === '[')) depth++
    else if (!quoted && (c === ')' || c === ']')) depth--
  }
  return depth
}

const LITERAL = /(~?)\{(\d+)(\+?)\}$/

/** After a literal, a line that carries on the command: starts with a space or a closing parenthesis. */
const continues = (text: string): boolean => text.startsWith(' ') || text.startsWith(')')

const bytes = (lines: readonly ExampleLine[]): number => lines.reduce((n, l) => n + Buffer.byteLength(l.text) + 2, 0)

/**
 * The literal after a marker: whole lines of the same side, ending where the command visibly continues (a line
 * starting with a space or `)`), where the side changes, or at a printed size inside a line (`{11}` then
 * `FRED FOOBAR {7}`). Among those ends the one nearest the printed size wins, because the printed sizes are often off.
 */
function literalAt(lines: readonly ExampleLine[], i: number, side: 'C' | 'S', size: number) {
  const first = lines[i]
  if (first?.side === side && Buffer.byteLength(first.text) > size && continues(first.text.slice(size)))
    return { literal: first.text.slice(0, size), next: i + 1, rest: first.text.slice(size) }
  let best = { end: i, distance: size }
  for (let j = i; j < lines.length && (lines[j] as ExampleLine).side === side; j++) {
    const end = j + 1
    const next = lines[end]
    // a boundary where the command visibly goes on (or the example ends) beats one inside the literal's text
    const structural = !next || next.side !== side || continues(next.text) || next.text === ''
    const distance = Math.abs(bytes(lines.slice(i, end)) - size) + (structural ? 0 : 0.5)
    if (distance < best.distance) best = { end, distance }
  }
  const literal = lines
    .slice(i, best.end)
    .map((l) => `${l.text}\r\n`)
    .join('')
  // the command's own CRLF may be the one after the last literal line
  const exact = Buffer.byteLength(literal) - 2 === size
  return { literal: exact ? literal.slice(0, -2) : literal, next: best.end, rest: null }
}

/** Reassembles example lines of one RFC into entries. */
export function harvest(rfc: number, rfcText: string): CorpusEntry[] {
  const lines = exampleLines(rfcText)
  const out: CorpusEntry[] = []
  let i = 0
  while (i < lines.length) {
    const first = lines[i] as ExampleLine
    i++
    if (first.text.trim() === '') continue
    let text = first.text.trimStart()
    const fixed: [number, number][] = []
    for (;;) {
      const marker = LITERAL.exec(text)
      if (marker) {
        if (first.side === 'C') while (lines[i]?.side === 'S' && lines[i]?.text.startsWith('+')) i++
        const size = Number(marker[2])
        const { literal, next, rest } = literalAt(lines, i, first.side, size)
        i = next
        const real = Buffer.byteLength(literal)
        if (real !== size) {
          fixed.push([size, real])
          text = `${text.slice(0, marker.index)}${marker[1]}{${real}${marker[3]}}`
        }
        text += `\r\n${literal}`
        if (rest !== null) {
          text += rest
          continue
        }
        const after = lines[i]
        if (after && after.side === first.side && continues(after.text)) {
          text += after.text
          i++
          continue
        }
        break
      }
      const next = lines[i]
      if (!next || next.side !== first.side || openParens(text.slice(text.lastIndexOf('\n') + 1)) <= 0) break
      text = join(text, next.text.trimStart())
      i++
    }
    out.push({
      id: `rfc${rfc}:${first.line}`,
      rfc,
      side: first.side,
      text,
      ...(fixed.length ? { fixedLiterals: fixed } : {}),
    })
  }
  return out
}

export type Fetcher = (url: string) => Promise<string>

const defaultFetch: Fetcher = async (url) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res.text()
}

/** RFC texts are cached in `dir`; missing ones are fetched from rfc-editor.org. */
export async function loadRfc(n: number, dir: string, get: Fetcher = defaultFetch): Promise<string> {
  const file = path.join(dir, `rfc${n}.txt`)
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8')
  const text = await get(`https://www.rfc-editor.org/rfc/rfc${n}.txt`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, text)
  return text
}

/** IMAP4rev2, rev1 and every extension in scope (08 §2). */
export const IMAP_RFCS = [
  9051, 3501, 2177, 2342, 2971, 3348, 3502, 3516, 3691, 4314, 4315, 4466, 4469, 4731, 4959, 4978, 5032, 5161, 5182,
  5256, 5258, 5267, 5464, 5465, 5530, 5819, 5957, 6154, 6851, 7162, 7377, 7628, 7888, 7889, 8438, 8474, 8508, 8514,
  8970, 9208, 9394, 9585, 9586, 9590, 9698, 9738, 9755, 10022,
]

/** usage: node tools/imap-corpus/harvest.ts [--cache conformance/work/rfc] [--out conformance/imap/corpus/rfc.json] */
export async function main(argv: string[], get?: Fetcher): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      cache: { type: 'string', default: 'conformance/work/rfc' },
      out: { type: 'string', default: 'conformance/imap/corpus/rfc.json' },
    },
  })
  const entries: CorpusEntry[] = []
  for (const n of IMAP_RFCS) entries.push(...harvest(n, await loadRfc(n, values.cache, get)))
  fs.mkdirSync(path.dirname(values.out), { recursive: true })
  fs.writeFileSync(values.out, `${JSON.stringify(entries, null, 1)}\n`)
  process.stdout.write(`harvested ${entries.length} examples from ${IMAP_RFCS.length} RFCs into ${values.out}\n`)
  return 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
