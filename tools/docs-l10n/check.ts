import fs from 'node:fs'
import path from 'node:path'
import {
  type BannedEntry,
  bannedHits,
  type GlossaryRow,
  glossaryProblems,
  loadBanned,
  loadGlossary,
  loadRegistered,
  typography,
} from '../i18n/catalog.ts'
import { parseFrontMatter, STATUSES, stamp, TWIN_KEYS } from './front-matter.ts'
import { type CodeMode, type Link, type Rendered, render } from './inline.ts'
import {
  buildLabelCatalog,
  extractLabels,
  type LabelCatalog,
  missingLabels,
  normalizeLabel,
  readLabels,
} from './labels.ts'
import {
  type Block,
  type Doc,
  codeBlocks,
  collapse,
  hashes,
  headings,
  parse,
  SECTIONLESS,
  sectionsOf,
  squash,
  tables,
} from './markdown.ts'
import { DOCS, loadScope, type Scope, scopeProblems, TWIN_DIR, twinPages } from './scope.ts'

// The documentation twins: docs/fr-CA/<page> answers docs/<page>. A twin is stamped with the hash of the English text it
// translates; the check compares freshness, structure, wording and quoted UI labels. docs/dev/localization.md explains it.

export interface Deps {
  readonly scope: Scope
  readonly banned: readonly BannedEntry[]
  readonly glossary: readonly GlossaryRow[]
  /** Undefined skips the label checks. */
  readonly catalog: LabelCatalog | undefined
}

export type State = 'missing' | 'stale' | 'ok' | 'error'

export interface PageReport {
  readonly page: string
  readonly tier: number
  readonly state: State
  /** The twin's `status`, or '' when it has none. */
  readonly status: string
  readonly englishWords: number
  readonly twinWords: number
}

export interface Result {
  readonly problems: string[]
  readonly warnings: string[]
  readonly pages: PageReport[]
}

type At = (line: number | undefined, check: string, what: string) => void

const PROSE = new Set<Block['kind']>(['paragraph', 'item', 'quote', 'heading', 'row'])
const isProse = (b: Block): boolean => PROSE.has(b.kind) && !(b.kind === 'row' && b.separator)

/** The texts of a prose block: a row is its cells. */
const textsOf = (b: Block): string[] => {
  if (b.kind === 'row') return [...b.cells]
  if (b.kind === 'code') return []
  return [b.text]
}

const renders = (b: Block, code: CodeMode = 'keep'): Rendered[] => textsOf(b).map((t) => render(t, code))

