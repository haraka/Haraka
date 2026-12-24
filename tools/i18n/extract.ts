import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Finds the text a person reads that is written into source as a literal. TypeScript 7 has no JS compiler API, so the
// parse comes from Biome: GritQL plugins (rules/*.grit) report the spans of JSX text, text-bearing JSX attributes,
// string literals and template literals, and the classification of each span happens here, on the source text. Three
// more rules report what makes text depend on the host's locale: Intl formatters built at module load, locale-aware
// calls without a locale, and a hard-coded English locale.

export type Kind = 'jsx-text' | 'jsx-attr' | 'literal' | 'template' | 'module-intl' | 'locale-call' | 'locale-literal'

export interface Hit {
  readonly file: string
  readonly line: number
  readonly kind: Kind
  /** The literal's text, white space collapsed; the unit the survey counts. */
  readonly text: string
  /** The source line the literal starts on, trimmed, with runs of white space as one space; what allowed.json matches. */
  readonly source: string
}

interface Position {
  readonly line: number
  readonly column: number
}

interface Span {
  readonly kind: Kind
  readonly start: Position
  readonly end: Position
}

const RULES = path.join(import.meta.dirname, 'rules')
const KINDS = ['jsx-text', 'jsx-attr', 'literal', 'template', 'module-intl', 'locale-call', 'locale-literal'] as const
const RULE_FILES: Readonly<Record<Kind, string>> = {
  'jsx-text': 'jsx-text.grit',
  'jsx-attr': 'jsx-attr.grit',
  literal: 'literal.grit',
  template: 'template.grit',
  'module-intl': 'module-intl.grit',
  'locale-call': 'locale-call.grit',
  'locale-literal': 'locale-literal.grit',
}

const biomeBin = () => path.join(import.meta.dirname, '..', '..', 'node_modules', '.bin', 'biome')

/** The spans the GritQL rules report, per file path as Biome printed it. One Biome run for all files. */
export function biomeSpans(files: readonly string[], cwd: string): Map<string, Span[]> {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-biome-'))
  try {
    // plugin paths are relative to the config file; the rules stay in tools/i18n, so the config is written beside the run
    const plugins = KINDS.map((kind) => path.join(RULES, RULE_FILES[kind]))
    fs.writeFileSync(
      path.join(config, 'biome.json'),
      JSON.stringify({
        root: true,
        plugins,
        linter: { enabled: true, rules: { preset: 'none' } },
        vcs: { enabled: false },
      }),
    )
    const run = spawnSync(
      biomeBin(),
      ['lint', `--config-path=${config}`, '--reporter=json', '--max-diagnostics=none', ...files],
      { cwd, encoding: 'utf8', maxBuffer: 1 << 30 },
    )
    const first = run.stdout.indexOf('\n')
    const report = JSON.parse(first < 0 ? run.stdout : run.stdout.slice(0, first)) as {
      diagnostics: { category: string; message: string; location: { path: string; start: Position; end: Position } }[]
    }
    const out = new Map<string, Span[]>()
    for (const d of report.diagnostics) {
      // a source's own biome-ignore comments are reported as unused when their rule is off
      if (d.category !== 'plugin') continue
      const file = path.resolve(cwd, d.location.path)
      const list = out.get(file) ?? []
      list.push({ kind: d.message as Kind, start: d.location.start, end: d.location.end })
      out.set(file, list)
    }
    return out
  } finally {
    fs.rmSync(config, { recursive: true, force: true })
  }
}

const lineStartsOf = (source: string): number[] => {
  const starts = [0]
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}

/** Biome counts columns in code points. */
function offsetAt(source: string, starts: readonly number[], at: Position): number {
  let i = starts[at.line - 1] as number
  for (let column = 1; column < at.column; column++) {
    const code = source.charCodeAt(i)
    i += code >= 0xd800 && code <= 0xdbff ? 2 : 1
  }
  return i
}

const isLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

/** The longest run of ASCII letters in `text`. */
function longestWord(text: string): number {
  let best = 0
  let run = 0
  for (let i = 0; i < text.length; i++) {
    run = isLetter(text.charCodeAt(i)) ? run + 1 : 0
    if (run > best) best = run
  }
  return best
}

