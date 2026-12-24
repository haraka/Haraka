import { workerLocale, workerTranslator } from '../../../../src/webmail/sw-language.ts'
import { notice } from './notice.i18n.ts'

/** What a service worker built from the real recipe shows for a stored language and the browser's. */
export async function show(stored: unknown, languages: readonly string[], count: number): Promise<string[]> {
  const t = await workerTranslator(notice, workerLocale(stored, languages))
  return [t.t('title'), t.t('body', { count })]
}
