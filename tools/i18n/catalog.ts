import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Catalog, Message } from '../../packages/kernel/haraka/src/i18n/index.ts'
import { loadCatalogs, loadedCatalog, namespaces, placeholders } from '../../packages/kernel/haraka/src/i18n/index.ts'

// The completeness checks of the message catalogs: pure functions over plain objects, so the test can run them on
// fixtures and on the registered namespaces alike. Each returns problems as `<namespace>: <key>: <what is wrong>`.

export interface NamespaceCatalogs {
  readonly name: string
  readonly en: Catalog
  /** The loaded fr-CA catalog, undefined when none is registered. */
  readonly fr: Catalog | undefined
  readonly dynamicPrefixes?: readonly string[]
}

export interface BannedEntry {
  readonly id: string
  readonly pattern: string
  readonly flags: string
  readonly use: string
  readonly reason: string
  /** Phrases that may contain the pattern. */
  readonly allow: readonly string[]
}

export interface GlossaryRow {
  readonly en: string
  readonly fr: string
  readonly forbidden: readonly string[]
  readonly partOfSpeech: string
  readonly note: string
  readonly source: string
}

export interface Context {
  readonly banned: readonly BannedEntry[]
  readonly glossary: readonly GlossaryRow[]
  /** Every string literal that product code (not a catalog or a test) contains. */
  readonly used: ReadonlySet<string>
}

export type ReviewStatus = 'agent' | 'community'

const NO_BREAK = '\u00a0'
const SPACES = new Set([' ', NO_BREAK, '\u202f', '\u2009'])

/** The forms of a message: itself, or each plural form. */
export const formsOf = (message: Message): string[] =>
  (typeof message === 'string' ? [message] : [message.one, message.other, message.many]).filter(
    (form): form is string => typeof form === 'string',
  )

/** Text as the banned patterns see it: accents removed, typographic apostrophes and no-break spaces plain. */
export function fold(text: string, keepAccents = false): string {
  let out = ''
  for (const c of text.normalize(keepAccents ? 'NFC' : 'NFD')) {
    const code = c.codePointAt(0) as number
    if (!keepAccents && code >= 0x300 && code <= 0x36f) continue
    if (c === '\u2019') out += "'"
    else out += SPACES.has(c) ? ' ' : c
  }
  return out
}

const isWordChar = (c: string | undefined) => c !== undefined && c.toLowerCase() !== c.toUpperCase()

const PACKAGE_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-_./@'

/**
 * Whether the token around `at` is an identifier, not a word: an npm package name or an address (lowercase ASCII with
 * `/`, `@` or two hyphens, or `haraka-…`), a dotted id (`dav.inbox`) or a `$keyword`.
 */
function isPackageName(hay: string, at: number, end: number): boolean {
  let from = at
  while (from > 0 && !' ()[]«»"\'`,;:!?'.includes(hay[from - 1] as string)) from--
  let to = end
  while (to < hay.length && !' ()[]«»"\'`,;:!?'.includes(hay[to] as string)) to++
  let token = hay.slice(from, to)
  while (token.endsWith('.')) token = token.slice(0, -1)
  if (token.startsWith('$')) return true
  const hyphens = token.split('-').length - 1
  const dots = token.split('.').length - 1
  return (
    [...token].every((c) => PACKAGE_CHARS.includes(c)) &&
    (token.includes('/') || token.includes('@') || hyphens >= 2 || dots >= 1 || token.startsWith('haraka-'))
  )
}

/**
 * Whether `text` holds `term` between non-letters, case-insensitively; `loose` also ignores accents. Without `loose`, a
 * term inside a package name (`haraka-plugin-dkim`) is not the term.
 */
function hasTerm(text: string, term: string, loose: boolean): boolean {
  const normal = (s: string) => fold(s, !loose).toLowerCase()
  const hay = normal(text)
  const needle = normal(term)
  for (let at = hay.indexOf(needle); at >= 0 && needle !== ''; at = hay.indexOf(needle, at + 1)) {
    if (isWordChar(hay[at - 1]) || isWordChar(hay[at + needle.length])) continue
    if (!loose && isPackageName(hay, at, at + needle.length)) continue
    return true
  }
  return false
}