const collapse = (text: string): string => text.split(/\s+/).filter(Boolean).join(' ')

/** `text` without `&name;` and `&#n;` character references. */
function withoutEntities(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const end = text[i] === '&' ? text.indexOf(';', i) : -1
    if (end > i && end - i <= 10) i = end
    else out += text[i]
  }
  return out
}

/** Stands for a `${…}` expression in {@link staticText}, so it never counts as white space of the text. */
const HOLE = '\u0001'

/** The template literal with each `${…}` expression replaced by {@link HOLE}. */
function staticText(template: string): string {
  let out = ''
  let depth = 0
  for (let i = 1; i < template.length - 1; i++) {
    const c = template[i]
    if (c === '\\') i++
    else if (depth === 0 && c === '$' && template[i + 1] === '{') {
      depth = 1
      i++
      out += HOLE
    } else if (depth > 0) depth += c === '{' ? 1 : c === '}' ? -1 : 0
    else out += c
  }
  return out
}

/** Calls whose string arguments are text for a person. */
const SINKS = new Set(['notify', 'setError', 'setNotice', 'confirm', 'prompt', 'alert', 'showError', 'toast'])

/** Methods that take a technical string: a pattern, a key, a selector, an event name, a separator. */
const TECHNICAL_METHODS = new Set([
  'includes',
  'startsWith',
  'endsWith',
  'split',
  'join',
  'indexOf',
  'lastIndexOf',
  'replace',
  'replaceAll',
  'match',
  'matchAll',
  'test',
  'has',
  'get',
  'set',
  'add',
  'delete',
  'querySelector',
  'querySelectorAll',
  'getAttribute',
  'setAttribute',
  'removeAttribute',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'localeCompare',
  'padStart',
  'padEnd',
  'repeat',
  'append',
  'getItem',
  'setItem',
  'removeItem',
  'createElement',
  'matches',
  'closest',
  'toggle',
  'remove',
  'contains',
  'getElementById',
  'postMessage',
  'normalize',
  'fromEntries',
  'hasOwn',
  'getOwnPropertyDescriptor',
  'defineProperty',
  'on',
  'once',
  'off',
  'emit',
])

const COMPARISONS = ['===', '!==', '==', '!=']

/** The identifier that ends `before` (white space skipped), or ''. */
function wordBefore(before: string): string {
  let end = before.length
  while (end > 0 && (before[end - 1] === ' ' || before[end - 1] === '\n')) end--
  let start = end
  while (start > 0 && /[\w$]/.test(before[start - 1] as string)) start--
  return before.slice(start, end)
}

/** Where a literal stands: the text before and after it on its statement. */
interface Around {
  readonly before: string
  readonly after: string
}

function isComparison({ before, after }: Around): boolean {
  const b = before.trimEnd()
  const a = after.trimStart()
  return (
    COMPARISONS.some((op) => b.endsWith(op) || a.startsWith(op)) ||
    wordBefore(b) === 'case' ||
    (b.endsWith('[') && a.startsWith(']'))
  )
}

/** The name of the call a literal is the first argument of, or ''. */
function callBefore({ before }: Around): { name: string; method: boolean } {
  const b = before.trimEnd()
  if (!b.endsWith('(')) return { name: '', method: false }
  const head = b.slice(0, -1)
  const name = wordBefore(head)
  return {
    name,
    method: head
      .trimEnd()
      .slice(0, -name.length || undefined)
      .endsWith('.'),
  }
}

function textOfLiteral(value: string, around: Around): boolean {
  if (longestWord(value) < 2 || isComparison(around)) return false
  const { name, method } = callBefore(around)
  if (SINKS.has(name)) return true
  if (name === 'import' || name === 'require' || (method && TECHNICAL_METHODS.has(name))) return false
  const trimmed = value.trim()
  if (trimmed.includes('://') || '/#.@'.includes(trimmed[0] as string)) return false
  if (!trimmed.includes(' ') && (trimmed.includes('/') || trimmed.includes('+'))) return false
  return (
    trimmed.includes(' ') ||
    (trimmed.length > 2 &&
      trimmed[0] === (trimmed[0] as string).toUpperCase() &&
      isLetter(trimmed.charCodeAt(0)) &&
      trimmed[1] === (trimmed[1] as string).toLowerCase())
  )
}

