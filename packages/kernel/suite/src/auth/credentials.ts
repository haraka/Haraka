import type { Cancellable, Logger, PrincipalId } from 'haraka/core'
import { createServiceRef, HarakaError } from 'haraka/core'
import type { DirectoryAdmin, DirectoryBackend, StoredCredential, WebAuthnCredential } from 'haraka/sasl'
import { reauthRequired } from './web/http.ts'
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

/**
 * Who asks for a credential change over HTTP (`/auth`, `/api/v1/me`, `/api/v1/directory`); the CLI and the server's
 * own jobs pass null.
 */
export interface CredentialActor {
  readonly principal: PrincipalId
  /** `WebAuth.recentSignIn` of the request. */
  readonly recent: boolean
  /** The request proves itself: the current password, or a secret or challenge only a recent sign-in was given. */
  readonly proved?: boolean
  /** The request's session token: a change to the actor's own credentials keeps that session. */
  readonly token: string | null
}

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

  /**
   * A change to the actor's own credentials needs a recent sign-in or a request that proves itself, whatever route it
   * takes: a borrowed session must not plant a credential, or set a password it then signs in again with. Another
   * principal's credentials are the route's to authorize (operators and tenant admins).
   */
  #authorize(actor: CredentialActor | null, target: PrincipalId): void {
    if (actor?.principal === target && !actor.recent && !actor.proved) throw reauthRequired()
  }

  get #admin(): DirectoryAdmin {
    const admin = this.#directory.admin
    if (!admin) throw new HarakaError('DIRECTORY_READ_ONLY', 'the directory is read-only')
    return admin
  }

  #keep(actor: CredentialActor | null, target: PrincipalId): string | null {
    return actor?.principal === target ? actor.token : null
  }

  async setPassword(
    actor: CredentialActor | null,
    target: PrincipalId,
    password: string,
    options: { readonly revokeAppPasswords?: boolean; readonly signal?: Cancellable } = {},
  ): Promise<void> {
    this.#authorize(actor, target)
    await this.#admin.setPassword(target, password, options.signal)
    await this.changed(target, 'password', { ...options, keep: this.#keep(actor, target) })
  }

  /** Enrols `secret` (base32), or with null removes TOTP. */
  async setTotp(
    actor: CredentialActor | null,
    target: PrincipalId,
    secret: string | null,
    signal?: Cancellable,
  ): Promise<void> {
    this.#authorize(actor, target)
    await this.#admin.setTotp(target, secret, signal)
    await this.changed(target, 'second-factor', { keep: this.#keep(actor, target), signal })
  }

  async createAppPassword(
    actor: CredentialActor | null,
    target: PrincipalId,
    label: string,
    scopes: readonly string[],
    signal?: Cancellable,
  ): Promise<{ readonly credential: StoredCredential; readonly secret: string }> {
    this.#authorize(actor, target)
    return this.#admin.createAppPassword(target, label, scopes, signal)
  }

  async addPasskey(actor: CredentialActor | null, passkey: WebAuthnCredential, signal?: Cancellable): Promise<void> {
    this.#authorize(actor, passkey.principal)
    const store = this.#directory.webauthn
    if (!store) throw new HarakaError('DIRECTORY_READ_ONLY', 'the directory keeps no passkeys')
    await store.add(passkey, signal)
  }

  /** Revoking an app password needs no recent sign-in: it only takes access away. */
  async revoke(
    actor: CredentialActor | null,
    target: PrincipalId,
    credential: StoredCredential,
    signal?: Cancellable,
  ): Promise<void> {
    if (credential.kind !== 'app-password') this.#authorize(actor, target)
    await this.#admin.revokeCredential(target, credential.id, signal)
    const change: CredentialChange =
      credential.kind === 'app-password'
        ? 'app-password'
        : credential.kind === 'totp' || credential.kind === 'webauthn'
          ? 'second-factor'
          : 'password'
    await this.changed(target, change, { keep: this.#keep(actor, target), signal })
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