/** The fr-CA typography mistakes of one plain text: spaces around punctuation, quotes, apostrophes, ellipses. */
export function typography(text: string): string[] {
  const out: string[] = []
  const at = (i: number) => text[i]
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c === "'") out.push("use ’, not '")
    else if (c === '"' || c === '“' || c === '”') out.push('use « » for quotation marks')
    else if (c === '.' && text.startsWith('...', i)) out.push('use … for an ellipsis')
    else if (c === ':' && i > 0 && (i + 1 === text.length || at(i + 1) === ' ') && at(i - 1) !== NO_BREAK)
      out.push(at(i - 1) === ' ' ? 'a no-break space goes before :, not a plain one' : 'a no-break space goes before :')
    else if ((c === ';' || c === '!' || c === '?') && SPACES.has(at(i - 1) as string)) out.push(`no space before ${c}`)
    else if (c === '«' && at(i + 1) !== NO_BREAK) out.push('a no-break space goes after «')
    else if (c === '»' && at(i - 1) !== NO_BREAK) out.push('a no-break space goes before »')
    else if (c === '%' && (isDigit(at(i - 1)) || at(i - 1) === '}' || at(i - 1) === ' '))
      out.push('a no-break space goes before %')
    else if (c === ' ' && at(i + 1) === ' ') out.push('two spaces in a row')
  }
  if (text !== text.trim()) out.push('leading or trailing white space')
  return [...new Set(out)]
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9'

const compile = (entry: BannedEntry): RegExp => {
  if (!entry.flags.includes('u') || entry.flags.includes('g') || entry.flags.includes('y'))
    throw new Error(`banned pattern ${entry.id}: flags must include u and exclude g and y`)
  return new RegExp(entry.pattern, entry.flags)
}

/** The banned entries a French text matches, after the entry's own allowed phrases are blanked out. */
export function bannedHits(text: string, banned: readonly BannedEntry[]): BannedEntry[] {
  const folded = fold(text)
  return banned.filter((entry) => {
    let hay = folded
    for (const phrase of entry.allow) hay = hay.replaceAll(fold(phrase), ' ')
    return compile(entry).test(hay)
  })
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x))

/** The English words a glossary row governs: `junk / spam` is two, `mailbox (folder)` is `mailbox`. */
function termsOf(en: string): string[] {
  return en.split(' / ').map((term) => {
    const paren = term.indexOf(' (')
    return paren < 0 ? term : term.slice(0, paren)
  })
}

/** Glossary violations of a French text: a forbidden word of a row whose English term the English texts use. */
export function glossaryProblems(english: string[], french: string, glossary: readonly GlossaryRow[]): string[] {
  const out: string[] = []
  for (const { row, recommended } of governing(english, glossary))
    for (const word of row.forbidden)
      if (hasTerm(french, word, false) && !recommended.some((fr) => hasTerm(fr, word, false)))
        out.push(`glossary: "${row.en}" is "${row.fr}", not "${word}"`)
  return out
}

/** Glossary rows whose English term occurs in `english`, with the French terms the rows of that word recommend. */
function governing(english: string[], glossary: readonly GlossaryRow[]): { row: GlossaryRow; recommended: string[] }[] {
  const matching = glossary.filter((row) => termsOf(row.en).some((term) => english.some((e) => hasTerm(e, term, true))))
  return matching.map((row) => ({ row, recommended: matching.map((m) => m.fr) }))
}

/** Problems of one namespace's fr-CA catalog against its English one. */
export function checkNamespace({ name, en, fr, dynamicPrefixes = [] }: NamespaceCatalogs, ctx: Context): string[] {
  const out: string[] = []
  const problem = (key: string, what: string) => out.push(`${name}: ${key}: ${what}`)
  if (fr === undefined) return [`${name}: no fr-CA catalog registered`]
  for (const key of Object.keys(en)) {
    const english = en[key] as Message
    if (!Object.hasOwn(fr, key)) {
      problem(key, 'missing in fr-CA')
      continue
    }
    const french = fr[key] as Message
    if ((typeof english === 'string') !== (typeof french === 'string')) {
      problem(key, 'fr-CA is not the same kind of message as en (plain or plural)')
      continue
    }
    if (typeof english !== 'string' && typeof french !== 'string') {
      for (const form of ['one', 'other'] as const) {
        if (!english[form]) problem(key, `en has no ${form} form`)
        if (!french[form]) problem(key, `fr-CA has no ${form} form`)
      }
    }
    if (!sameSet(placeholders(english), placeholders(french)))
      problem(
        key,
        `placeholders differ: en {${placeholders(english).join(', ')}}, fr-CA {${placeholders(french).join(', ')}}`,
      )
    for (const form of formsOf(french)) {
      if (form === '') problem(key, 'empty text')
      for (const what of typography(form)) problem(key, what)
      for (const entry of bannedHits(form, ctx.banned)) problem(key, `${entry.id}: use ${entry.use}`)
      for (const what of glossaryProblems(formsOf(english), form, ctx.glossary)) problem(key, what)
    }
    if (!dynamicPrefixes.some((p) => key.startsWith(p)) && !ctx.used.has(key)) problem(key, 'unused key')
  }
  for (const key of Object.keys(fr)) if (!Object.hasOwn(en, key)) problem(key, 'in fr-CA but not in en')
  return out
}