const isExternal = (target: string): boolean => {
  const colon = target.indexOf(':')
  if (colon <= 0) return false
  for (let i = 0; i < colon; i++) {
    const c = target[i] as string
    if (!(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') && !(i > 0 && ((c >= '0' && c <= '9') || '+.-'.includes(c))))
      return false
  }
  return true
}

const countWords = (doc: Doc): number =>
  doc.blocks.reduce(
    (n, b) => n + renders(b).reduce((m, r) => m + squash(r.text).split(' ').filter(Boolean).length, 0),
    0,
  )

function multisetDiff(expected: readonly string[], found: readonly string[]): { missing: string[]; extra: string[] } {
  const left = new Map<string, number>()
  for (const f of found) left.set(f, (left.get(f) ?? 0) + 1)
  const missing: string[] = []
  for (const e of expected) {
    const n = left.get(e) ?? 0
    if (n > 0) left.set(e, n - 1)
    else missing.push(e)
  }
  const extra: string[] = []
  for (const [k, n] of left) for (let i = 0; i < n; i++) extra.push(k)
  return { missing, extra }
}

/** A code block with the comment text blanked: whole-line comments and trailing ` # ` or ` // ` comments. */
export function withoutComments(code: string): string {
  return code
    .split('\n')
    .map((line) => {
      const t = line.trimStart()
      if (t.startsWith('#') || t.startsWith('//') || t.startsWith('--')) return ''
      for (const mark of [' # ', ' // ']) {
        const at = line.indexOf(mark)
        if (at >= 0) return line.slice(0, at)
      }
      return line
    })
    .join('\n')
}

class Site {
  readonly root: string
  readonly deps: Deps
  readonly docs: string
  private readonly cache = new Map<string, Doc>()
  constructor(root: string, deps: Deps) {
    this.root = root
    this.deps = deps
    this.docs = path.join(root, DOCS)
  }
  doc(file: string): Doc | undefined {
    if (!this.cache.has(file)) {
      if (!fs.existsSync(file)) return undefined
      this.cache.set(file, parse(fs.readFileSync(file, 'utf8')))
    }
    return this.cache.get(file)
  }
  english = (page: string) => path.join(this.docs, page)
  twin = (page: string) => path.join(this.docs, TWIN_DIR, page)
  rel = (file: string) => path.relative(this.root, file).split(path.sep).join('/')
}

/** Where a link of `file` points: the absolute file and the fragment, or the target as written for a URL. */
function resolveLink(file: string, target: string): { key: string; abs: string | undefined; fragment: string } {
  const hash = target.indexOf('#')
  const fragment = hash < 0 ? '' : target.slice(hash + 1)
  if (isExternal(target) || target === '') return { key: target, abs: undefined, fragment: '' }
  if (hash === 0) return { key: `${file}#${fragment}`, abs: file, fragment }
  const rel = hash < 0 ? target : target.slice(0, hash)
  const abs = path.resolve(path.dirname(file), rel)
  return { key: `${abs}#${fragment}`, abs, fragment }
}

const linksOf = (doc: Doc): { link: Link; block: Block }[] =>
  doc.blocks.filter(isProse).flatMap((block) => renders(block).flatMap((r) => r.links.map((link) => ({ link, block }))))

function firstDifference(expected: string, found: string): string {
  const a = expected.split('\n')
  const b = found.split('\n')
  const differs = a.findIndex((line, i) => line !== b[i])
  const at = differs < 0 ? a.length : differs
  return `at line ${at + 1} expected ${JSON.stringify(a[at] ?? '(end)')}, found ${JSON.stringify(b[at] ?? '(end)')}`
}

function describeSection(doc: Doc, id: string): string {
  if (id === SECTIONLESS) return 'the text before the first heading'
  const h = headings(doc).find((x) => x.id === id)
  return h ? `"${h.text}" (#${id})` : `#${id}`
}

export function run(root: string, deps: Deps): Result {
  const site = new Site(root, deps)
  const { scope } = deps
  const problems: string[] = []
  const warnings: string[] = []
  const pages: PageReport[] = []
  problems.push(...scopeProblems(site.docs, scope))

  for (const twin of twinPages(site.docs)) {
    const tag = `${DOCS}/${TWIN_DIR}/${twin}`
    if (!fs.existsSync(site.english(twin)))
      problems.push(`${tag}: the English page docs/${twin} does not exist; delete the twin`)
    else if (!Object.hasOwn(scope.pages, twin))
      problems.push(`${tag}: docs/${twin} is not in scope.json pages; add it or delete the twin`)
  }

  const exempted = new Set<string>()
  for (const [page, tier] of Object.entries(scope.pages)) {
    const english = site.doc(site.english(page))
    if (!english) continue
    const twinFile = site.twin(page)
    const twin = site.doc(twinFile)
    const where = `${DOCS}/${page}`
    if (deps.catalog) {
      const reading = readLabels(labelsOf(english, deps.catalog), deps.catalog, scope.labels.external)
      for (const e of reading.exempted) exempted.add(e)
      for (const u of reading.unmatched)
        (scope.labels.drift === 'error' ? problems : warnings).push(`${where}: labels: ${u} matches no catalog message`)
    }
    const report = (state: State, status: string, own: string[]): void => {
      pages.push({
        page,
        tier,
        state,
        status,
        englishWords: countWords(english),
        twinWords: twin ? countWords(twin) : 0,
      })
      problems.push(...own)
    }
    if (!twin) {
      const required = scope.tiers[String(tier)]?.required === true
      report(
        'missing',
        '',
        required ? [`${DOCS}/${TWIN_DIR}/${page}: missing; tier ${tier} requires a twin of docs/${page}`] : [],
      )
      continue
    }
    const own = checkTwin(site, page, english, twin)
    const stale = own.stale
    report(stale ? 'stale' : own.problems.length ? 'error' : 'ok', own.status, own.problems)
  }
  for (const entry of scope.labels.external)
    if (deps.catalog && !exempted.has(entry.text))
      problems.push(`scope.json: labels.external "${entry.text}" exempts no label of an in-scope page`)
  return { problems, warnings, pages }
}

interface TwinResult {
  readonly problems: string[]
  readonly stale: boolean
  readonly status: string
}

function checkTwin(site: Site, page: string, english: Doc, twin: Doc): TwinResult {
  const { banned, glossary, catalog } = site.deps
  const tag = `${DOCS}/${TWIN_DIR}/${page}`
  const out: string[] = []
  const at = (line: number | undefined, check: string, what: string) =>
    out.push(`${tag}${line ? `:${line}` : ''}: ${check}: ${what}`)

  const fm = parseFrontMatter(twin.frontMatter)
  const en = parseFrontMatter(english.frontMatter)
  const status = fm.values.get('status') ?? ''
  const by = fm.values.get('translatedBy') ?? ''
  const reviewer = fm.values.get('reviewedBy') ?? ''
  for (const key of ['sourceHash', 'status', 'translatedBy'])
    if (!fm.values.get(key)) at(undefined, 'front matter', `missing "${key}"`)
  if (status && !STATUSES.includes(status))
    at(undefined, 'front matter', `status "${status}" must be ${STATUSES.join(', ')}`)
  if (status === 'reviewed' || status === 'community') {
    if (!reviewer) at(undefined, 'front matter', `status ${status} needs "reviewedBy"`)
    else if (reviewer === by) at(undefined, 'front matter', `"reviewedBy" must differ from "translatedBy" (${by})`)
  }
  const wanted = en.keys.filter((k) => !TWIN_KEYS.includes(k))
  const own = fm.keys.filter((k) => !TWIN_KEYS.includes(k))
  const absent = wanted.filter((k) => !own.includes(k))
  const added = own.filter((k) => !wanted.includes(k))
  if (absent.length || added.length)
    at(
      undefined,
      'front matter',
      `keys must equal the English page's (${wanted.join(', ') || 'none'})${absent.length ? `; missing ${absent.join(', ')}` : ''}${added.length ? `; extra ${added.join(', ')}` : ''}`,
    )

  const current = hashes(english)
  const sourceHash = fm.values.get('sourceHash')
  const stale = sourceHash !== current.sourceHash
  if (stale && sourceHash) {
    const changed = [...current.sections]
      .filter(([id, h]) => fm.sections.get(id) !== h)
      .map(([id]) => describeSection(english, id))
    const gone = [...fm.sections.keys()].filter((id) => !current.sections.has(id)).map((id) => `#${id} (removed)`)
    const names = fm.sections.size === 0 ? ['all sections (the twin lists none)'] : [...changed, ...gone]
    at(
      undefined,
      'freshness',
      `docs/${page} changed since the twin was stamped (${sourceHash}, now ${current.sourceHash}); changed: ${names.join(', ')}; translate them, then run npm run docs:l10n -- --stamp ${page}`,
    )
  } else if (stale)
    at(
      undefined,
      'freshness',
      `no sourceHash; once the twin matches docs/${page}, run npm run docs:l10n -- --stamp ${page}`,
    )

  const prose = twin.blocks.filter(isProse)
  for (const block of prose)
    for (const r of renders(block, 'token')) {
      const text = collapse(r.text)
      const lead = text.length > 40 ? `${text.slice(0, 40)}…` : text
      for (const what of typography(text)) at(block.line, 'typography', `${what} (${lead})`)
      for (const hit of bannedHits(text, banned)) at(block.line, 'wording', `${hit.id}: use ${hit.use} (${lead})`)
    }

  if (!stale) {
    structure(site, page, english, twin, at)
    if (catalog) quotedLabels(site, english, twin, catalog, at)
    const enSections = sectionsOf(english)
    for (const [id, blocks] of sectionsOf(twin)) {
      const source = enSections.get(id)
      if (!source) continue
      const units = (list: Block[]) =>
        list.filter(isProse).map((b) => ({
          line: b.line,
          text: renders(b, 'token')
            .map((r) => collapse(r.text))
            .join(' '),
        }))
      const english = units(source)
      const french = units(blocks)
      // Blocks pair one to one when the section has the same shape in both languages; otherwise the whole section is the unit.
      const pairs =
        english.length === french.length
          ? french.map((f, i) => ({ en: [english[i]?.text ?? ''], fr: f }))
          : [
              {
                en: english.map((e) => e.text),
                fr: { line: blocks[0]?.line, text: french.map((f) => f.text).join(' ') },
              },
            ]
      for (const { en, fr } of pairs)
        for (const what of glossaryProblems(en, fr.text, glossary))
          at(fr.line, 'wording', `${what} (section ${describeSection(twin, id)})`)
    }
  }

  return { problems: out, stale, status }
}

function structure(site: Site, page: string, english: Doc, twin: Doc, at: At): void {
  const enHeadings = headings(english)
  const twHeadings = headings(twin)
  if (enHeadings.length !== twHeadings.length)
    at(undefined, 'structure', `the twin has ${twHeadings.length} headings, the English page ${enHeadings.length}`)
  for (const [i, h] of enHeadings.entries()) {
    const t = twHeadings[i]
    if (!t) break
    if (t.level === h.level && t.id === h.id) continue
    const hint = t.id === h.id ? '' : `; write "${'#'.repeat(h.level)} ${t.text} {#${h.id}}"`
    at(
      t.line,
      'structure',
      `heading ${i + 1} is "${'#'.repeat(t.level)} ${t.text}" (#${t.id}), English has "${'#'.repeat(h.level)} ${h.text}" (#${h.id})${hint}`,
    )
  }

  const enCode = codeBlocks(english)
  const twCode = codeBlocks(twin)
  if (enCode.length !== twCode.length)
    at(undefined, 'structure', `the twin has ${twCode.length} code blocks, the English page ${enCode.length}`)
  const strip = site.deps.scope.codeComments === 'translated' ? withoutComments : (c: string) => c
  for (const [i, c] of enCode.entries()) {
    const t = twCode[i]
    if (!t) break
    if (t.lang !== c.lang) at(t.line, 'structure', `code block ${i + 1} is tagged "${t.lang}", English has "${c.lang}"`)
    else if (strip(t.code) !== strip(c.code))
      at(
        t.line,
        'structure',
        `code block ${i + 1} (${c.lang || 'no language'}) differs from the English one ${firstDifference(strip(c.code), strip(t.code))}`,
      )
  }

  const enTables = tables(english)
  const twTables = tables(twin)
  if (enTables.length !== twTables.length)
    at(undefined, 'structure', `the twin has ${twTables.length} tables, the English page ${enTables.length}`)
  for (const [i, t] of enTables.entries()) {
    const u = twTables[i]
    if (u && (u.columns !== t.columns || u.rows !== t.rows))
      at(
        u.line,
        'structure',
        `table ${i + 1} has ${u.columns} columns and ${u.rows} rows, English has ${t.columns} and ${t.rows}`,
      )
  }

  const codes = (d: Doc) => d.blocks.filter(isProse).flatMap((b) => renders(b).flatMap((r) => r.codes))
  const diff = multisetDiff(codes(english), codes(twin))
  if (diff.missing.length)
    at(undefined, 'structure', `inline code missing from the twin: ${diff.missing.map((c) => `\`${c}\``).join(', ')}`)
  if (diff.extra.length)
    at(undefined, 'structure', `inline code only in the twin: ${diff.extra.map((c) => `\`${c}\``).join(', ')}`)

  links(site, page, english, twin, at)
}

function links(site: Site, page: string, english: Doc, twin: Doc, at: At): void {
  const enFile = site.english(page)
  const twFile = site.twin(page)
  const docsRoot = site.docs + path.sep
  const twinsRoot = path.join(site.docs, TWIN_DIR) + path.sep
  const where = (abs: string): string => path.relative(path.dirname(twFile), abs).split(path.sep).join('/')
  const show = (abs: string | undefined, key: string): string => {
    if (abs === undefined) return key
    const frag = key.slice(key.lastIndexOf('#'))
    return `${where(abs)}${frag === '#' ? '' : frag}`
  }
  const expected = linksOf(english).map(({ link }) => {
    const r = resolveLink(enFile, link.target)
    if (r.abs === undefined) return { key: r.key, abs: undefined }
    const inDocs = r.abs.startsWith(docsRoot) && !r.abs.startsWith(twinsRoot) && r.abs.endsWith('.md')
    const twinAbs = inDocs ? path.join(site.docs, TWIN_DIR, path.relative(site.docs, r.abs)) : undefined
    const abs = twinAbs && fs.existsSync(twinAbs) ? twinAbs : r.abs
    const self = r.abs === enFile ? twFile : abs
    return { key: `${self}#${r.fragment}`, abs: self }
  })
  const found = linksOf(twin).map(({ link, block }) => {
    const r = resolveLink(twFile, link.target)
    return { key: r.key, abs: r.abs, fragment: r.fragment, link, block }
  })
  const diff = multisetDiff(
    expected.map((e) => e.key),
    found.map((f) => f.key),
  )
  const label = (key: string, list: { key: string; abs: string | undefined }[]) =>
    show(list.find((l) => l.key === key)?.abs, key)
  for (const key of diff.missing) at(undefined, 'links', `the twin lacks the link ${label(key, expected)}`)
  for (const key of diff.extra)
    at(
      undefined,
      'links',
      `the twin links ${label(key, found)}, which English does not (or English points at the twin)`,
    )

  const note = site.deps.scope.englishOnlyNote.toLowerCase()
  const anchors = new Map<string, Set<string>>()
  for (const f of found) {
    if (f.abs === undefined) continue
    if (!fs.existsSync(f.abs)) {
      at(f.block.line, 'links', `${f.link.target} does not exist`)
      continue
    }
    if (!f.abs.endsWith('.md')) continue
    if (f.fragment) {
      if (!anchors.has(f.abs)) anchors.set(f.abs, new Set(headings(site.doc(f.abs) as Doc).map((h) => h.id)))
      if (!anchors.get(f.abs)?.has(f.fragment))
        at(f.block.line, 'links', `#${f.fragment} is not a heading of ${where(f.abs)}`)
    }
    if (f.abs.startsWith(twinsRoot) || f.abs === twFile) continue
    const raw = textsOf(f.block).find((t) => t.includes(`](${f.link.target}`)) ?? ''
    const from = raw.indexOf(`](${f.link.target}`)
    const after = from < 0 ? '' : raw.slice(raw.indexOf(')', from) + 1, raw.indexOf(')', from) + 1 + 40)
    if (!`${f.link.text} ${after}`.toLowerCase().includes(note))
      at(
        f.block.line,
        'links',
        `${f.link.target} is an English page: follow the link with "(${site.deps.scope.englishOnlyNote})"`,
      )
  }
}

