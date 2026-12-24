import { type Catalog, loadCatalogs, type Locale, type Namespace, negotiate, type Translator } from 'haraka/i18n'

/** The key of the language in IndexedDB `webmail-prefs` / `prefs`: a service worker cannot read `localStorage`. */
export const LANGUAGE_PREF = 'language'

/** The worker's language: what the page last wrote, else the browser's (`navigator.languages` of the worker), else English. */
export const workerLocale = (stored: unknown, languages: readonly string[]): Locale =>
  negotiate({ device: typeof stored === 'string' ? stored : null, accept: languages })

/**
 * A translator for text the service worker writes. The worker bundle is not split, so a namespace's `import()` of its
 * fr-CA catalog is bundled into `sw.js`: both languages are inlined, and loading one is a microtask, not a request.
 */
export async function workerTranslator<E extends Catalog>(ns: Namespace<E>, locale: Locale): Promise<Translator<E>> {
  await loadCatalogs(locale, [ns.name])
  return ns.in(locale)
}
