import { timingSafeEqual } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  type AuthIdentity,
  type Cancellable,
  type DomainName,
  HarakaError,
  hasControl,
  type Logger,
  type PrincipalId,
  type Protocol,
  type SessionId,
  type TlsInfo,
} from '#core'
import type {
  AuthFailureSink,
  AuthThrottle,
  DirectoryBackend,
  Principal,
  ScramSecrets,
  TokenLiveness,
  TokenVerifier,
} from '../directory.ts'
import type { AuthFailureReason, AuthResult, SaslContext } from '../sasl.ts'
import { cramMd5Digest } from './md5.ts'

export interface AuthPolicy {
  /** 06 M16: PLAIN, LOGIN and IMAP LOGIN only after TLS. */
  readonly plaintextWithoutTls: boolean
  /** An account with TOTP enrolled logs in to IMAP/SMTP/POP3 with app passwords only (its password needs the code). */
  readonly totpBlocksPasswords: boolean
  /** A PLAIN authzid may name another user (`mayImpersonate`) on IMAP, POP3 and ManageSieve. */
  readonly impersonation: boolean
}

export const DEFAULT_POLICY: AuthPolicy = {
  plaintextWithoutTls: false,
  totpBlocksPasswords: true,
  impersonation: false,
}

export interface AuthenticatorOptions {
  readonly directory: DirectoryBackend
  readonly log: Logger
  readonly throttle?: AuthThrottle
  readonly failureSinks?: readonly AuthFailureSink[]
  readonly tokens?: readonly TokenVerifier[]
  readonly policy?: Partial<AuthPolicy>
  readonly now?: () => number
  /** The principal's credential generation (`SessionStore.generation`); without it a login lasts while enabled. */
  readonly generation?: (principal: PrincipalId, signal?: Cancellable) => Promise<number>
}

/** What a successful login rests on, for `Authenticator.current`. */
export interface LoginBasis {
  readonly authzid?: string | null
  /** The principal the authzid named, when it is not the one that authenticated (impersonation). */
  readonly as?: Principal
  /** The app password it used. */
  readonly credentialId?: string
  /** The token's own check (a web session token). */
  readonly live?: TokenLiveness['live']
}

interface Login {
  /** The principal whose credential this login rests on, when it is not the identity's (impersonation). */
  readonly actor: PrincipalId | null
  readonly generation: Promise<number> | null
  readonly credentialId: string | null
  readonly live: TokenLiveness['live'] | null
}

export interface PasswordOptions {
  /** App passwords count. Web logins say false: an app password must not skip the TOTP code. */
  readonly appPasswords?: boolean
  /** The caller checks the TOTP code itself (web login), so an enrolled account may use its password. */
  readonly secondFactor?: boolean
}

/** `node:diagnostics_channel` names and messages of authentication (core `DiagnosticChannels` style). */
export interface AuthChannels {
  /** One credential check's outcome: `ok`, or the `AuthFailureReason`. The user name is not in it: not a label. */
  'haraka:auth': {
    readonly session: SessionId | null
    readonly protocol: Protocol
    readonly mechanism: string
    readonly result: 'ok' | AuthFailureReason
  }
  /** A login as another user (`AuthPolicy.impersonation`), also counted in `haraka:auth` as `ok`. */
  'haraka:auth:impersonation': {
    readonly session: SessionId | null
    readonly protocol: Protocol
  }
}

const authChannel = diagnostics_channel.channel('haraka:auth')
const impersonationChannel = diagnostics_channel.channel('haraka:auth:impersonation')

// SMTP and HTTP are left out: an impersonated submission would send as anyone, an HTTP login would get the admin
// API and the web settings. A mailbox copy (imapsync) needs only these.
const IMPERSONATION_PROTOCOLS: ReadonlySet<Protocol> = new Set(['imap', 'pop3', 'managesieve'])

/** An operator may act as any user; a tenant-admin as a user of its own tenant who is not an operator (as in the admin API). */
function mayImpersonate(actor: Principal, target: Principal): boolean {
  if (target.kind !== 'individual' || target.disabled || actor.disabled) return false
  const roles = actor.roles ?? []
  if (roles.includes('operator')) return true
  return (
    roles.includes('tenant-admin') &&
    actor.tenant !== null &&
    target.tenant === actor.tenant &&
    !target.roles?.includes('operator')
  )
}

const domainOf = (p: Principal): DomainName | null => {
  const email = p.emails[0]
  const at = email?.lastIndexOf('@') ?? -1
  return at > 0 ? ((email as string).slice(at + 1).toLowerCase() as DomainName) : null
}

