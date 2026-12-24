import { workerLocale, workerTranslator } from '../../../../src/webmail/sw-language.ts'
import { swText } from '../../../../src/webmail/sw.i18n.ts'

/** The generic notice and the verification notice a worker built from the real recipe writes. */
export async function shown(stored: unknown, languages: readonly string[]): Promise<string[]> {
  const { t } = await workerTranslator(swText, workerLocale(stored, languages))
  return [t('mail.title'), t('mail.body'), t('verified.title')]
}
