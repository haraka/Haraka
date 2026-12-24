import type { Message } from '../../packages/kernel/haraka/src/i18n/index.ts'
import type { NamespaceCatalogs } from '../i18n/catalog.ts'
import type { Span } from './inline.ts'
import { squash } from './markdown.ts'

// UI labels quoted in the docs. A quoted label is a step of a `Settings → X → Y` path or a bold or italic span; it is
// a Haraka label when an English catalog message equals it. The French page must then quote the fr-CA message.

export interface CatalogLabel {
  /** The fr-CA messages of every catalog message whose English text is the label. */
  readonly fr: Set<string>
  /** `namespace:key` of those messages. */
  readonly from: string[]
}

export type LabelCatalog = ReadonlyMap<string, CatalogLabel>

export interface Label {
  readonly kind: 'path' | 'bold' | 'italic'
  /** The steps of a path; one entry for a span. */
  readonly segments: readonly string[]
  /** The text around a path from the previous to the next punctuation mark, or the span text. */
  readonly clause: string
}

const ARROW = '→'
const BOUNDARY = ';(),:'
const MAX_STEP_WORDS = 8

/** Label text as compared: white space squashed, a trailing ellipsis or colon removed. */
export function normalizeLabel(text: string): string {
  let t = squash(text)
  for (;;) {
    const next = t.endsWith('...') ? t.slice(0, -3) : t.endsWith('…') || t.endsWith(':') ? t.slice(0, -1) : t
    if (next === t) return t.trim()
    t = next.trim()
  }
}

/** Every plain catalog message by its English text; plural forms pair `one` with `one` and `other` with `other`. */
export function buildLabelCatalog(catalogs: readonly NamespaceCatalogs[]): LabelCatalog {
  const out = new Map<string, CatalogLabel>()
  const add = (en: string, fr: string | undefined, from: string) => {
    if (en.includes('{') || fr?.includes('{')) return
    const key = normalizeLabel(en)
    if (key === '') return
    const entry = out.get(key) ?? { fr: new Set<string>(), from: [] }
    if (fr !== undefined) entry.fr.add(normalizeLabel(fr))
    entry.from.push(from)
    out.set(key, entry)
  }
  for (const { name, en, fr } of catalogs)
    for (const [key, message] of Object.entries(en)) {
      const french: Message | undefined = fr?.[key]
      const where = `${name}:${key}`
      if (typeof message === 'string') add(message, typeof french === 'string' ? french : undefined, where)
      else
        for (const form of ['one', 'other', 'many'] as const) {
          const text = message[form]
          if (text !== undefined) add(text, typeof french === 'object' ? french[form] : undefined, where)
        }
    }
  return out
}

const isBoundary = (t: string, i: number): boolean =>
  BOUNDARY.includes(t[i] as string) || (t[i] === '.' && (i + 1 === t.length || t[i + 1] === ' '))

const lastBoundary = (t: string, before: number): number => {
  for (let i = before - 1; i >= 0; i--) if (isBoundary(t, i)) return i
  return -1
}

const nextBoundary = (t: string, from: number): number => {
  for (let i = from; i < t.length; i++) if (isBoundary(t, i)) return i
  return t.length
}

const hasBoundary = (t: string, from: number, to: number): boolean => {
  for (let i = from; i < to; i++) if (isBoundary(t, i)) return true
  return false
}

const wordCount = (text: string): number => (text.trim() === '' ? 0 : text.trim().split(' ').length)

/** The longest run of words of `words` (a suffix or a prefix) that is a catalog label; undefined when none is. */
function longestMatch(words: string[], catalog: LabelCatalog, from: 'end' | 'start'): string | undefined {
  for (let n = Math.min(words.length, MAX_STEP_WORDS); n >= 1; n--) {
    const run = (from === 'end' ? words.slice(words.length - n) : words.slice(0, n)).join(' ')
    if (catalog.has(normalizeLabel(run))) return run
  }
  return undefined
}

