import { LOCALES, type Locale } from 'haraka/i18n'

/** What the service worker stores for offline starts, below its scope: the page, its config, the manifest and icons. */
export const SHELL: readonly string[] = [
  '',
  'config.json',
  'manifest.webmanifest',
  'favicon.svg',
  'icon.svg',
  'icon-maskable.svg',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
]

/**
 * How the service worker treats a GET below its scope: `asset` (content-hashed, cache first), `shell` (network first,
 * the cache offline) or null (never stored). Mail, sign-in and anything else private is never kept on disk, wherever
 * the app is mounted.
 */
export function cacheRule(scopePath: string, pathname: string): 'asset' | 'shell' | null {
  if (!pathname.startsWith(scopePath)) return null
  const rest = pathname.slice(scopePath.length)
  if (rest.startsWith('assets/')) return 'asset'
  return SHELL.includes(rest) ? 'shell' : null
}

/** The lazy catalog chunks of each language other than English, as paths below the scope (`assets/<name>.fr-CA-<hash>.js`). */
export type LanguageChunks = Readonly<Partial<Record<Locale, readonly string[]>>>

/** The catalog chunks among a build's output files, by language. */
export function catalogChunks(outputs: readonly string[]): LanguageChunks {
  const out: Partial<Record<Locale, string[]>> = {}
  for (const locale of LOCALES) {
    if (locale === 'en') continue
    const chunks = outputs.filter((o) => o.startsWith('assets/') && o.endsWith('.js') && o.includes(`.${locale}-`))
    if (chunks.length) out[locale] = chunks.sort()
  }
  return out
}

/**
 * Stores the catalogs of `locale` so the app starts offline in that language: the first start in a language fetches them
 * before a worker controls the page, and nothing else would keep them. English is bundled, so it has none.
 */
export async function prefetchCatalogs(
  cache: { addAll(urls: string[]): Promise<void> },
  locale: Locale,
  chunks: LanguageChunks,
): Promise<void> {
  const urls = (chunks[locale] ?? []).map((c) => `./${c}`)
  if (urls.length) await cache.addAll(urls)
}
