import fs from 'node:fs'
import path from 'node:path'
import { LOCALES } from '../../packages/kernel/haraka/src/i18n/index.ts'
import { findHits, type Hit } from './extract.ts'

// The guard for user-visible text, in the convention of tools/spread: allowed.json lists reviewed hits by file and
// line text, never by line number. A file that no package has converted yet carries one `pending` entry instead; the
// package that converts it deletes the entry, and an entry that no longer allows anything fails the gate.

export interface Permanent {
  readonly file: string
  /** The source line, trimmed, with runs of white space as one space. */
  readonly text: string
  /** Why the text is not for a person to read: a brand name, a technical token. */
  readonly why: string
}

export interface Pending {
  readonly file: string
  /** The package of docs/plans/i18n.md that converts the file. */
  readonly pending: string
}

export type Allowed = Permanent | Pending

export interface EnglishOnly {
  /** A path, or a glob. */
  readonly file: string
  readonly reason: string
}

/** The package ids of the work table in docs/plans/i18n.md. */
export const PACKAGES: ReadonlySet<string> = new Set([
  'F1',
  'F2',
  'F3',
  'WM-A',
  'WM-B',
  'WM-C',
  'WM-D',
  'WM-E',
  'WM-F',
  'WM-G',
  'WM-H',
  'AP-0',
  'AP-1',
  'AP-2',
  'AP-3',
  'AP-4',
  'AP-5',
  'AP-6',
  'AP-7',
  'AP-8',
  'MC-2',
  'MC-3',
  'MC-4',
  'MC-5',
  'T',
  'DOC',
])

const SUITE = 'packages/kernel/suite'

/** Files that show text to people: the browser apps and the code that builds their text. */
export const COVERED_GLOBS: readonly string[] = [
  `${SUITE}/ui/**/*.{ts,tsx}`,
  `${SUITE}/src/webmail/**/*.ts`,
  `${SUITE}/src/admin-ui/**/*.ts`,
]

/** Server files that write pages, mail, calendar text or notifications for people. */
export const COVERED_FILES: readonly string[] = [
  'packages/kernel/haraka/src/suppression/http.ts',
  'packages/protocols/sieve/src/notify.ts',
  'packages/protocols/sieve/src/vacation.ts',
  ...[
    'auth/notice.ts',
    'auth/oauth/page.ts',
    'auth/oauth/server.ts',
    'auth/web/sign-in-hint.ts',
    'autoconfig/mobileconfig.ts',
    'booking/engine.ts',
    'booking/http.ts',
    'booking/meetings.ts',
    'booking/video-pages.ts',
    'dav/scheduling/scheduler.ts',
    'jmap/calendars/video.ts',
    'jmap/mail/mdn.ts',
    'jmap/push/alert-notice.ts',
    'lists/archive-html.ts',
    'lists/archive-http.ts',
    'lists/archive-render.ts',
    'lists/engine.ts',
    'lists/message.ts',
    'lists/web.ts',
    'mcp/tools.ts',
    'onboard/dns-host.ts',
    'onboard/dnsbl.ts',
    'onboard/doctor.ts',
    'onboard/publish/plan.ts',
    'onboard/records.ts',
    'onboard/routes.ts',
    'sieve/runner.ts',
    'system-mail.ts',
  ].map((f) => `${SUITE}/src/${f}`),
]

export const ALLOWED_FILE = path.join(import.meta.dirname, 'allowed.json')
export const ENGLISH_ONLY_FILE = path.join(import.meta.dirname, 'english-only.json')

const read = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T
export const loadAllowed = (file = ALLOWED_FILE): Allowed[] => read<Allowed[]>(file)
export const loadEnglishOnly = (file = ENGLISH_ONLY_FILE): EnglishOnly[] => read<EnglishOnly[]>(file)

const isPending = (entry: Allowed): entry is Pending => 'pending' in entry

const sourcesOf = (root: string, patterns: readonly string[]): string[] =>
  fs.globSync([...patterns], { cwd: root }).filter((f) => !f.endsWith('.d.ts'))

/** The files each english-only entry names; an entry may be a glob. */
const englishOnlyFiles = (root: string, entries: readonly EnglishOnly[]): string[][] =>
  entries.map((e) => sourcesOf(root, [e.file]))

/** A namespace's English catalog (`mail.i18n.ts`) or its translation (`mail.fr-CA.ts`): text by design. */
const isCatalog = (file: string): boolean =>
  file.endsWith('.i18n.ts') || LOCALES.some((locale) => locale !== 'en' && file.endsWith(`.${locale}.ts`))

