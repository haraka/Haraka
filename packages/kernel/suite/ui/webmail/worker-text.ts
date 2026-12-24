import type { Catalog, Locale, Namespace, Translator } from 'haraka/i18n'
import { LANGUAGE_PREF, workerLocale, workerTranslator } from '../../src/webmail/sw-language.ts'
import { idbRequest } from './idb.ts'

/** The page writes its language here whenever it changes, and tells the worker, which then keeps the catalogs for offline. */
export async function rememberLanguage(locale: Locale): Promise<void> {
  await idbRequest('webmail-prefs', 'prefs', 'readwrite', (s) => s.put(locale, LANGUAGE_PREF))
  navigator.serviceWorker?.controller?.postMessage({ type: 'language', locale })
}

/** The translator of a namespace in the language the page last wrote; call it at each notice, never once at start. */
export async function workerText<E extends Catalog>(
  ns: Namespace<E>,
  languages: readonly string[] = navigator.languages,
): Promise<Translator<E>> {
  const stored = await idbRequest('webmail-prefs', 'prefs', 'readonly', (s) => s.get(LANGUAGE_PREF)).catch(() => null)
  return workerTranslator(ns, workerLocale(stored, languages))
}
