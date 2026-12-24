import { ApiClient, ApiError, type FetchLike } from './api.ts'
import { AuthClient } from './auth.ts'
import { BansApi, DirectoryApi, MeApi, type Principal } from './directory.ts'
import { adminErrors } from './errors.i18n.ts'
import { describeError } from './format.ts'
import { ListsApi } from './lists.ts'
import { type Access, accessOf } from './nav.ts'
import { OnboardApi } from './onboard.ts'
import { OutboundApi } from './outbound.ts'
import { RetentionApi } from './retention.ts'
import type { RuntimeConfig } from './runtime-config.ts'
import { ServerApi } from './server-api.ts'
import { SharingApi } from './sharing.ts'
import { StorageApi } from './storage.ts'
import { SuppressionApi } from './suppression.ts'
import { Store } from './store.ts'
import { TodoApi } from './todo.ts'
import type { CredentialJson, LoginOptionsJson } from './webauthn.ts'

/** What the session needs of the language holder (`AppLocale`): the browser app passes it, tests and servers do without. */
export interface LanguageHolder {
  /** The signed-in person: their setting (`null`: the sign-in has no account to keep it, so the device's stands) and the default of their domain or the server. */
  setPerson(setting: string | null, defaultLanguage?: string): Promise<unknown>
  /** The choice of a person whose sign-in has no account to keep it in. */
  setDevice(tag: string): Promise<unknown>
  /** The language this device remembers; `''` when none. */
  readonly device: string
  /** The device holds the choice because the server could not keep it. */
  readonly deviceOwns: boolean
}

/** `language` and `effectiveLanguage` of `GET /api/v1/me`. */
export interface SessionLanguage {
  /** The person's own choice: `''` automatic, `en` or `fr-CA`. */
  readonly setting: string
  /** What the person's pages and mail use. */
  readonly effective: string
  /** `false`: the sign-in has no mailbox account, so the choice lives on this device only. */
  readonly mailbox: boolean
}

export interface SessionState {
  /** `totp`: the password was right and the account needs its second factor. */
  readonly status: 'loading' | 'signed-out' | 'totp' | 'ready'
  readonly principal: Principal | null
  readonly access: Access | null
  readonly error: string | null
  readonly busy: boolean
  /** Null until signed in, and where the server has no language service. */
  readonly language: SessionLanguage | null
}

const signInFailed = (err: unknown) => {
  const hint = adminErrors.t('signin.hint')
  return `${describeError(err)} ${hint}`
}

/**
 * The signed-in admin session: sign-in (with the TOTP step), the principal and its roles from `/api/v1/me`, and one
 * client per API. Credentials typed at the TOTP step stay in this object until the code is entered or the user goes back.
 */
export class AdminSession {
  readonly auth: AuthClient
  readonly api: ApiClient
  readonly directory: DirectoryApi
  readonly me: MeApi
  readonly bans: BansApi
  readonly onboard: OnboardApi
  readonly server: ServerApi
  readonly sharing: SharingApi
  readonly lists: ListsApi
  readonly retention: RetentionApi
  readonly suppression: SuppressionApi
  readonly outbound: OutboundApi
  readonly storage: StorageApi
  readonly todo: TodoApi
  readonly store = new Store<SessionState>({
    status: 'loading',
    principal: null,
    access: null,
    error: null,
    busy: false,
    language: null,
  })
  readonly #locale: LanguageHolder | undefined
  #pending: { username: string; password: string; remember: boolean } | null = null

  constructor(config: Pick<RuntimeConfig, 'authUrl' | 'apiUrl'>, fetchImpl?: FetchLike, locale?: LanguageHolder) {
    this.#locale = locale
    this.auth = new AuthClient(config.authUrl, fetchImpl)
    this.api = new ApiClient({
      base: config.apiUrl,
      csrf: this.auth.csrf,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      onUnauthenticated: () => this.#signedOut(adminErrors.t('error.unauthenticated')),
    })
    this.directory = new DirectoryApi(this.api)
    this.me = new MeApi(this.api)
    this.bans = new BansApi(this.api)
    this.onboard = new OnboardApi(this.api)
    this.server = new ServerApi(this.api)
    this.sharing = new SharingApi(this.api)
    this.lists = new ListsApi(this.api, this.server)
    this.retention = new RetentionApi(this.api)
    this.suppression = new SuppressionApi(this.api)
    this.outbound = new OutboundApi(this.api)
    this.storage = new StorageApi(this.api)
    this.todo = new TodoApi(this.api)
  }

  get state(): SessionState {
    return this.store.get()
  }