/** The login a verified client certificate names: its subject `emailAddress`, else its `CN`. */
export function certificateLogin(peer: NonNullable<TlsInfo['peer']>): string | null {
  return peer.emailAddress || peer.subject || null
}

export function identityOf(
  principal: Principal,
  username: string,
  mechanism: string,
  credential: AuthIdentity['credential'],
): AuthIdentity {
  return {
    principal: principal.id,
    account: principal.account,
    username,
    authzid: null,
    mechanism,
    credential,
    tenant: principal.tenant,
    domain: domainOf(principal),
  }
}

/**
 * The one place credentials are checked: every mechanism, IMAP LOGIN, POP3 and the web login call it, so throttling,
 * failure reporting and the disabled/TOTP/app-password rules hold for every protocol.
 */
export class Authenticator {
  readonly directory: DirectoryBackend
  readonly policy: AuthPolicy
  readonly tokens: readonly TokenVerifier[]
  readonly #log: Logger
  readonly #throttle: AuthThrottle | undefined
  readonly #sinks: readonly AuthFailureSink[]
  readonly #now: () => number
  readonly #generation: AuthenticatorOptions['generation']
  /** Each identity `succeed` returned, with what it rests on. */
  readonly #logins = new WeakMap<AuthIdentity, Login>()
  /** Per connection, the names `throttled` found locked for it. */
  readonly #locked = new WeakMap<SaslContext, Set<string>>()

  constructor(options: AuthenticatorOptions) {
    this.directory = options.directory
    this.policy = { ...DEFAULT_POLICY, ...options.policy }
    this.tokens = options.tokens ?? []
    this.#log = options.log
    this.#throttle = options.throttle
    this.#sinks = [...(options.throttle ? [options.throttle] : []), ...(options.failureSinks ?? [])]
    this.#now = options.now ?? Date.now
    this.#generation = options.generation
  }

  log(ctx?: SaslContext): Logger {
    return ctx?.sessionId ? this.#log.child({ conn_id: ctx.sessionId as SessionId }) : this.#log
  }

  /**
   * Null to go ahead (after the throttle's delay); a failure when the IP is banned. An account locked for this source
   * goes ahead too, and `lockedOut` then turns the right credentials into the wrong-password answer: a refusal of its
   * own would tell a real account from a made-up name.
   */
  async throttled(
    ctx: SaslContext,
    username: string,
    signal?: Cancellable,
    mechanism = '',
  ): Promise<AuthResult | null> {
    if (!this.#throttle) return null
    const verdict = await this.#throttle.check(ctx.remoteIp, username, signal)
    if (verdict.delayMs) await sleep(verdict.delayMs, undefined, { signal })
    const locked = this.#locked.get(ctx) ?? new Set<string>()
    if (verdict.locked) {
      this.#locked.set(ctx, locked)
      locked.add(username)
      this.log(ctx).notice(`auth: ${JSON.stringify(username)} is locked from ip=${ctx.remoteIp}; answering as failed`)
    } else locked.delete(username)
    if (!verdict.blocked) return null
    this.log(ctx).notice(`auth refused: too many failures ip=${ctx.remoteIp} user=${JSON.stringify(username)}`)
    this.#publish(ctx, mechanism, 'too-many-attempts')
    return { ok: false, reason: 'too-many-attempts' }
  }

  /** Whether the last `throttled` for this name on this connection found it locked: its right credentials fail. */
  lockedOut(ctx: SaslContext, username: string): boolean {
    return this.#locked.get(ctx)?.has(username) === true
  }

  #session(ctx: SaslContext): AuthChannels['haraka:auth:impersonation'] {
    return { session: ctx.sessionId ? (ctx.sessionId as SessionId) : null, protocol: ctx.protocol }
  }