/** Problems of every namespace, in namespace order. */
export const checkCatalogs = (namespaces: readonly NamespaceCatalogs[], ctx: Context): string[] =>
  namespaces.flatMap((n) => checkNamespace(n, ctx))

/** Rows of an RFC 4180 CSV text. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  if (field !== '' || row.length) rows.push([...row, field])
  return rows
}

export const GLOSSARY_COLUMNS = ['en', 'fr-CA', 'forbidden', 'part of speech', 'note', 'source']

/** The glossary rows; the header must be the six columns. */
export function parseGlossary(text: string): GlossaryRow[] {
  const [header, ...rows] = parseCsv(text)
  if (header?.join() !== GLOSSARY_COLUMNS.join())
    throw new Error(`glossary header must be ${GLOSSARY_COLUMNS.join(',')}`)
  return rows.map(([en, fr, forbidden, partOfSpeech, note, source], i) => {
    if (
      en === undefined ||
      fr === undefined ||
      partOfSpeech === undefined ||
      note === undefined ||
      source === undefined ||
      forbidden === undefined
    )
      throw new Error(`glossary row ${i + 2} needs six columns`)
    return { en, fr, forbidden: forbidden === '' ? [] : forbidden.split(' | '), partOfSpeech, note, source }
  })
}

/** Imports every `*.i18n.ts` module under `root`, loads the fr-CA catalogs and returns the namespaces; `failed` names the ones that did not load. */
export async function loadRegistered(root: string): Promise<{ namespaces: NamespaceCatalogs[]; failed: string[] }> {
  const modules = fs.globSync(['packages/*/*/{src,ui}/**/*.i18n.ts', 'plugins/*/**/*.i18n.ts'], { cwd: root })
  for (const file of modules) await import(pathToFileURL(path.join(root, file)).href)
  const registered = namespaces()
  const failed = await loadCatalogs(
    'fr-CA',
    registered.map((n) => n.name),
  )
  return {
    namespaces: registered.map((n) => ({
      name: n.name,
      en: n.en,
      fr: loadedCatalog(n.name, 'fr-CA'),
      dynamicPrefixes: n.dynamicPrefixes,
    })),
    failed,
  }
}

export const L10N_DIR = path.join(import.meta.dirname, '..', '..', 'docs', 'l10n', 'fr-CA')

export const loadGlossary = (file = path.join(L10N_DIR, 'glossary.csv')): GlossaryRow[] =>
  parseGlossary(fs.readFileSync(file, 'utf8'))

export const loadBanned = (file = path.join(L10N_DIR, 'banned-patterns.json')): BannedEntry[] =>
  (JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: BannedEntry[] }).entries

/** `reviewed` status per namespace; a namespace not listed is `agent`. */
export const loadReview = (file = path.join(L10N_DIR, 'review.json')): Record<string, ReviewStatus> =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, ReviewStatus>

/** Problems of the review file: a status that is neither value, and a namespace that does not exist. */
export function reviewProblems(review: Readonly<Record<string, string>>, names: readonly string[]): string[] {
  return Object.entries(review).flatMap(([name, status]) => [
    ...(status === 'agent' || status === 'community'
      ? []
      : [`review.json: ${name}: status must be agent or community`]),
    ...(names.includes(name) ? [] : [`review.json: ${name}: no such namespace`]),
  ])
}

/** The string literals of the product sources (`src`, `ui`): the keys a catalog's `t()` calls name. */
export function usedStrings(root: string, patterns: readonly string[], skip: (file: string) => boolean): Set<string> {
  const used = new Set<string>()
  for (const file of fs.globSync([...patterns], { cwd: root })) {
    if (skip(file)) continue
    for (const line of fs.readFileSync(path.join(root, file), 'utf8').split('\n'))
      for (let i = 0; i < line.length; i++) {
        const q = line[i]
        if (q !== "'" && q !== '"' && q !== '`') continue
        const end = line.indexOf(q, i + 1)
        if (end < 0) break
        used.add(line.slice(i + 1, end))
        i = end
      }
  }
  return used
}