  #signedOut(error: string | null = null): void {
    this.auth.forget()
    this.#pending = null
    this.store.set({ status: 'signed-out', principal: null, access: null, error, busy: false, language: null })
    void this.#locale?.setPerson(null)
  }

  /** The principal and its language; the language is on screen before the signed-in app renders. */
  async #load(): Promise<void> {
    const me = (await this.me.me()) as Principal & { language?: string; effectiveLanguage?: string }
    // an account whose server cannot keep the choice reports an empty setting: the device's choice stands
    const mailbox = me.account !== null && !(me.language === '' && this.#locale?.deviceOwns === true)
    const language: SessionLanguage | null =
      me.language === undefined ? null : { setting: me.language, effective: me.effectiveLanguage ?? '', mailbox }
    this.#pending = null
    await this.#locale?.setPerson(language?.mailbox ? language.setting : null, language?.effective)
    this.store.set({
      status: 'ready',
      principal: me,
      access: accessOf(me),
      error: null,
      busy: false,
      language,
    })
  }

  /**
   * The person's language: `''` automatic, `en` or `fr-CA`. A sign-in without a mailbox account (409) keeps the choice on
   * this device.
   */
  async setLanguage(choice: string): Promise<void> {
    try {
      const saved = await this.api.put<{ language: string; effectiveLanguage: string }>('/me/language', {
        language: choice,
      })
      const language = { setting: saved.language, effective: saved.effectiveLanguage, mailbox: true }
      await this.#locale?.setPerson(language.setting, language.effective)
      this.store.set({ language })
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409)) throw err
      await this.#locale?.setDevice(choice)
      const { language } = this.state
      if (language) this.store.set({ language: { ...language, setting: choice, mailbox: false } })
    }
  }

  /** What a language picker shows as chosen: the account's setting, or the device's where the sign-in has no account. */
  get languageChoice(): string {
    const { language } = this.state
    return language?.mailbox ? language.setting : (this.#locale?.device ?? '')
  }

  /** Picks up a live session cookie (a reload). */
  async boot(): Promise<void> {
    try {
      if ((await this.auth.session()) === null) return this.#signedOut()
      await this.#load()
    } catch (err) {
      this.#signedOut(describeError(err))
    }
  }

  async signIn(username: string, password: string, remember = false): Promise<void> {
    this.store.set({ busy: true, error: null })
    try {
      await this.auth.login({ username, password, remember })
    } catch (err) {
      if (err instanceof ApiError && err.type === 'totp-required') {
        this.#pending = { username, password, remember }
        this.store.set({ status: 'totp', busy: false, error: null })
        return
      }
      this.store.set({ status: 'signed-out', busy: false, error: signInFailed(err) })
      return
    }
    await this.#afterSignIn()
  }

  async #afterSignIn(): Promise<void> {
    try {
      await this.#load()
    } catch (err) {
      this.store.set({ status: 'signed-out', busy: false, error: describeError(err) })
    }
  }

  /**
   * Passwordless sign-in. `getCredential` is the browser's `navigator.credentials.get` around the options; a cancelled
   * prompt rejects with the browser's own error, which is shown as it is.
   */
  async signInWithPasskey(
    username: string,
    getCredential: (options: LoginOptionsJson) => Promise<CredentialJson>,
    remember = false,
  ): Promise<void> {
    this.store.set({ busy: true, error: null })
    try {
      await this.auth.passkeyLogin(
        await getCredential(await this.auth.passkeyLoginOptions(username || undefined)),
        remember,
      )
      await this.#load()
    } catch (err) {
      this.store.set({ status: 'signed-out', busy: false, error: describeError(err) })
    }
  }

  /** The TOTP step; a wrong code stays on it. */
  async submitTotp(code: string): Promise<void> {
    const pending = this.#pending
    if (pending === null) return this.#signedOut()
    this.store.set({ busy: true, error: null })
    try {
      await this.auth.login({ ...pending, totp: code })
    } catch (err) {
      this.store.set({ busy: false, error: signInFailed(err) })
      return
    }
    await this.#afterSignIn()
  }

  cancelTotp(): void {
    this.#signedOut()
  }

  async signOut(): Promise<void> {
    try {
      await this.auth.logout()
    } catch {
      // the session may already be gone server-side; signed out either way
    }
    this.#signedOut()
  }

  /** `AuthClient.signOutEverywhere`, then the sign-in screen. */
  async signOutEverywhere(): Promise<void> {
    await this.auth.signOutEverywhere()
    this.#signedOut()
  }

  /** Re-reads the principal (after a self-service change). */
  async refresh(): Promise<void> {
    try {
      await this.#load()
    } catch (err) {
      this.store.set({ error: describeError(err) })
    }
  }
}