const labelsOf = (doc: Doc, catalog: LabelCatalog) =>
  doc.blocks.filter(isProse).flatMap((b) => renders(b).flatMap((r) => extractLabels(r.text, r.spans, catalog)))

function quotedLabels(site: Site, english: Doc, twin: Doc, catalog: LabelCatalog, at: At): void {
  const { expected } = readLabels(labelsOf(english, catalog), catalog, site.deps.scope.labels.external)
  const haystack: string[] = []
  const spans = new Set<string>()
  for (const b of twin.blocks.filter(isProse))
    for (const r of renders(b)) {
      haystack.push(squash(r.text))
      for (const s of r.spans) spans.add(normalizeLabel(r.text.slice(s.start, s.end)))
    }
  for (const what of missingLabels(expected, haystack.join('\n'), spans))
    at(undefined, 'labels', what.slice('labels: '.length))
}

/** `guide/files.md` from `docs/guide/files.md`, `docs/fr-CA/guide/files.md` or itself. */
export function pageName(arg: string): string {
  let page = arg
  if (page.startsWith(`${DOCS}/`)) page = page.slice(DOCS.length + 1)
  if (page.startsWith(`${TWIN_DIR}/`)) page = page.slice(TWIN_DIR.length + 1)
  return page
}

/** Writes the current hashes of docs/<page> into the front matter of its twin. */
export function stampTwin(root: string, arg: string): string {
  const page = pageName(arg)
  const english = path.join(root, DOCS, page)
  const twin = path.join(root, DOCS, TWIN_DIR, page)
  if (!fs.existsSync(english)) throw new Error(`no such English page: ${DOCS}/${page}`)
  if (!fs.existsSync(twin)) throw new Error(`no twin to stamp: ${DOCS}/${TWIN_DIR}/${page}`)
  const h = hashes(parse(fs.readFileSync(english, 'utf8')))
  fs.writeFileSync(twin, stamp(fs.readFileSync(twin, 'utf8'), h))
  return h.sourceHash
}