/** The quoted labels of one block of plain text with its emphasis spans. */
export function extractLabels(text: string, spans: readonly Span[], catalog: LabelCatalog): Label[] {
  const out: Label[] = []
  const arrows: number[] = []
  for (let i = text.indexOf(ARROW); i >= 0; i = text.indexOf(ARROW, i + 1)) arrows.push(i)
  const chains: number[][] = []
  for (const at of arrows) {
    const chain = chains.at(-1)
    const prev = chain?.at(-1)
    if (
      chain &&
      prev !== undefined &&
      !hasBoundary(text, prev, at) &&
      wordCount(text.slice(prev + 1, at)) <= MAX_STEP_WORDS
    )
      chain.push(at)
    else chains.push([at])
  }
  const covered: [number, number][] = []
  for (const chain of chains) {
    const first = chain[0] as number
    const last = chain.at(-1) as number
    const clauseStart = lastBoundary(text, first) + 1
    const clauseEnd = nextBoundary(text, last)
    const pre = text.slice(clauseStart, first).trimEnd()
    const preSpan = spans.find((s) => s.end === clauseStart + pre.length && s.start >= clauseStart)
    const head = preSpan
      ? text.slice(preSpan.start, preSpan.end)
      : (longestMatch(pre.trim().split(' '), catalog, 'end') ?? pre.trim().split(' ').at(-1) ?? '')
    covered.push([preSpan ? preSpan.start : clauseStart + pre.length - head.length, clauseEnd])
    const steps = [head]
    for (let k = 0; k + 1 < chain.length; k++) steps.push(text.slice((chain[k] as number) + 1, chain[k + 1]).trim())
    const postRaw = text.slice(last + 1, clauseEnd)
    const post = postRaw.trim()
    const postStart = last + 1 + (postRaw.length - postRaw.trimStart().length)
    const postSpan = spans.find((s) => s.start === postStart)
    const words = post.split(' ')
    steps.push(
      postSpan
        ? text.slice(postSpan.start, postSpan.end)
        : (longestMatch(words, catalog, 'start') ?? words.slice(0, MAX_STEP_WORDS / 2).join(' ')),
    )
    out.push({ kind: 'path', segments: steps.map(squash), clause: squash(text.slice(clauseStart, clauseEnd)) })
  }
  for (const span of spans) {
    if (covered.some(([from, to]) => span.start >= from && span.end <= to)) continue
    const label = squash(text.slice(span.start, span.end))
    out.push({ kind: span.kind, segments: [label], clause: label })
  }
  return out
}

const joined = (label: Label): string => label.segments.join(` ${ARROW} `)

export interface Expectation {
  /** The label as the English page writes it. */
  readonly english: string
  readonly kind: Label['kind']
  /** Per step, the fr-CA messages that equal it. */
  readonly french: readonly (readonly string[])[]
  readonly from: readonly string[]
}

export interface Reading {
  /** Labels that are Haraka's own, matched to the catalog; the French page must quote them. */
  readonly expected: Expectation[]
  /** Steps of a path that matches the catalog in part: the others are drift. A path with no catalog step is not told from prose. */
  readonly unmatched: string[]
  /** The `external` entries that exempted a label. */
  readonly exempted: Set<string>
  /** One line per label for a person reading: matched, drift, unknown or external. */
  readonly lines: string[]
}

/** Matches the labels of an English page to the catalog; labels the scope calls external are left out. */
export function readLabels(
  labels: readonly Label[],
  catalog: LabelCatalog,
  external: readonly { readonly text: string }[],
): Reading {
  const expected: Expectation[] = []
  const unmatched: string[] = []
  const exempted = new Set<string>()
  const lines: string[] = []
  for (const label of labels) {
    const exempt = external.find((e) =>
      label.kind === 'path' ? label.clause.includes(e.text) : label.clause === e.text,
    )
    if (exempt) {
      exempted.add(exempt.text)
      lines.push(`external: ${joined(label)} (${exempt.text})`)
      continue
    }
    const found = label.segments.map((s) => catalog.get(normalizeLabel(s)))
    if (found.every((f) => f !== undefined)) {
      const expectation = {
        english: joined(label),
        kind: label.kind,
        french: found.map((f) => [...(f as CatalogLabel).fr]),
        from: found.flatMap((f) => (f as CatalogLabel).from),
      }
      expected.push(expectation)
      const french = spellings(expectation)[0] ?? '(no fr-CA message)'
      lines.push(`matched: ${expectation.english} = ${french} (${expectation.from.slice(0, 2).join(', ')})`)
    } else if (label.kind === 'path' && found.some((f) => f !== undefined)) {
      for (const [i, f] of found.entries()) if (!f) unmatched.push(`${label.segments[i]} (in "${joined(label)}")`)
      lines.push(`drift: ${joined(label)}`)
    } else lines.push(`unknown: ${joined(label)}`)
  }
  return { expected, unmatched, exempted, lines }
}

/** The French spellings a path or span may take: the product of the fr-CA messages of its steps. */
export function spellings(expectation: Expectation): string[] {
  let all: string[][] = [[]]
  for (const options of expectation.french) {
    if (options.length === 0) return []
    all = all.flatMap((prefix) => options.map((o) => [...prefix, o]))
  }
  return all.map((steps) => steps.join(` ${ARROW} `))
}

/** Expectations the French text does not meet: a path is a substring of `haystack`, a span equals one of `spans`. */
export function missingLabels(
  expected: readonly Expectation[],
  haystack: string,
  spans: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const e of expected) {
    const key = `${e.kind}:${e.english}`
    if (seen.has(key)) continue
    seen.add(key)
    const options = spellings(e)
    if (options.length === 0) continue
    const present = e.kind === 'path' ? options.some((o) => haystack.includes(o)) : options.some((o) => spans.has(o))
    if (!present)
      out.push(
        `labels: "${e.english}" is « ${options[0]} » in the catalog (${e.from.slice(0, 2).join(', ')}); the twin does not quote it`,
      )
  }
  return out
}
