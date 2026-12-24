import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_LOCALE,
  LOCALES,
  type Locale,
  namespaces,
  PSEUDO_LOCALE,
} from '../../packages/kernel/haraka/src/i18n/index.ts'
import { loadReview, type ReviewStatus } from '../i18n/catalog.ts'
import { interfaceOf } from './hooks.ts'
import { code, GENERATED, table } from './markdown.ts'

const ROOT = path.resolve(import.meta.dirname, '../..')
const LOCALE_SOURCE = 'packages/kernel/haraka/src/i18n/locale.ts'
const CATALOG_GLOBS = ['packages/*/*/{src,ui}/**/*.i18n.ts', 'plugins/*/**/*.i18n.ts']

export interface NamespaceRow {
  readonly name: string
  /** Repo-relative path of the module that defines the namespace. */
  readonly file: string
  readonly keys: number
  /** The status of its fr-CA catalog. */
  readonly status: ReviewStatus
}

/** The JSDoc block above a declaration, as one line. */
function docAbove(text: string, declaration: string): string {
  const at = text.indexOf(declaration)
  const end = text.lastIndexOf('*/', at)
  const start = text.lastIndexOf('/**', end)
  if (at < 0 || start < 0 || text.slice(end + 2, at).trim() !== '') throw new Error(`no comment above ${declaration}`)
  return text
    .slice(start + 3, end)
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s?/, '').trim())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const plural = (n: number, one: string, other: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : other}`

/** Every namespace the catalog modules define, with its module, English key count and fr-CA review status. */
export async function namespaceRows(
  root = ROOT,
  review: Readonly<Record<string, string>> = loadReview(),
): Promise<NamespaceRow[]> {
  const files = fs.globSync(CATALOG_GLOBS, { cwd: root }).sort()
  const owner = new Map<string, string>()
  for (const file of files) {
    await import(pathToFileURL(path.join(root, file)).href)
    const text = fs.readFileSync(path.join(root, file), 'utf8')
    for (const m of text.matchAll(/defineNamespace\(\s*['"`]([^'"`]+)['"`]/g)) owner.set(m[1] as string, file)
  }
  const registered = new Map(namespaces().map((n) => [n.name, n]))
  return [...owner]
    .map(([name, file]) => {
      const info = registered.get(name)
      if (info === undefined) throw new Error(`${file} names ${name}, which is not registered`)
      return {
        name,
        file,
        keys: Object.keys(info.en).length,
        status: review[name] === 'community' ? 'community' : 'agent',
      } as const
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

const languageName = (locale: Locale) => new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) as string

export interface LocalesInput {
  readonly rows: readonly NamespaceRow[]
  readonly localeSource: string
}

export function localesPage({ rows, localeSource }: LocalesInput): string {
  const community = rows.filter((r) => r.status === 'community').length
  const keys = rows.reduce((sum, r) => sum + r.keys, 0)
  const order = interfaceOf(localeSource, 'Negotiation').members
  const sources = order.map((m, i) => [String(i + 1), code(m.name), m.doc])
  sources.push([String(order.length + 1), code(DEFAULT_LOCALE), 'The default locale.'])
  const languages = LOCALES.map((tag) => [
    code(tag),
    languageName(tag),
    tag === DEFAULT_LOCALE
      ? 'inline in each namespace module, `<name>.i18n.ts`'
      : '`<name>.<tag>.ts`, loaded on demand',
    tag === DEFAULT_LOCALE
      ? 'the source language'
      : `${community} of ${plural(rows.length, 'namespace', 'namespaces')}`,
  ])
  return `${[
    '# Locales',
    GENERATED(
      '`packages/kernel/haraka/src/i18n/locale.ts`, the `*.i18n.ts` catalogs and `docs/l10n/fr-CA/review.json`',
    ),
    `${docAbove(localeSource, 'export type Locale')} How a person picks one: [Languages](../../guide/languages.md). How to add a string or a language: [Localization](../../dev/localization.md).`,
    '## Languages',
    table(['Tag', 'Language', 'Catalogs', 'Reviewed by the community'], languages),
    `\`${PSEUDO_LOCALE}\`: ${docAbove(localeSource, 'export const PSEUDO_LOCALE')}`,
    '## Choosing the language',
    `\`negotiate()\` serves the browser and the server. The first source that names a language with a catalog wins. ${docAbove(localeSource, 'export function negotiate').replace(/^[^.]*\.\s*/, '')}`,
    table(['Order', 'Source', 'What it is'], sources),
    `\`languageForPerson()\`: ${docAbove(localeSource, 'export const languageForPerson')}`,
    '## Namespaces',
    `${plural(rows.length, 'namespace', 'namespaces')} and ${plural(keys, 'key', 'keys')} in English. A namespace is \`agent\` until people of the community review its French and record it in \`docs/l10n/fr-CA/review.json\` ([how to review](../../dev/localization.md#review-a-translation)).`,
    table(
      ['Namespace', 'Keys', 'fr-CA review', 'Module'],
      rows.map((r) => [
        code(r.name),
        String(r.keys),
        r.status,
        `[${r.file.replace(/^packages\/[^/]+\//, '')}](../../../${r.file})`,
      ]),
    ),
  ].join('\n\n')}\n`
}

export async function localesPageRendered(): Promise<string> {
  return localesPage({
    rows: await namespaceRows(),
    localeSource: fs.readFileSync(path.join(ROOT, LOCALE_SOURCE), 'utf8'),
  })
}