/** The covered files that are not English-only or a catalog, relative to `root`. */
export function coveredFiles(root: string, entries: readonly EnglishOnly[]): string[] {
  const skip = new Set(englishOnlyFiles(root, entries).flat())
  return [
    ...new Set([...sourcesOf(root, COVERED_GLOBS), ...COVERED_FILES.filter((f) => fs.existsSync(path.join(root, f)))]),
  ]
    .filter((f) => !skip.has(f) && !isCatalog(f))
    .sort()
}

const keyOf = (file: string, text: string) => `${file}\0${text}`

export interface Review {
  readonly unreviewed: Hit[]
  /** Permanent entries that match no hit. */
  readonly stale: Permanent[]
  /** Pending entries of a file whose hits are all gone or all permanently allowed. */
  readonly stalePending: Pending[]
}

export function review(hits: readonly Hit[], allowed: readonly Allowed[]): Review {
  const permanent = allowed.filter((a): a is Permanent => !isPending(a))
  const listed = new Set(permanent.map((a) => keyOf(a.file, a.text)))
  const pendingFiles = new Set(allowed.filter(isPending).map((a) => a.file))
  const seen = new Set(hits.map((h) => keyOf(h.file, h.source)))
  const needsPending = new Set(hits.filter((h) => !listed.has(keyOf(h.file, h.source))).map((h) => h.file))
  return {
    unreviewed: hits.filter((h) => !listed.has(keyOf(h.file, h.source)) && !pendingFiles.has(h.file)),
    stale: permanent.filter((a) => !seen.has(keyOf(a.file, a.text))),
    stalePending: allowed.filter(isPending).filter((a) => !needsPending.has(a.file)),
  }
}

/** A line that imports from a module whose path holds `i18n`: the shared module or a namespace file. */
function importsI18n(source: string): boolean {
  for (const line of source.split('\n')) {
    if (!line.includes('i18n')) continue
    const head = line.trimStart()
    const reexport = head.startsWith('export') && head.includes(' from ')
    if (head.startsWith('import') || reexport || head.includes('import(') || head.includes('require(')) return true
  }
  return false
}

/** Problems with the english-only list: no reason, no file, or a file that routes text through the catalog. */
export function englishOnlyProblems(root: string, entries: readonly EnglishOnly[]): string[] {
  const out: string[] = []
  for (const [i, files] of englishOnlyFiles(root, entries).entries()) {
    const { file, reason } = entries[i] as EnglishOnly
    if (!reason.trim()) out.push(`no reason in tools/i18n/english-only.json: ${file}`)
    if (files.length === 0) out.push(`stale entry in tools/i18n/english-only.json: ${file}`)
    for (const f of files)
      if (importsI18n(fs.readFileSync(path.join(root, f), 'utf8'))) out.push(`english-only file imports i18n: ${f}`)
  }
  return out
}

/** Problems with allowed.json itself, apart from what the hits say. */
export function allowedProblems(root: string, allowed: readonly Allowed[]): string[] {
  const out: string[] = []
  const pendingFiles = new Set<string>()
  for (const entry of allowed) {
    const label = isPending(entry) ? `${entry.file} (${entry.pending})` : `${entry.file}: ${entry.text}`
    if (!fs.existsSync(path.join(root, entry.file))) out.push(`no such file in tools/i18n/allowed.json: ${entry.file}`)
    if (isPending(entry)) {
      if (!PACKAGES.has(entry.pending)) out.push(`unknown package in tools/i18n/allowed.json: ${label}`)
      if (pendingFiles.has(entry.file)) out.push(`two pending entries in tools/i18n/allowed.json: ${entry.file}`)
      pendingFiles.add(entry.file)
    } else if (!entry.why.trim()) out.push(`no why in tools/i18n/allowed.json: ${label}`)
  }
  return out
}

/** Exit code 1 for a literal nobody allowed, a stale or unexplained entry, or an english-only file that uses the catalog. */
export function main(
  root: string,
  out: (line: string) => void,
  allowed: readonly Allowed[] = loadAllowed(),
  englishOnly: readonly EnglishOnly[] = loadEnglishOnly(),
): number {
  const hits = findHits(root, coveredFiles(root, englishOnly))
  const { unreviewed, stale, stalePending } = review(hits, allowed)
  const problems = [...allowedProblems(root, allowed), ...englishOnlyProblems(root, englishOnly)]
  for (const h of unreviewed) out(`${h.kind}: ${h.file}:${h.line} ${h.source}`)
  for (const a of stale) out(`stale entry in tools/i18n/allowed.json: ${a.file}: ${a.text}`)
  for (const a of stalePending) out(`stale pending entry in tools/i18n/allowed.json: ${a.file} (${a.pending})`)
  for (const p of problems) out(p)
  return unreviewed.length || stale.length || stalePending.length || problems.length ? 1 : 0
}

if (import.meta.main) process.exitCode = main(process.cwd(), console.log)
