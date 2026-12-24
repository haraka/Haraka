import type { Shape } from '@haraka/config/schema'
import type { AccountId, Cancellable, PrincipalId } from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import { type Locale, languageForPerson, matchLocale, negotiate } from 'haraka/i18n'

/** `i18n.ini`. */
export const i18nConfigShape = {
  main: {
    /** The language of pages and mail for a person who chose none and whose domain has none. */
    language: 'enum:en|fr-CA=en',
  },
} as const satisfies Shape

/** The webmail setting of an account's owner; the JMAP service provides it (`WebmailSettings.language`). */
export interface AccountLanguages {
  /** `''` for automatic, else a locale. */
  read(account: AccountId, signal?: Cancellable): Promise<'' | Locale>
  /** Rejects when the server refuses the value. */
  write(account: AccountId, language: '' | Locale, signal?: Cancellable): Promise<void>
}

export const accountLanguagesRef = createServiceRef<AccountLanguages>('i18n.accounts')

/** What a server-rendered public page sends with its body, whatever language it chose. */
export interface RequestLanguage {
  readonly locale: Locale
  /** `Content-Language`, and `Vary: Accept-Language` because the page differs by that header. */
  readonly headers: { readonly 'content-language': Locale; readonly vary: 'Accept-Language' }
}

export interface RequestOptions {
  /** The language the owner of a booking page or list chose for it. */
  readonly override?: string | null
  /** The language of the domain the page belongs to. */
  readonly domainDefault?: string | null
}

/**
 * A public page's language, first match wins: `?lang=`, the owner's `override`, `Accept-Language`, `domainDefault`,
 * the server default, `en`. No cookie: a visitor of a public page has no device choice to remember.
 *
 * A cache of such pages keys each entry by the returned `locale`, never by the raw header, and includes it in the
 * ETag: two visitors with different `Accept-Language` values and one result share an entry.
 */
export function languageOfRequest(
  request: Request,
  serverDefault: string,
  options: RequestOptions = {},
): RequestLanguage {
  const locale = negotiate({
    explicit: new URL(request.url).searchParams.get('lang'),
    override: options.override ?? null,
    accept: request.headers.get('accept-language'),
    domainDefault: options.domainDefault ?? null,
    serverDefault,
  })
  return { locale, headers: { 'content-language': locale, vary: 'Accept-Language' } }
}

export interface PersonRef {
  readonly id: PrincipalId
  readonly account: AccountId | null
  readonly emails: readonly string[]
  readonly name: string
}

/** What the resolver reads; the auth service wires each to the directory and the JMAP service. */
export interface LanguageSources {
  /** `i18n.ini [main] language`, read at each call so a reload applies at once. */
  readonly serverDefault: () => string
  readonly principal: (id: PrincipalId, signal?: Cancellable) => Promise<PersonRef | null>
  readonly principalOfAccount: (account: AccountId, signal?: Cancellable) => Promise<PersonRef | null>
  /** Absent when no JMAP service runs: no person has a setting then. */
  readonly accounts: () => AccountLanguages | undefined
  /** The language of a mail domain; absent when domains have none. */
  readonly domainDefault?: (domain: string, signal?: Cancellable) => Promise<string | null>
}

export interface LanguageOf {
  /** The language of text written for an account's owner: their setting, their domain's, the server's, `en`. */
  forAccount(account: AccountId, signal?: Cancellable): Promise<Locale>
  forPrincipal(id: PrincipalId, signal?: Cancellable): Promise<Locale>
  /** What the person gets without a choice of their own: their domain's language, else the server's. */
  defaultForPerson(person: PersonRef | null, signal?: Cancellable): Promise<Locale>
  /** As {@link forPrincipal}, for a person already read from the directory. */
  forPerson(person: PersonRef | null, signal?: Cancellable): Promise<Locale>
  /** The person's own choice: `''` for automatic, also when they have no account. */
  setting(person: PersonRef, signal?: Cancellable): Promise<'' | Locale>
  /** Saves the choice into the person's account: `no-account` for a person without a mailbox, `no-webmail` without a JMAP service. */
  save(person: PersonRef, language: '' | Locale, signal?: Cancellable): Promise<'saved' | 'no-account' | 'no-webmail'>
  /** The language of a public page; see {@link languageOfRequest}. */
  forRequest(request: Request, options?: RequestOptions): RequestLanguage
  /** `i18n.ini [main] language`. */
  serverDefault(): Locale
}

export const languageOfRef = createServiceRef<LanguageOf>('i18n.language')

const domainOf = (person: PersonRef): string => {
  const address = person.emails[0] ?? person.name
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

export function createLanguageOf(sources: LanguageSources): LanguageOf {
  const serverDefault = (): Locale => matchLocale(sources.serverDefault()) ?? 'en'
  const settingOf = async (person: PersonRef, signal?: Cancellable): Promise<'' | Locale> =>
    person.account === null ? '' : ((await sources.accounts()?.read(person.account, signal)) ?? '')
  const domainDefaultOf = async (person: PersonRef, signal?: Cancellable) =>
    (await sources.domainDefault?.(domainOf(person), signal)) ?? null
  async function defaultForPerson(person: PersonRef | null, signal?: Cancellable): Promise<Locale> {
    if (person === null) return serverDefault()
    return languageForPerson({ domainDefault: await domainDefaultOf(person, signal), serverDefault: serverDefault() })
  }
  async function forPerson(person: PersonRef | null, signal?: Cancellable): Promise<Locale> {
    if (person === null) return serverDefault()
    return languageForPerson({
      account: await settingOf(person, signal),
      domainDefault: await domainDefaultOf(person, signal),
      serverDefault: serverDefault(),
    })
  }
  return {
    forAccount: async (account, signal) => forPerson(await sources.principalOfAccount(account, signal), signal),
    forPerson,
    defaultForPerson,
    forPrincipal: async (id, signal) => forPerson(await sources.principal(id, signal), signal),
    setting: settingOf,
    async save(person, language, signal) {
      if (person.account === null) return 'no-account'
      const accounts = sources.accounts()
      if (accounts === undefined) return 'no-webmail'
      await accounts.write(person.account, language, signal)
      return 'saved'
    },
    forRequest: (request, options) => languageOfRequest(request, serverDefault(), options),
    serverDefault,
  }
}