function textOfTemplate(text: string): boolean {
  const trimmed = text.replaceAll(HOLE, ' ').trim()
  if (longestWord(trimmed) < 3 || trimmed.includes('://') || '/#.@'.includes(trimmed[0] as string)) return false
  const words = text.split(HOLE).join('')
  return words.includes(' ') || (isLetter(words.charCodeAt(0)) && words[0] === (words[0] as string).toUpperCase())
}

/** The text of each top-level argument of the call that ends `call`. */
function argumentsOf(call: string): string[] {
  const args: string[] = []
  let depth = 0
  let quote = ''
  let start = call.indexOf('(') + 1
  for (let i = start; i < call.length; i++) {
    const c = call[i] as string
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
    } else if (c === '"' || c === "'" || c === '`') quote = c
    else if (c === '(' || c === '[' || c === '{') depth++
    else if (depth > 0 && (c === ')' || c === ']' || c === '}')) depth--
    else if (c === ',' && depth === 0) {
      args.push(call.slice(start, i).trim())
      start = i + 1
    } else if (c === ')' && depth === 0) {
      const last = call.slice(start, i).trim()
      if (last) args.push(last)
      return args
    }
  }
  return args
}

/** Whether a `toLocale*String` or `localeCompare` call names the locale it formats or compares in. */
function hasLocaleArgument(call: string): boolean {
  const index = call.includes('.localeCompare(') ? 1 : 0
  const locale = argumentsOf(call)[index]
  return locale !== undefined && locale !== 'undefined' && locale !== '[]'
}

/** The hit a span is, if it reads as text for a person. */
export function classify(source: string, file: string, span: Span, starts = lineStartsOf(source)): Hit | undefined {
  const from = offsetAt(source, starts, span.start)
  const to = offsetAt(source, starts, span.end)
  const raw = source.slice(from, to)
  const around: Around = {
    before: source.slice(Math.max(0, from - 60), from),
    after: source.slice(to, to + 12),
  }
  let text: string
  let anchor = from
  if (span.kind === 'module-intl' || span.kind === 'locale-literal') {
    text = collapse(raw)
  } else if (span.kind === 'locale-call') {
    if (hasLocaleArgument(raw)) return undefined
    text = collapse(raw)
  } else if (span.kind === 'jsx-text') {
    text = collapse(raw)
    if (longestWord(withoutEntities(text)) < 2) return undefined
    anchor = from + (raw.length - raw.trimStart().length)
  } else if (span.kind === 'jsx-attr') {
    const value = raw.slice(raw.indexOf('=') + 1).trim()
    text = collapse(value.slice(1, -1))
    if (longestWord(text) < 2) return undefined
  } else if (span.kind === 'literal') {
    text = collapse(raw.slice(1, -1))
    if (!textOfLiteral(text, around)) return undefined
  } else {
    text = collapse(raw.slice(1, -1))
    if (!textOfTemplate(staticText(raw))) return undefined
  }
  const line = offsetLine(starts, anchor)
  const lineText = source.slice(
    starts[line] as number,
    source.indexOf('\n', anchor) < 0 ? undefined : source.indexOf('\n', starts[line] as number),
  )
  return { file, line: line + 1, kind: span.kind, text, source: collapse(lineText) }
}

/** The index of the line holding `offset`. */
function offsetLine(starts: readonly number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if ((starts[mid] as number) <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** Every hit in `files` (paths relative to `root`), by file then line. */
export function findHits(root: string, files: readonly string[]): Hit[] {
  const sorted = [...files].sort()
  const spans = biomeSpans(
    sorted.map((f) => path.resolve(root, f)),
    root,
  )
  const hits: Hit[] = []
  for (const file of sorted) {
    const found = spans.get(path.resolve(root, file))
    if (!found) continue
    const source = fs.readFileSync(path.resolve(root, file), 'utf8')
    const starts = lineStartsOf(source)
    const lines = found
      .map((span) => classify(source, file, span, starts))
      .filter((hit): hit is Hit => hit !== undefined)
      .sort((a, b) => a.line - b.line)
    hits.push(...lines)
  }
  return hits
}
