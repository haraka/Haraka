import fs from 'node:fs'
import path from 'node:path'

export interface EnglishPages {
  /** A glob relative to docs/. */
  readonly pages: string
  readonly reason: string
}

export interface ExternalLabel {
  /** Text of a label that is not Haraka's own: a path clause that contains it, or a bold or italic span equal to it. */
  readonly text: string
  readonly reason: string
}

export interface Scope {
  /** Tiers whose twins must all exist; a tier not listed or `required: false` may lack twins. */
  readonly tiers: Readonly<Record<string, { readonly required: boolean }>>
  /** Whether comments in a code block may differ between a page and its twin. */
  readonly codeComments: 'english' | 'translated'
  /** What follows a link to an English page in a twin: "en anglais". */
  readonly englishOnlyNote: string
  readonly labels: {
    /** What an English page label that matches no catalog message does: `warn` prints it, `error` fails the check. */
    readonly drift: 'warn' | 'error'
    readonly external: readonly ExternalLabel[]
  }
  /** English pages that have a twin, relative to docs/, with their tier. */
  readonly pages: Readonly<Record<string, number>>
  readonly english: readonly EnglishPages[]
}

export const DOCS = 'docs'
export const TWIN_DIR = 'fr-CA'
export const SCOPE_FILE = path.join(import.meta.dirname, '..', '..', DOCS, 'l10n', 'scope.json')

export const loadScope = (file = SCOPE_FILE): Scope => JSON.parse(fs.readFileSync(file, 'utf8')) as Scope

const markdownIn = (docs: string, pattern: string): string[] =>
  fs.globSync(pattern, { cwd: docs }).filter((f) => f.endsWith('.md'))

/** Every Markdown page of docs/ that has no twin tree: all but docs/fr-CA. */
export const englishPages = (docs: string): string[] =>
  fs
    .globSync('**/*.md', { cwd: docs })
    .filter((f) => !f.startsWith(`${TWIN_DIR}/`))
    .sort()

/** The twins on disk, as the English page each answers. */
export const twinPages = (docs: string): string[] =>
  fs.existsSync(path.join(docs, TWIN_DIR)) ? fs.globSync('**/*.md', { cwd: path.join(docs, TWIN_DIR) }).sort() : []

/** Problems of scope.json against the pages on disk: unclassified, twice classified, missing and stale entries. */
export function scopeProblems(docs: string, scope: Scope): string[] {
  const out: string[] = []
  const all = englishPages(docs)
  const claimed = new Map<string, string[]>()
  const claim = (page: string, by: string) => claimed.set(page, [...(claimed.get(page) ?? []), by])
  for (const [page, tier] of Object.entries(scope.pages)) {
    if (!all.includes(page)) out.push(`scope.json: page "${page}" does not exist in docs/`)
    else claim(page, `pages "${page}"`)
    if (!Object.hasOwn(scope.tiers, String(tier)))
      out.push(`scope.json: page "${page}" has tier ${tier}, which tiers does not list`)
  }
  for (const { pages, reason } of scope.english) {
    const found = markdownIn(docs, pages).filter((f) => !f.startsWith(`${TWIN_DIR}/`))
    if (found.length === 0) out.push(`scope.json: english "${pages}" matches no page`)
    if (reason.trim() === '') out.push(`scope.json: english "${pages}" has no reason`)
    for (const f of found) claim(f, `english "${pages}"`)
  }
  for (const page of all) {
    const by = claimed.get(page) ?? []
    if (by.length === 0) out.push(`scope.json: docs/${page} is in neither pages nor english`)
    if (by.length > 1) out.push(`scope.json: docs/${page} is claimed twice: ${by.join(', ')}`)
  }
  return out
}
