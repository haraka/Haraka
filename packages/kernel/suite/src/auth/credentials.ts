import type { Cancellable, Logger, PrincipalId } from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import type { DirectoryBackend } from 'haraka/sasl'
import type { SessionStore } from './web/sessions.ts'

/**
 * Why a principal's credentials changed. Every kind but `app-password` starts a new credential generation, which ends
 * the principal's web sessions (except the one that made the change), OAuth grants and protocol logins made with the
 * password or a token. Passkeys are credentials and stay. App passwords are separate credentials and stay unless
 * `revokeAppPasswords` asks for it (each is listed and revocable on its own, and a new password should not silently
 * sign every phone's mail app out).
 * `app-password` ends what that one app password opened; `sign-out-everywhere` always revokes every app password.
 */
export type CredentialChange =
  /** Set by the user, an admin or the CLI. */
  | 'password'
  /** TOTP enrolled or removed, a passkey removed. */
  | 'second-factor'
  /** One app password revoked. */
  | 'app-password'
  | 'disabled'
  | 'deleted'
  | 'sign-out-everywhere'

/** In-process notice of `Credentials.changed`, so open channels re-check at once instead of at their next interval. */
export interface CredentialEvents {
  subscribe(listener: (principal: PrincipalId) => void): () => void
}

export const credentialEventsRef = createServiceRef<CredentialEvents>('auth.credentials')

/** What a principal is told after its password changed. */
export interface PasswordNotice {
  readonly appPasswordsRevoked: boolean
}

export interface CredentialsOptions {
  readonly sessions: SessionStore
  readonly directory: DirectoryBackend
  readonly log: Logger
  /** Tells the principal its password changed (a mail); a failure is logged and the change stands. */
  readonly notifyPassword?: (principal: PrincipalId, notice: PasswordNotice, signal?: Cancellable) => Promise<void>
}

/**
 * The one path every credential change takes (password set or reset, second factor changed, app password revoked,
 * account disabled or deleted, sign out everywhere), so no path forgets to end what the old credentials opened.
 */
export class Credentials implements CredentialEvents {
  readonly #sessions: SessionStore
  readonly #directory: DirectoryBackend
  readonly #log: Logger
  readonly #notifyPassword: CredentialsOptions['notifyPassword']
  readonly #listeners = new Set<(principal: PrincipalId) => void>()

  constructor(options: CredentialsOptions) {
    this.#sessions = options.sessions
    this.#directory = options.directory
    this.#log = options.log
    this.#notifyPassword = options.notifyPassword
  }

  /** Call after the change is stored. `keep` is the session token of the request that made it. */
  async changed(
    principal: PrincipalId,
    change: CredentialChange,
    options: {
      readonly keep?: string | null
      readonly revokeAppPasswords?: boolean
      readonly signal?: Cancellable
    } = {},
  ): Promise<void> {
    const { keep = null, signal } = options
    const revokeAppPasswords = change === 'sign-out-everywhere' || options.revokeAppPasswords === true
    if (revokeAppPasswords) {
      const admin = this.#directory.admin
      for (const c of (await this.#directory.credentials?.(principal, signal)) ?? [])
        if (c.kind === 'app-password') await admin?.revokeCredential(principal, c.id, signal)
    }
    if (change !== 'app-password')
      await this.#sessions.revokeAll(principal, change === 'sign-out-everywhere' ? null : keep, signal)
    const choice = change === 'password' ? ` app-passwords=${revokeAppPasswords ? 'revoked' : 'kept'}` : ''
    this.#log.notice(`credentials changed principal=${principal} change=${change}${choice}`)
    for (const listener of this.#listeners) listener(principal)
    if (change === 'password' && this.#notifyPassword) {
      await this.#notifyPassword(principal, { appPasswordsRevoked: revokeAppPasswords }, signal).catch((err: unknown) =>
        this.#log.warn(`password notice to principal=${principal} not sent: ${(err as Error).message}`),
      )
    }
  }

  subscribe(listener: (principal: PrincipalId) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}