  #publish(ctx: SaslContext, mechanism: string, result: AuthChannels['haraka:auth']['result']): void {
    if (authChannel.hasSubscribers) authChannel.publish({ ...this.#session(ctx), mechanism, result })
  }

  /**
   * RFC 4013 §2.3: a login, password or authzid with a control character is malformed for every mechanism and
   * protocol, so a CR/LF never reaches a directory backend's wire protocol or a log line. The failure counts against
   * the IP only: the login is not one an account can have.
   */
  refuseControls(ctx: SaslContext, mechanism: string, ...values: (string | null)[]): AuthResult | null {
    return values.some((v) => v !== null && hasControl(v)) ? this.fail(ctx, '', mechanism, 'malformed') : null
  }

  /** Reports the failure to the ban service and every sink, then returns it. */
  fail(ctx: SaslContext, username: string, mechanism: string, reason: AuthFailureReason): AuthResult {
    if (reason !== 'aborted' && reason !== 'temporary' && reason !== 'too-many-attempts') {
      const event = { ip: ctx.remoteIp, username, protocol: ctx.protocol, reason, at: this.#now() }
      for (const sink of this.#sinks) sink.record(event)
    }
    this.log(ctx).info(`auth failed mech=${mechanism} user=${JSON.stringify(username)} reason=${reason}`)
    this.#publish(ctx, mechanism, reason)
    return { ok: false, reason }
  }

  succeed(
    ctx: SaslContext,
    principal: Principal,
    username: string,
    mechanism: string,
    credential: AuthIdentity['credential'],
    basis: LoginBasis = {},
  ): AuthResult & { ok: true } {
    this.#throttle?.success({ ip: ctx.remoteIp, username, protocol: ctx.protocol, at: this.#now() })
    const line = `auth ok mech=${mechanism} user=${JSON.stringify(username)} principal=${principal.id}`
    const as = basis.as
    if (as) {
      this.log(ctx).notice(
        `${line} impersonating=${JSON.stringify(as.name)} protocol=${ctx.protocol} ip=${ctx.remoteIp}`,
      )
      if (impersonationChannel.hasSubscribers) impersonationChannel.publish(this.#session(ctx))
    } else this.log(ctx).info(line)
    this.#publish(ctx, mechanism, 'ok')
    // An impersonated login is the target's own: mailbox, Sieve scripts and log lines downstream all use its login.
    const base = identityOf(as ?? principal, as ? as.name : username, mechanism, credential)
    const identity = !as && basis.authzid ? { ...base, authzid: basis.authzid } : base
    // An app password or a token has its own check; anything else holds until the next credential change. A failed
    // read counts as a change.
    const own = basis.credentialId !== undefined || basis.live !== undefined
    this.#logins.set(identity, {
      actor: as ? principal.id : null,
      generation: own || !this.#generation ? null : this.#generation(principal.id).catch(() => -1),
      credentialId: basis.credentialId ?? null,
      live: basis.live ?? null,
    })
    return { ok: true, identity }
  }

  /** The app password an identity from `succeed` logged in with. */
  credentialId(identity: AuthIdentity): string | null {
    return this.#logins.get(identity)?.credentialId ?? null
  }

  /**
   * The principal while the login that made `identity` still holds: not disabled or deleted, its app password not
   * revoked, its token still live, and no credential change since (`Credentials.changed`). Long sessions (IMAP, JMAP
   * push channels, cached HTTP Basic) ask this again from time to time.
   */
  async current(identity: AuthIdentity, signal?: Cancellable): Promise<Principal | null> {
    const principal = await this.directory.principal(identity.principal, signal)
    if (!principal || principal.disabled) return null
    const login = this.#logins.get(identity)
    if (!login) return principal
    const actor = login.actor ? await this.directory.principal(login.actor, signal) : principal
    if (!actor || (actor !== principal && !mayImpersonate(actor, principal))) return null
    let holds = true
    if (login.live) holds = await login.live(signal)
    else if (login.credentialId) {
      const credentials = (await this.directory.credentials?.(actor.id, signal)) ?? []
      holds = credentials.some((c) => c.id === login.credentialId)
    } else if (login.generation && this.#generation)
      holds = (await login.generation) === (await this.#generation(actor.id, signal))
    return holds ? principal : null
  }

  /**
   * A login: found and an individual. Shared accounts (support@) never authenticate; members reach them with their own
   * logins. Callers say `disabled` only after the credential checked out, so only its holder learns it.
   */
  async #principal(username: string, signal?: Cancellable): Promise<Principal | 'unknown-user'> {
    const principal = await this.directory.lookup(username, signal)
    return principal?.kind === 'individual' ? principal : 'unknown-user'
  }

  /** RFC 4616 §2: an authzid naming another identity is refused unless it resolves to the same principal. */
  async authorize(principalId: PrincipalId, authzid: string | null, signal?: Cancellable): Promise<boolean> {
    if (authzid === null) return true
    const target = await this.directory.lookup(authzid, signal)
    return target?.id === principalId
  }

  /**
   * The principal a PLAIN authzid names: `actor` itself, or with `impersonation` on another user `actor` may act as
   * (`mayImpersonate`) on a mailbox protocol. Null: refused.
   */
  async #actingAs(
    ctx: SaslContext,
    actor: Principal,
    authzid: string | null,
    signal?: Cancellable,
  ): Promise<Principal | null> {
    if (authzid === null) return actor
    const target = await this.directory.lookup(authzid, signal)
    if (target?.id === actor.id) return actor
    if (!target || !this.policy.impersonation || !IMPERSONATION_PROTOCOLS.has(ctx.protocol)) return null
    return mayImpersonate(actor, target) ? target : null
  }

  async password(
    ctx: SaslContext,
    mechanism: string,
    username: string,
    password: string,
    authzid: string | null,
    options: PasswordOptions = {},
    signal?: Cancellable,
  ): Promise<AuthResult> {
    const malformed = this.refuseControls(ctx, mechanism, username, password, authzid)
    if (malformed) return malformed
    try {
      const refused = await this.throttled(ctx, username, signal, mechanism)
      if (refused) return refused
      const principal = await this.#principal(username, signal)
      if (typeof principal === 'string') {
        await this.directory.decoyPassword?.(username, password, signal)
        return this.fail(ctx, username, mechanism, principal)
      }
      const check = await this.directory.verifyPassword(principal.id, password, signal)
      if (!check.ok || this.lockedOut(ctx, username)) return this.fail(ctx, username, mechanism, 'bad-credentials')
      if (principal.disabled) return this.fail(ctx, username, mechanism, 'disabled')
      const credential = check.credential ?? 'password'
      if (credential === 'app-password') {
        const scopes = check.scopes ?? []
        const allowed =
          options.appPasswords !== false &&
          (scopes.length === 0 || scopes.includes(ctx.service) || scopes.includes(ctx.protocol))
        if (!allowed) return this.fail(ctx, username, mechanism, 'bad-credentials')
      } else if (
        !options.secondFactor &&
        this.policy.totpBlocksPasswords &&
        (await this.hasTotp(principal.id, signal))
      ) {
        return this.fail(ctx, username, mechanism, 'bad-credentials')
      }
      const as = await this.#actingAs(ctx, principal, authzid, signal)
      if (!as) return this.fail(ctx, username, mechanism, 'bad-credentials')
      return this.succeed(ctx, principal, username, mechanism, credential, {
        authzid,
        ...(as === principal ? {} : { as }),
        ...(check.credentialId && credential === 'app-password' ? { credentialId: check.credentialId } : {}),
      })
    } catch (err) {
      return this.#error(ctx, username, mechanism, err)
    }
  }

  async hasTotp(principal: PrincipalId, signal?: Cancellable): Promise<boolean> {
    const credentials = (await this.directory.credentials?.(principal, signal)) ?? []
    return credentials.some((c) => c.kind === 'totp')
  }

  /** CRAM-MD5 (RFC 2195): `digest` is the client's lower-case hex HMAC-MD5 of `challenge`. */
  async cramMd5(
    ctx: SaslContext,
    username: string,
    challenge: Uint8Array,
    digest: string,
    signal?: Cancellable,
  ): Promise<AuthResult> {
    const malformed = this.refuseControls(ctx, 'CRAM-MD5', username)
    if (malformed) return malformed
    try {
      const refused = await this.throttled(ctx, username, signal, 'CRAM-MD5')
      if (refused) return refused
      const principal = await this.#principal(username, signal)
      if (typeof principal === 'string') return this.fail(ctx, username, 'CRAM-MD5', principal)
      const contexts = await this.directory.cramMd5?.(principal.id, signal)
      const expected = contexts ? cramMd5Digest(contexts, challenge) : null
      const given = Buffer.from(digest.toLowerCase(), 'hex')
      const ok = expected !== null && given.length === expected.length && timingSafeEqual(given, expected)
      const blocked = this.policy.totpBlocksPasswords && (await this.hasTotp(principal.id, signal))
      if (!ok || blocked || this.lockedOut(ctx, username)) {
        return this.fail(ctx, username, 'CRAM-MD5', 'bad-credentials')
      }
      if (principal.disabled) return this.fail(ctx, username, 'CRAM-MD5', 'disabled')
      return this.succeed(ctx, principal, username, 'CRAM-MD5', 'password')
    } catch (err) {
      return this.#error(ctx, username, 'CRAM-MD5', err)
    }
  }

  /**
   * RFC 4422 Appendix A EXTERNAL over a verified TLS client certificate: the login is the certificate's
   * `emailAddress` (else its CN); an authzid must name the same principal.
   */
  async certificate(ctx: SaslContext, authzid: string | null, signal?: Cancellable): Promise<AuthResult> {
    const peer = ctx.tls?.verified ? ctx.tls.peer : null
    const login = peer ? certificateLogin(peer) : null
    const label = login ?? ''
    const malformed = this.refuseControls(ctx, 'EXTERNAL', authzid)
    if (malformed) return malformed
    if (!login) return this.fail(ctx, label, 'EXTERNAL', 'bad-credentials')
    try {
      const refused = await this.throttled(ctx, login, signal, 'EXTERNAL')
      if (refused) return refused
      const principal = await this.#principal(login, signal)
      if (typeof principal === 'string') return this.fail(ctx, login, 'EXTERNAL', principal)
      if (this.lockedOut(ctx, login)) return this.fail(ctx, login, 'EXTERNAL', 'bad-credentials')
      if (principal.disabled) return this.fail(ctx, login, 'EXTERNAL', 'disabled')
      if (!(await this.authorize(principal.id, authzid, signal)))
        return this.fail(ctx, login, 'EXTERNAL', 'bad-credentials')
      return this.succeed(ctx, principal, login, 'EXTERNAL', 'certificate', { authzid })
    } catch (err) {
      return this.#error(ctx, login, 'EXTERNAL', err)
    }
  }

  /**
   * SCRAM key material, or a reason for an unknown or unusable login; the mechanism then runs on decoy secrets. A
   * disabled principal gets its real secrets: the mechanism says `disabled` only after a valid proof.
   */
  async scram(
    username: string,
    signal?: Cancellable,
  ): Promise<{ principal: Principal; secrets: ScramSecrets } | AuthFailureReason> {
    const principal = await this.#principal(username, signal)
    if (typeof principal === 'string') return principal
    if (this.policy.totpBlocksPasswords && (await this.hasTotp(principal.id, signal))) return 'bad-credentials'
    const secrets = await this.directory.scramSecrets?.(principal.id, 'SCRAM-SHA-256', signal)
    return secrets ? { principal, secrets } : 'bad-credentials'
  }

  /** A bearer token: the first verifier that recognises it names the principal; `username`, when given, must match. */
  async token(
    ctx: SaslContext,
    mechanism: string,
    token: string,
    username: string | null,
    signal?: Cancellable,
  ): Promise<AuthResult> {
    const label = username ?? ''
    const malformed = this.refuseControls(ctx, mechanism, username)
    if (malformed) return malformed
    try {
      const refused = await this.throttled(ctx, label, signal, mechanism)
      if (refused) return refused
      let found: Principal | null = null
      let live: TokenLiveness['live']
      for (const verifier of this.tokens) {
        const hit = await verifier.verify(token, signal)
        if (!hit) continue
        found =
          'principal' in hit
            ? await this.directory.principal(hit.principal, signal)
            : await this.directory.lookup(hit.login, signal)
        live = hit.live
        break
      }
      if (found?.kind !== 'individual' || this.lockedOut(ctx, label))
        return this.fail(ctx, label, mechanism, 'bad-credentials')
      if (found.disabled) return this.fail(ctx, label, mechanism, 'disabled')
      if (username !== null && !(await this.authorize(found.id, username, signal))) {
        return this.fail(ctx, label, mechanism, 'bad-credentials')
      }
      return this.succeed(ctx, found, username ?? found.name, mechanism, 'token', live ? { live } : {})
    } catch (err) {
      return this.#error(ctx, label, mechanism, err)
    }
  }

  #error(ctx: SaslContext, username: string, mechanism: string, err: unknown): AuthResult {
    if (signalAborted(err)) {
      this.#publish(ctx, mechanism, 'aborted')
      return { ok: false, reason: 'aborted' }
    }
    this.log(ctx).error(`auth backend error mech=${mechanism} user=${JSON.stringify(username)}`, err as Error)
    this.#publish(ctx, mechanism, 'temporary')
    const error =
      err instanceof HarakaError
        ? err
        : new HarakaError('AUTH_BACKEND', 'directory backend failed', { cause: err, temporary: true })
    return { ok: false, reason: 'temporary', error }
  }
}

const signalAborted = (err: unknown) =>
  err instanceof Error && (err.name === 'AbortError' || (err as { code?: string }).code?.startsWith('ABORT_') === true)
