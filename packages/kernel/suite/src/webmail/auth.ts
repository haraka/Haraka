import type { FetchLike } from './jmap/client.ts'
import { signin } from './auth.i18n.ts'
import type { CredentialJson, LoginOptionsJson } from '../admin-ui/webauthn.ts'

/**
 * The sign-in endpoints the webmail uses (s-auth's `/auth`):
 * `POST login {username, password, remember}` sets an HttpOnly, SameSite=Strict session cookie (persistent when
 * `remember`) and returns a CSRF token;
 * `GET session` returns the same for a live cookie, 401 otherwise; `POST logout` ends the session.
 * The token stays in memory and goes out as `X-CSRF-Token` on every POST; nothing is written to storage.
 */
export interface AuthSession {
  readonly username: string
  readonly csrfToken: string
}

export class AuthError extends Error {
  readonly status: number
  /** `totp-required`: the account has a second factor; sign in again with `totp`. */
  readonly code: string | undefined
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'AuthError'
    this.status = status
    this.code = code
  }
}

const signInFailed = (message: string, status: number) =>
  new AuthError(signin.t('error.withHint', { message, hint: signin.t('hint') }), status)

export interface AuthOptions {
  readonly fetch?: FetchLike
  /**
   * `cookie` (default): the `/auth` endpoints above. `basic`: HTTP Basic on every JMAP request, checked at sign-in
   * against the JMAP session resource; for a server without those endpoints. The credentials stay
   * in this object's memory only, so a reload asks to sign in again.
   */
  readonly mode?: 'cookie' | 'basic'
  /** The JMAP session URL, which `basic` sign-in checks. */
  readonly sessionUrl?: string
}

export class AuthClient {
  readonly #base: string
  readonly #fetch: FetchLike
  readonly #mode: 'cookie' | 'basic'
  readonly #sessionUrl: string
  #session: AuthSession | null = null
  #basic: string | null = null

  constructor(authUrl: string, opts: AuthOptions = {}) {
    this.#base = authUrl.replace(/\/+$/, '')
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init))
    this.#mode = opts.mode ?? 'cookie'
    this.#sessionUrl = opts.sessionUrl ?? '/.well-known/jmap'
  }

  get current(): AuthSession | null {
    return this.#session
  }

  /** Headers for JMAP requests. */
  headers = (): Record<string, string> => {
    if (this.#basic !== null) return { authorization: this.#basic }
    return this.#session === null ? {} : { 'x-csrf-token': this.#session.csrfToken }
  }

  /** The live session, or null when signed out. */
  async session(signal?: AbortSignal): Promise<AuthSession | null> {
    if (this.#mode === 'basic') return this.#session
    const res = await this.#fetch(`${this.#base}/session`, {
      method: 'GET',
      signal,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
    if (res.status === 401) {
      this.#session = null
      return null
    }
    if (!res.ok) throw new AuthError(signin.t('error.service', { status: String(res.status) }), res.status)
    this.#session = (await res.json()) as AuthSession
    return this.#session
  }

  /** `remember`: "Keep me signed in on this device": the session and its cookie outlive the browser. */
  async login(username: string, password: string, totp?: string, remember = false): Promise<AuthSession> {
    if (this.#mode === 'basic') return this.#loginBasic(username, password)
    const res = await this.#fetch(`${this.#base}/login`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ username, password, remember, ...(totp ? { totp } : {}) }),
    })
    if (res.status === 401 || res.status === 403) {
      const type = ((await res.json().catch(() => ({}))) as { type?: string }).type
      if (type === 'totp-required') throw new AuthError(signin.t('error.code'), res.status, type)
      throw signInFailed(totp ? signin.t('error.codeOrPassword') : signin.t('error.credentials'), res.status)
    }
    if (res.status === 429) throw signInFailed(signin.t('error.tooMany'), res.status)
    if (!res.ok) throw signInFailed(signin.t('error.failed', { status: String(res.status) }), res.status)
    this.#session = (await res.json()) as AuthSession
    return this.#session
  }

  /** Passkeys need the `/auth` endpoints, which `basic` mode lacks. */
  get passkeys(): boolean {
    return this.#mode === 'cookie'
  }

  /** Without a username the authenticator offers its discoverable passkeys for this site. */
  async passkeyLoginOptions(username?: string): Promise<LoginOptionsJson> {
    const res = await this.#fetch(`${this.#base}/webauthn/login/options`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(username ? { username } : {}),
    })
    if (res.status === 429) throw signInFailed(signin.t('error.tooMany'), res.status)
    if (!res.ok) throw signInFailed(signin.t('error.failed', { status: String(res.status) }), res.status)
    return (await res.json()) as LoginOptionsJson
  }

  /** `remember`: as for `login`. */
  async passkeyLogin(credential: CredentialJson, remember = false): Promise<AuthSession> {
    const res = await this.#fetch(`${this.#base}/webauthn/login`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ credential, remember }),
    })
    if (res.status === 401 || res.status === 403) throw signInFailed(signin.t('error.passkey'), res.status)
    if (res.status === 429) throw signInFailed(signin.t('error.tooMany'), res.status)
    if (!res.ok) throw signInFailed(signin.t('error.failed', { status: String(res.status) }), res.status)
    this.#session = (await res.json()) as AuthSession
    return this.#session
  }

  async #loginBasic(username: string, password: string): Promise<AuthSession> {
    const bytes = new TextEncoder().encode(`${username}:${password}`)
    const basic = `Basic ${btoa(String.fromCharCode(...bytes))}`
    const res = await this.#fetch(this.#sessionUrl, {
      method: 'GET',
      credentials: 'omit',
      headers: { authorization: basic },
    })
    if (res.status === 401 || res.status === 403) throw signInFailed(signin.t('error.credentials'), res.status)
    if (!res.ok) throw signInFailed(signin.t('error.failed', { status: String(res.status) }), res.status)
    this.#basic = basic
    this.#session = { username, csrfToken: '' }
    return this.#session
  }

  /**
   * Ends every session of the account, this one too, disconnects its connected apps and revokes its app passwords
   * (`POST /auth/sign-out-everywhere`). The password stays.
   */
  async signOutEverywhere(): Promise<void> {
    const res = await this.#fetch(`${this.#base}/sign-out-everywhere`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...this.headers() },
      body: '{}',
    })
    if (!res.ok) throw new AuthError(signin.t('error.signOutEverywhere', { status: String(res.status) }), res.status)
    this.#basic = null
    this.#session = null
  }

  async logout(): Promise<void> {
    if (this.#mode === 'basic') {
      this.#basic = null
      this.#session = null
      return
    }
    const headers = { 'content-type': 'application/json', ...this.headers() }
    this.#session = null
    await this.#fetch(`${this.#base}/logout`, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: '{}',
    }).catch(() => {})
  }
}
