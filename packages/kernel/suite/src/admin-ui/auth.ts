import { ApiError, type FetchLike, reach } from './api.ts'
import type { CredentialJson, LoginOptionsJson, RegisterOptionsJson } from './webauthn.ts'

/** What `/auth/login` and `/auth/session` answer for a cookie session. */
export interface AuthSession {
  readonly principal: string
  readonly account: string | null
  readonly username: string
  readonly tenant: string | null
  readonly domain: string | null
  readonly csrfToken: string
  readonly expiresAt?: number
}

export interface LoginInput {
  readonly username: string
  readonly password: string
  readonly totp?: string
  /** "Keep me signed in on this device". */
  readonly remember?: boolean
}

export interface PasswordChangeOptions {
  /** Also revoke every app password, which ends the mail apps signed in with them. */
  readonly revokeAppPasswords?: boolean
}

export interface TotpEnrolment {
  /** Base32 (RFC 4648), for typing into an authenticator. */
  readonly secret: string
  /** `otpauth://totp/...`, for the QR code. */
  readonly uri: string
}

/**
 * s-auth's web sign-in (`/auth`): an HttpOnly session cookie plus a CSRF token that lives only in this object, never
 * in storage. A reload gets it back from `GET /auth/session`. A password change keeps this session and ends the others.
 */
export class AuthClient {
  readonly #base: string
  readonly #fetch: FetchLike
  #session: AuthSession | null = null

  constructor(authUrl: string, fetchImpl?: FetchLike) {
    this.#base = authUrl.replace(/\/+$/, '')
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init))
  }

  get current(): AuthSession | null {
    return this.#session
  }

  csrf = (): string | null => this.#session?.csrfToken ?? null

  /** Signed out locally, e.g. after a 401 from the API. */
  forget(): void {
    this.#session = null
  }

  async #call(path: string, method: 'GET' | 'POST', body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (method === 'POST') headers['content-type'] = 'application/json'
    const token = this.csrf()
    if (method === 'POST' && token !== null) headers['x-csrf-token'] = token
    const res = await reach(this.#fetch, `${this.#base}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    })
    if (!res.ok) throw await ApiError.from(res)
    return res
  }

  /** The live session, or null when signed out. */
  async session(): Promise<AuthSession | null> {
    try {
      this.#session = (await (await this.#call('/session', 'GET')).json()) as AuthSession
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        this.#session = null
        return null
      }
      throw err
    }
    return this.#session
  }

  /** Throws `ApiError` with type `totp-required` when the account has TOTP and no code was given. */
  async login(input: LoginInput): Promise<AuthSession> {
    const body = {
      username: input.username,
      password: input.password,
      remember: input.remember ?? false,
      ...(input.totp ? { totp: input.totp } : {}),
    }
    this.#session = (await (await this.#call('/login', 'POST', body)).json()) as AuthSession
    return this.#session
  }

  async logout(): Promise<void> {
    try {
      await this.#call('/logout', 'POST')
    } finally {
      this.#session = null
    }
  }

  /**
   * Proves the password again (with `totp` when the account has two-step sign-in): adding or removing a passkey,
   * changing two-step sign-in and creating an app password need a sign-in in the last 5 minutes (`reauth-required`).
   */
  async reauth(password: string, totp?: string): Promise<void> {
    const body = { password, ...(totp ? { totp } : {}) }
    this.#session = (await (await this.#call('/reauth', 'POST', body)).json()) as AuthSession
  }

  /** Every other session of the account ends; this one continues. */
  async changePassword(current: string, next: string, options: PasswordChangeOptions = {}): Promise<void> {
    const body = { current, new: next, revokeAppPasswords: options.revokeAppPasswords ?? false }
    this.#session = (await (await this.#call('/password', 'POST', body)).json()) as AuthSession
  }

  /** Ends every session of the account (this one too), its OAuth grants and app passwords. */
  async signOutEverywhere(): Promise<void> {
    await this.#call('/sign-out-everywhere', 'POST')
    this.#session = null
  }

  async totpSetup(): Promise<TotpEnrolment> {
    return (await (await this.#call('/totp/setup', 'POST')).json()) as TotpEnrolment
  }

  async totpConfirm(code: string): Promise<void> {
    await this.#call('/totp/confirm', 'POST', { code })
  }

  async totpDisable(code: string): Promise<void> {
    await this.#call('/totp/disable', 'POST', { code })
  }

  async passkeyRegisterOptions(): Promise<RegisterOptionsJson> {
    return (await (await this.#call('/webauthn/register/options', 'POST')).json()) as RegisterOptionsJson
  }

  async passkeyRegister(credential: CredentialJson, label: string): Promise<void> {
    await this.#call('/webauthn/register', 'POST', { credential, label })
  }

  /** Without a username the authenticator offers its discoverable passkeys for this site. */
  async passkeyLoginOptions(username?: string): Promise<LoginOptionsJson> {
    return (await (
      await this.#call('/webauthn/login/options', 'POST', username ? { username } : {})
    ).json()) as LoginOptionsJson
  }

  async passkeyLogin(credential: CredentialJson, remember = false): Promise<AuthSession> {
    this.#session = (await (
      await this.#call('/webauthn/login', 'POST', { credential, remember })
    ).json()) as AuthSession
    return this.#session
  }
}