export function statusTable(pages: readonly PageReport[]): string[] {
  const rows = [
    ['page', 'tier', 'state', 'status', 'words en', 'words fr'],
    ...pages.map((p) => [
      p.page,
      String(p.tier),
      p.state,
      p.status || '-',
      String(p.englishWords),
      p.state === 'missing' ? '-' : String(p.twinWords),
    ]),
  ]
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] as string).length))) ?? []
  return rows.map((r) =>
    r.map((c, i) => (i === 0 ? c.padEnd(widths[i] as number) : c.padStart(widths[i] as number))).join('  '),
  )
}

export const defaultDeps = async (root: string, withCatalog: boolean): Promise<Deps> => ({
  scope: loadScope(path.join(root, DOCS, 'l10n', 'scope.json')),
  banned: loadBanned(path.join(root, DOCS, 'l10n', 'fr-CA', 'banned-patterns.json')),
  glossary: loadGlossary(path.join(root, DOCS, 'l10n', 'fr-CA', 'glossary.csv')),
  catalog: withCatalog ? buildLabelCatalog((await loadRegistered(root)).namespaces) : undefined,
})

/** `--stamp <page>` writes a twin's hashes, `--status` prints the table, no argument checks. Exit code 1 on a problem. */
export async function main(
  root: string,
  out: (line: string) => void,
  args: readonly string[],
  deps?: Deps,
): Promise<number> {
  if (args[0] === '--stamp') {
    const page = args[1]
    if (!page) {
      out('usage: npm run docs:l10n -- --stamp <page>')
      return 2
    }
    try {
      out(`stamped docs/${TWIN_DIR}/${pageName(page)}: sourceHash ${stampTwin(root, page)}`)
    } catch (error) {
      out((error as Error).message)
      return 2
    }
    return 0
  }
  const resolved = deps ?? (await defaultDeps(root, true))
  if (args[0] === '--labels') {
    const catalog = resolved.catalog as LabelCatalog
    const wanted = args[1] ? pageName(args[1]) : undefined
    for (const page of Object.keys(resolved.scope.pages).filter((p) => !wanted || p === wanted)) {
      const doc = new Site(root, resolved).doc(path.join(root, DOCS, page))
      if (doc)
        for (const line of readLabels(labelsOf(doc, catalog), catalog, resolved.scope.labels.external).lines)
          out(`${page}: ${line}`)
    }
    return 0
  }
  const result = run(root, resolved)
  if (args[0] === '--status') for (const line of statusTable(result.pages)) out(line)
  for (const w of result.warnings) out(`warning: ${w}`)
  for (const p of result.problems) out(p)
  return result.problems.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.cwd(), console.log, process.argv.slice(2))
