import { LOCALES, type Locale, matchLocale } from 'haraka/i18n'
import type { DirectoryBackend } from 'haraka/sasl'
import { DirectoryError } from './errors.ts'

/** The Locale a domain's language input names; empty or absent is no override. Any `fr` tag is `fr-CA`. */
export function parseLanguage(value: unknown): Locale | null {
  if (value === undefined || value === null || value === '') return null
  const locale = typeof value === 'string' ? matchLocale(value) : undefined
  if (!locale) {
    throw new DirectoryError(
      'DIRECTORY_INVALID',
      `language must be ${LOCALES.join(' or ')}, or empty for the server default`,
    )
  }
  return locale
}

/** The language `domain` overrides the server default with; null: none, or a directory that stores none. */
export async function domainLanguage(directory: DirectoryBackend, domain: string): Promise<Locale | null> {
  return (await directory.domain(domain))?.language ?? null
}
