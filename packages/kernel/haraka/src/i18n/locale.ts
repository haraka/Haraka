/** The locales with a catalog. Any `fr` or `fr-*` tag resolves to `fr-CA`; any other language has no catalog. */
export type Locale = 'en' | 'fr-CA'

export const LOCALES: readonly Locale[] = ['en', 'fr-CA']

export const DEFAULT_LOCALE: Locale = 'en'

/** English with accents, padding and brackets, to find clipped layouts and unrouted strings; never negotiated. */
export const PSEUDO_LOCALE = 'en-XA'

/** A locale a translator can render: a catalog locale or the pseudo-locale. */
export type DisplayLocale = Locale | typeof PSEUDO_LOCALE

/** The BCP 47 tag `Intl` formats a locale with. */
export const intlTag = (locale: DisplayLocale): string => (locale === 'fr-CA' ? 'fr-CA' : 'en')

const MAX_TAG = 35
const MAX_ENTRIES = 32

const isAlpha = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
const isDigit = (code: number) => code >= 48 && code <= 57

/** `fr`, `fr_CA`, `FR-fr` → `fr-CA`; `en-GB` → `en`; any other language → undefined. */
export function matchLocale(tag: string | null | undefined): Locale | undefined {
  if (typeof tag !== 'string' || tag.length === 0 || tag.length > MAX_TAG) return undefined
  let sep = 0
  while (sep < tag.length && tag[sep] !== '-' && tag[sep] !== '_') sep++
  const primary = tag.slice(0, sep).toLowerCase()
  if (primary === 'fr') return 'fr-CA'
  if (primary === 'en') return 'en'
  return undefined
}

/** {@link matchLocale}, with `en` for an unsupported or empty tag. */
export const resolveLocale = (tag: string | null | undefined): Locale => matchLocale(tag) ?? DEFAULT_LOCALE

export interface AcceptedLanguage {
  readonly tag: string
  readonly q: number
}

/** A q value is `0` to `1` with up to three decimals (RFC 9110 §12.4.2); anything else is junk. */
function parseQ(text: string): number {
  let dot = -1
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 46 && dot < 0) dot = i
    else if (!isDigit(code)) return Number.NaN
  }
  if (text.length === 0 || (dot >= 0 && text.length - dot > 4)) return Number.NaN
  const q = Number(text)
  return q >= 0 && q <= 1 ? q : Number.NaN
}

/** A language range is letters, digits and hyphens (RFC 4647 §2.1); `*` is a wildcard. */
function isRange(tag: string): boolean {
  if (tag.length === 0 || tag.length > MAX_TAG) return false
  for (let i = 0; i < tag.length; i++) {
    const code = tag.charCodeAt(i)
    if (!isAlpha(code) && !isDigit(code) && code !== 45) return false
  }
  return true
}

/**
 * The ranges of an `Accept-Language` header, highest q first and in header order within one q. Wildcards, `q=0` and
 * malformed entries are dropped. One forward scan, so a hostile header costs time linear in its length.
 */
export function parseAcceptLanguage(header: string | null | undefined): AcceptedLanguage[] {
  const out: AcceptedLanguage[] = []
  if (typeof header !== 'string') return out
  let start = 0
  while (start <= header.length && out.length < MAX_ENTRIES) {
    let end = header.indexOf(',', start)
    if (end < 0) end = header.length
    const entry = header.slice(start, end)
    start = end + 1
    const semi = entry.indexOf(';')
    const tag = (semi < 0 ? entry : entry.slice(0, semi)).trim()
    if (!isRange(tag)) continue
    let q = 1
    if (semi >= 0) {
      const param = entry.slice(semi + 1).trim()
      const eq = param.indexOf('=')
      if ((param[0] !== 'q' && param[0] !== 'Q') || eq < 0 || param.slice(1, eq).trim() !== '') continue
      q = parseQ(param.slice(eq + 1).trim())
    }
    if (Number.isNaN(q) || q === 0) continue
    out.push({ tag, q })
  }
  return out.sort((a, b) => b.q - a.q)
}

export interface Negotiation {
  /** `?lang=` on the URL. */
  readonly explicit?: string | null
  /** The signed-in person's own setting; blank when automatic. */
  readonly account?: string | null
  /** The language this device remembers; blank when the person chose none. */
  readonly device?: string | null
  /** The owner of a booking page or list chose a language for it. */
  readonly override?: string | null
  /** An `Accept-Language` header, or `navigator.languages`. */
  readonly accept?: string | readonly string[] | null
  /** The language of the domain the page or person belongs to. */
  readonly domainDefault?: string | null
  /** `i18n.ini [main] language`. */
  readonly serverDefault?: string | null
}

/**
 * The language of a page, first match wins: `explicit` (`?lang=`), `account`, `device`, `override`, `accept`,
 * `domainDefault`, `serverDefault`, `en`. A source in a language without a catalog has no opinion, so
 * `Accept-Language: de, fr` gives `fr-CA`. The owner's override sits below the visitor's own picks and above the
 * browser's language.
 */
export function negotiate(from: Negotiation): Locale {
  const direct =
    matchLocale(from.explicit) ?? matchLocale(from.account) ?? matchLocale(from.device) ?? matchLocale(from.override)
  if (direct) return direct
  const ranges =
    typeof from.accept === 'string' ? parseAcceptLanguage(from.accept).map((r) => r.tag) : (from.accept ?? [])
  for (let i = 0; i < ranges.length; i++) {
    const found = matchLocale(ranges[i])
    if (found) return found
  }
  return languageForPerson(from)
}

export interface PersonLanguage {
  readonly account?: string | null
  readonly domainDefault?: string | null
  readonly serverDefault?: string | null
}

/** The language of text a server writes for a person without a browser at hand: `account`, `domainDefault`, `serverDefault`, `en`. */
export const languageForPerson = (from: PersonLanguage): Locale =>
  matchLocale(from.account) ?? matchLocale(from.domainDefault) ?? matchLocale(from.serverDefault) ?? DEFAULT_LOCALE

/**
 * The language a server-rendered page shows: `resolved` (what negotiation chose), or the pseudo-locale when the request
 * asks `?lang=en-XA`, which negotiation never returns. A page in the pseudo-locale checks layouts only.
 */
export const displayLocaleOf = (request: Request, resolved: Locale): DisplayLocale =>
  new URL(request.url).searchParams.get('lang')?.toLowerCase() === PSEUDO_LOCALE.toLowerCase()
    ? PSEUDO_LOCALE
    : resolved
