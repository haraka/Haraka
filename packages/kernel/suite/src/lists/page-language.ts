import { type DisplayLocale, loadCatalogs, type Locale, PSEUDO_LOCALE } from 'haraka/i18n'
import type { Cancellable } from 'haraka/core'
import { type LanguageOf, languageOfRequest } from '../i18n-server.ts'
import { listPages } from './pages.i18n.ts'

export interface PageLanguageOptions {
  /** The language service, read at each request: it may start after the lists service. */
  readonly languageOf?: () => Pick<LanguageOf, 'forRequest'> | undefined
  /** The language of a mail domain, for a list whose own `language` is empty. */
  readonly domainLanguage?: (domain: string, signal?: Cancellable) => Promise<string | null>
}

/** What a page is written in, and the headers every page of that language carries. */
export interface PageLanguage {
  /** The language the text is in; `en-XA` for `?lang=en-XA`, which only checks layouts. */
  readonly locale: DisplayLocale
  readonly headers: { readonly 'content-language': Locale; readonly vary: 'Accept-Language' }
}

/** The list a page is about: its own address and the language its owners chose. */
export interface PageList {
  readonly address: string
  readonly language: string
}

/**
 * A page's language: `?lang=`, the list's own language, `Accept-Language`, the list's domain, the server's, `en`
 * (`forRequest`). Without a list it is the visitor's alone, so a page that must not tell whether a list exists uses
 * none. The catalog is loaded when this resolves.
 */
export async function pageLanguage(
  o: PageLanguageOptions,
  request: Request,
  list: PageList | null,
  signal?: Cancellable,
): Promise<PageLanguage> {
  const domain = list ? list.address.slice(list.address.lastIndexOf('@') + 1) : ''
  const domainDefault = domain && o.domainLanguage ? await o.domainLanguage(domain, signal) : null
  const options = { override: list?.language ?? null, domainDefault }
  const asked = (
    o.languageOf?.() ?? { forRequest: (r: Request, x: typeof options) => languageOfRequest(r, 'en', x) }
  ).forRequest(request, options)
  const locale = new URL(request.url).searchParams.get('lang') === PSEUDO_LOCALE ? PSEUDO_LOCALE : asked.locale
  await loadCatalogs(locale, [listPages.name])
  return { locale, headers: asked.headers }
}
