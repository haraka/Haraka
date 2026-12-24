import {
  type DisplayLocale,
  loadCatalogs,
  type Locale,
  matchLocale,
  namespaces,
  negotiate,
  PSEUDO_LOCALE,
  setLocale,
} from 'haraka/i18n'
import { Store } from './state/store.ts'

/** The language this device remembers; the signed-in setting is written here so the next start paints right. */
export const DEVICE_KEY = 'haraka.language'

/** The default language of the person's domain, or the server's, as the last session named it: the next start paints it before the session is there. */
export const DEFAULT_KEY = 'haraka.defaultLanguage'

/** Set when the server could not keep the person's choice: this device holds it, and an empty setting at the next sign-in does not take it away. */
export const DEVICE_OWNS_KEY = 'haraka.languageOnDevice'

export interface LanguageSources {
  /** `location.search`. */
  readonly search?: string
  /** The language the server chose for this page (`pageLanguage`): a booking page's owner or the visitor's request. */
  readonly page?: string | null
  /** The signed-in person's setting: `''` is automatic. */
  readonly account?: string | null
  readonly device?: string | null
  /** `navigator.languages`. */
  readonly languages?: readonly string[]
  /** What the server gives a person who chose nothing and whose browser speaks no language with a catalog. */
  readonly defaultLanguage?: string | null
}

/** `?lang=` names a language, or the pseudo-locale that shows what bypasses the catalog. */
const explicitOf = (search: string): string | null => new URLSearchParams(search).get('lang')

/**
 * The language of the page, first match wins: `?lang=`, the person's setting, this device's, the language the server
 * chose for the page, the browser's (a language with a catalog), the person's default (domain, else server), English.
 */
export function chooseLocale(from: LanguageSources): DisplayLocale {
  const explicit = explicitOf(from.search ?? '')
  if (explicit?.toLowerCase() === PSEUDO_LOCALE.toLowerCase()) return PSEUDO_LOCALE
  return negotiate({
    explicit,
    account: from.account ?? null,
    device: from.device ?? null,
    override: from.page ?? null,
    accept: from.languages ?? [],
    domainDefault: from.defaultLanguage ?? null,
  })
}

/**
 * The language a server-rendered page chose for itself: `window.__LANG__`, or `data-lang` on `<html>` (the page's CSP
 * allows no inline script, and `<html lang>` of the shipped page says `en` whatever the server decided). Null: the
 * server said nothing, so the browser's languages speak.
 */
export function pageLanguage(
  win: { readonly __LANG__?: unknown },
  root: { readonly dataset: Readonly<Record<string, string | undefined>> },
): string | null {
  const given = typeof win.__LANG__ === 'string' ? win.__LANG__ : root.dataset.lang
  return given && matchLocale(given) ? given : null
}

export interface LocaleEnv {
  readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  readonly search: string
  readonly languages: readonly string[]
  /** The language the server chose for the page; see {@link pageLanguage}. */
  readonly page?: string | null
  /** `document.documentElement`. */
  readonly root: { lang: string; dir: string }
  /** Keeps the language where the service worker reads it. */
  readonly remember?: (locale: Locale) => Promise<void>
  /** The namespaces to have loaded before a language shows; default: every namespace the build registered. */
  readonly names?: () => readonly string[]
}

const textDirection = (tag: string): string => {
  const locale = new Intl.Locale(tag) as Intl.Locale & { getTextInfo?: () => { direction: string } }
  return locale.getTextInfo?.().direction ?? 'ltr'
}

/**
 * The language the app shows. A change loads the catalogs first and switches after, so no text flashes in the old
 * language or in English; `<html lang>` and `dir` follow, and the device and the service worker keep the choice.
 */
export class AppLocale {
  readonly store: Store<{ readonly locale: DisplayLocale }>
  readonly #env: LocaleEnv
  #account: string | null = null
  #default: string | null
  #turn = 0

  constructor(env: LocaleEnv) {
    this.#env = env
    this.#default = env.storage.getItem(DEFAULT_KEY)
    this.store = new Store<{ readonly locale: DisplayLocale }>({ locale: 'en' })
  }

  get locale(): DisplayLocale {
    return this.store.get().locale
  }

  /** The language this device remembers; `''` when none. */
  get device(): string {
    return this.#env.storage.getItem(DEVICE_KEY) ?? ''
  }

  /** `true` after {@link setDevice}: the device holds the choice until an account setting replaces it. */
  get deviceOwns(): boolean {
    return this.#env.storage.getItem(DEVICE_OWNS_KEY) !== null
  }

  /** What the person chose, whatever `?lang=` shows now. */
  get #chosen(): Locale {
    return negotiate({
      account: this.#account,
      device: this.#env.storage.getItem(DEVICE_KEY),
      override: this.#env.page ?? null,
      accept: this.#env.languages,
      domainDefault: this.#default,
    })
  }

  /** Before the first paint: resolves the language from the URL, this device and the browser, and loads its catalogs. */
  async start(): Promise<DisplayLocale> {
    return this.#apply()
  }

  /**
   * The signed-in person's setting (`''` automatic), from `WebmailSettings` at sign-in, from the picker or from a push
   * after another device changed it. The device remembers it. `defaultLanguage` (from the session) is what the server
   * gives a person who chose nothing and whose browser speaks no language with a catalog; the device remembers that too.
   */
  async setAccount(setting: string, defaultLanguage?: string): Promise<DisplayLocale> {
    return this.setPerson(setting, defaultLanguage)
  }

  /**
   * Like {@link setAccount}, for an app whose person may have no account: `null` for the setting keeps the choice on this
   * device, so the device's language stands (a sign-in without a mailbox account, or a person who signed out).
   */
  async setPerson(setting: string | null, defaultLanguage?: string): Promise<DisplayLocale> {
    this.#account = setting
    if (defaultLanguage !== undefined) {
      this.#default = defaultLanguage
      if (matchLocale(defaultLanguage)) this.#env.storage.setItem(DEFAULT_KEY, defaultLanguage)
      else this.#env.storage.removeItem(DEFAULT_KEY)
    }
    if (setting !== null) {
      this.#env.storage.removeItem(DEVICE_OWNS_KEY)
      this.#remember(setting)
    }
    return this.#apply()
  }

  /** The person's choice on a device whose sign-in has no account to keep it in (`''` automatic). */
  async setDevice(tag: string): Promise<DisplayLocale> {
    this.#env.storage.setItem(DEVICE_OWNS_KEY, '1')
    this.#remember(tag)
    return this.#apply()
  }

  #remember(tag: string): void {
    const chosen = matchLocale(tag)
    if (chosen) this.#env.storage.setItem(DEVICE_KEY, chosen)
    else this.#env.storage.removeItem(DEVICE_KEY)
  }

  async #apply(): Promise<DisplayLocale> {
    const turn = ++this.#turn
    const next = chooseLocale({
      search: this.#env.search,
      page: this.#env.page ?? null,
      account: this.#account,
      device: this.#env.storage.getItem(DEVICE_KEY),
      languages: this.#env.languages,
      defaultLanguage: this.#default,
    })
    const names = this.#env.names?.() ?? namespaces().map((n) => n.name)
    // a catalog that fails to load renders in English: the failure is not retried
    await loadCatalogs(next, names)
    if (turn !== this.#turn) return this.locale
    setLocale(next)
    this.#env.root.lang = next
    this.#env.root.dir = textDirection(next)
    this.store.set({ locale: next })
    void this.#env.remember?.(this.#chosen).catch(() => {})
    return next
  }
}
