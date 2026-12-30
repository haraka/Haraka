import { createHash, randomBytes } from 'node:crypto'
import type { AuthIdentity, Cancellable, KeyValueStore, Logger } from 'haraka/core'
import { unmapIpv4 } from 'haraka/core/public-net'
import { type CredentialActor, Credentials } from '../credentials.ts'
import type { DirectoryBackend, Principal } from 'haraka/sasl'
import { safeEqual } from '../directory/sql.ts'
import { Authenticator, identityOf } from 'haraka/sasl'
import type { AuthResult, SaslContext } from 'haraka/sasl'
import { newTotpSecret, totpUri, verifyTotp } from '../totp.ts'
import { type Expected, verifyAssertion, verifyRegistration, WebAuthnError } from '../webauthn.ts'
import {
  booleanField,
  type ClientInfo,
  cookies,
  HttpError,
  json,
  noContent,
  problem,
  readBody,
  reauthRequired,
  SAFE_METHODS,
  stringField,
  withinBudget,
} from './http.ts'
import type { SessionStore, WebSession } from './sessions.ts'

export interface WebAuthOptions {
  readonly authenticator: Authenticator
  readonly sessions: SessionStore
  /** Password and second-factor changes, and sign out everywhere, go through it. Default: one over `sessions`. */
  readonly credentials?: Credentials
  /** Holds TOTP enrolments awaiting their first code. */
  readonly kv: KeyValueStore
  /** `__Host-` keeps the cookie on this exact origin over HTTPS (RFC 6265bis §4.1.3.2). */
  readonly cookieName?: string
  /** HTTP Basic for JMAP/DAV clients: app passwords, or the password of an account without TOTP. */
  readonly allowBasic?: boolean
  /** Origins allowed to send cookie-authenticated unsafe requests, besides the request's own. */
  readonly origins?: readonly string[]
  /** `issuer` in TOTP enrolment URIs. */
  readonly issuer?: string
  readonly minPasswordLength?: number
  /** WebAuthn relying party id; default the request's host name. */
  readonly rpId?: string
  readonly now?: () => number
}

export type VerifiedRequest =
  | {
      readonly ok: true
      readonly identity: AuthIdentity
      readonly principal: Principal
      readonly via: 'cookie' | 'bearer' | 'basic'
      /** The web session, for cookie and session-token requests. */
      readonly session: WebSession | null
      readonly token: string | null
    }
  /** `response` is the 401/403/429/503 to send. */
  | { readonly ok: false; readonly response: Response }

export interface VerifyOptions {
  /** Accept app passwords and session tokens made from them (JMAP, DAV). */
  readonly appPasswords?: boolean
  /**
   * The service the login is for, matched against an app password's scopes beside the protocol `http`; default
   * `http`. A login accepted for one service is not accepted for another.
   */
  readonly service?: string
}

/** The app-password scope and login service of the file mounts (WebDAV `/dav/files`, JMAP FileNode transfers). */
export const FILES_SERVICE = 'files'

/** Browsers send Fetch Metadata on every request; native JMAP/DAV clients do not. */
const fromBrowser = (request: Request) =>
  request.headers.has('sec-fetch-mode') || request.headers.has('cookie') || request.headers.has('x-csrf-token')

/**
 * A password over HTTP needs a known peer (auto-ban counts by IP) and TLS, or a loopback peer: a same-host proxy that
 * terminated TLS, or local development.
 */
const passwordPeer = (info: ClientInfo | undefined): boolean =>
  !!info?.ip && (info.secure === true || /^127\.|^::1$/.test(unmapIpv4(info.ip)))

/**
 * Verifies a request for the file mounts: Basic and Bearer, app passwords scoped `files` (or `http`, or unscoped).
 * Cookie sessions verify too; a mount that refuses them checks `via`.
 */
export function requireFilesScope(
  web: Pick<WebAuth, 'verifyRequest'>,
  request: Request,
  info?: ClientInfo,
  signal?: Cancellable,
): Promise<VerifiedRequest> {
  return web.verifyRequest(request, info, signal, { appPasswords: true, service: FILES_SERVICE })
}

/**
 * HTTP Basic for a service composed with a directory but without `WebAuth` (JMAP, DAV in tests and embeddings): the
 * same `Authenticator` rules as every other login (shared accounts, disabled, TOTP, app-password scopes, control
 * characters, decoy timing) and the same peer rule. Null for anything that is not a good Basic login.
 */
export function directoryBasic(
  directory: DirectoryBackend,
  log: Logger,
  service = 'http',
): (authorization: string | null, info: ClientInfo | undefined, signal?: Cancellable) => Promise<Principal | null> {
  const auth = new Authenticator({ directory, log })
  return async (authorization, info, signal) => {
    if (!authorization || !/^basic /i.test(authorization) || !passwordPeer(info)) return null
    const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8')
    const colon = decoded.indexOf(':')
    if (colon < 1) return null
    const ctx: SaslContext = { protocol: 'http', remoteIp: info?.ip ?? '', tls: null, service, host: '' }
    const result = await auth.password(
      ctx,
      'BASIC',
      decoded.slice(0, colon),
      decoded.slice(colon + 1),
      null,
      {},
      signal,
    )
    return result.ok ? directory.principal(result.identity.principal, signal) : null
  }
}

/** How recent a sign-in must be to add or remove a passkey, turn TOTP on or off, or create an app password. */
export const RECENT_SIGN_IN_MS = 5 * 60_000

export { reauthRequired } from './http.ts'

const BASIC_CACHE_MS = 60_000
const BASIC_CACHE_MAX = 1000
const TOTP_PENDING_SECONDS = 600

const statusOf = (result: AuthResult & { ok: false }): Response => {
  if (result.reason === 'too-many-attempts')
    return problem(429, 'too-many-attempts', undefined, { 'retry-after': '900' })
  if (result.reason === 'temporary') return problem(503, 'temporarily-unavailable', undefined, { 'retry-after': '30' })
  return problem(401, 'invalid-credentials')
}

/**
 * Web session auth for JMAP, the webmail and the admin API (`/auth` mount, `verifyRequest`). Browsers get an opaque
 * token in an HttpOnly, Secure, SameSite=Strict cookie plus a CSRF token for unsafe methods; API clients get the same
 * kind of token as a Bearer.
 */
export class WebAuth {
  readonly #auth: Authenticator
  readonly #sessions: SessionStore
  readonly #credentials: Credentials
  readonly #kv: KeyValueStore
  readonly #cookie: string
  readonly #basic: boolean
  readonly #origins: ReadonlySet<string>
  readonly #issuer: string
  readonly #minPassword: number
  readonly #rpId: string | undefined
  readonly #now: () => number
  readonly #basicCache = new Map<string, { identity: AuthIdentity; until: number }>()

  constructor(options: WebAuthOptions) {
    this.#auth = options.authenticator
    this.#sessions = options.sessions
    this.#credentials =
      options.credentials ??
      new Credentials({
        sessions: options.sessions,
        directory: options.authenticator.directory,
        log: options.authenticator.log(),
      })
    this.#kv = options.kv
    this.#cookie = options.cookieName ?? '__Host-haraka_session'
    this.#basic = options.allowBasic ?? true
    this.#origins = new Set(options.origins ?? [])
    this.#issuer = options.issuer ?? 'Haraka'
    this.#minPassword = options.minPasswordLength ?? 8
    this.#rpId = options.rpId
    this.#now = options.now ?? Date.now
  }

  get sessions(): SessionStore {
    return this.#sessions
  }

  get credentials(): Credentials {
    return this.#credentials
  }

  #ctx(request: Request, info: ClientInfo | undefined, service: string): SaslContext {
    return {
      protocol: 'http',
      remoteIp: info?.ip ?? '',
      tls: null,
      service,
      host: new URL(request.url).hostname,
      ...(info?.sessionId ? { sessionId: info.sessionId } : {}),
    }
  }

  #unauthenticated(): Response {
    const schemes = ['Bearer realm="haraka"', ...(this.#basic ? ['Basic realm="haraka", charset="UTF-8"'] : [])]
    return problem(401, 'unauthenticated', undefined, { 'www-authenticate': schemes.join(', ') })
  }

  /** The request's own origin, or one in `origins`; a request without Origin must come from the same site. */
  #sameOrigin(request: Request): boolean {
    const origin = request.headers.get('origin')
    if (origin) return origin === new URL(request.url).origin || this.#origins.has(origin)
    const site = request.headers.get('sec-fetch-site')
    return site === null || site === 'same-origin' || site === 'none'
  }

  async #fromSession(
    token: string,
    session: WebSession,
    via: 'cookie' | 'bearer',
    signal?: Cancellable,
  ): Promise<VerifiedRequest> {
    const principal = await this.#auth.directory.principal(session.principal, signal)
    if (!principal || principal.disabled) return { ok: false, response: this.#unauthenticated() }
    if (session.credentialId) {
      const credentials = (await this.#auth.directory.credentials?.(principal.id, signal)) ?? []
      if (!credentials.some((c) => c.id === session.credentialId))
        return { ok: false, response: this.#unauthenticated() }
    }
    const identity = identityOf(principal, session.username, session.mechanism, session.credential)
    return { ok: true, identity, principal, via, session, token }
  }

  /**
   * Checks `Authorization: Bearer` (a session token, then the other token verifiers such as OIDC), `Basic`, or the
   * session cookie. Cookie requests with an unsafe method need `X-CSRF-Token` and a same-origin Origin. An app password
   * (or a session token made from one) is refused unless `appPasswords`: only the data services (JMAP, DAV) take them,
   * so a device's credential cannot manage the account or reach the admin API.
   */
  async verifyRequest(
    request: Request,
    info?: ClientInfo,
    signal?: Cancellable,
    options: VerifyOptions = {},
  ): Promise<VerifiedRequest> {
    const verified = await this.#verify(request, info, signal, options.service ?? 'http')
    if (verified.ok && verified.identity.credential === 'app-password' && !options.appPasswords)
      return { ok: false, response: problem(403, 'app-password-not-allowed', 'sign in with the account password') }
    // A Basic challenge on a page's fetch() makes browsers open their own password dialog over the app's sign-in.
    if (!verified.ok && verified.response.status === 401 && this.#basic && fromBrowser(request)) {
      return {
        ok: false,
        response: problem(401, 'unauthenticated', undefined, { 'www-authenticate': 'Bearer realm="haraka"' }),
      }
    }
    return verified
  }

  async #verify(
    request: Request,
    info: ClientInfo | undefined,
    signal: Cancellable | undefined,
    service: string,
  ): Promise<VerifiedRequest> {
    try {
      const authorization = request.headers.get('authorization')
      if (authorization) return await this.#authorization(request, authorization, info, signal, service)
      const token = cookies(request).get(this.#cookie)
      if (!token) return { ok: false, response: this.#unauthenticated() }
      const session = await this.#sessions.get(token, signal)
      if (session?.kind !== 'cookie') return { ok: false, response: this.#unauthenticated() }
      if (!SAFE_METHODS.has(request.method)) {
        const csrf = request.headers.get('x-csrf-token') ?? ''
        if (!this.#sameOrigin(request) || !safeEqual(csrf, session.csrf)) {
          return {
            ok: false,
            response: problem(403, 'csrf', 'missing or wrong X-CSRF-Token, or a cross-origin request'),
          }
        }
      } else if (request.headers.has('upgrade') && !this.#sameOrigin(request)) {
        // A WebSocket handshake is a GET that opens a read-write channel and cannot carry X-CSRF-Token; browsers
        // always send Origin on it, and a same-site sibling host still gets a SameSite=Strict cookie
        return { ok: false, response: problem(403, 'csrf', 'cross-origin WebSocket') }
      }
      return await this.#fromSession(token, session, 'cookie', signal)
    } catch (err) {
      if (signal?.aborted) throw err
      return { ok: false, response: problem(503, 'temporarily-unavailable', undefined, { 'retry-after': '30' }) }
    }
  }

  async #authorization(
    request: Request,
    authorization: string,
    info: ClientInfo | undefined,
    signal: Cancellable | undefined,
    service: string,
  ): Promise<VerifiedRequest> {
    const space = authorization.indexOf(' ')
    const scheme = authorization.slice(0, space).toLowerCase()
    const value = authorization.slice(space + 1).trim()
    if (space > 0 && scheme === 'bearer' && value) {
      const session = await this.#sessions.get(value, signal)
      if (session) return this.#fromSession(value, session, 'bearer', signal)
      const result = await this.#auth.token(this.#ctx(request, info, service), 'BEARER', value, null, signal)
      return this.#fromResult(result, 'bearer', value, signal)
    }
    if (space > 0 && scheme === 'basic' && this.#basic && passwordPeer(info)) {
      const decoded = Buffer.from(value, 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      if (colon < 1) return { ok: false, response: this.#unauthenticated() }
      // the service is part of the key: the scope check ran for it alone
      const key = createHash('sha256').update(`${service}\0${decoded}`).digest('base64')
      const cached = this.#basicCache.get(key)
      if (cached && cached.until > this.#now()) {
        const principal = await this.#auth.current(cached.identity, signal)
        if (principal)
          return { ok: true, identity: cached.identity, principal, via: 'basic', session: null, token: null }
      }
      const username = decoded.slice(0, colon)
      const result = await this.#auth.password(
        this.#ctx(request, info, service),
        'BASIC',
        username,
        decoded.slice(colon + 1),
        null,
        {},
        signal,
      )
      const verified = await this.#fromResult(result, 'basic', null, signal)
      if (verified.ok) {
        if (this.#basicCache.size >= BASIC_CACHE_MAX) this.#basicCache.clear()
        this.#basicCache.set(key, {
          identity: verified.identity,
          until: this.#now() + BASIC_CACHE_MS,
        })
      }
      return verified
    }
    return { ok: false, response: this.#unauthenticated() }
  }

  async #fromResult(
    result: AuthResult,
    via: 'bearer' | 'basic',
    token: string | null,
    signal?: Cancellable,
  ): Promise<VerifiedRequest> {
    if (!result.ok)
      return {
        ok: false,
        response:
          result.reason === 'bad-credentials' || result.reason === 'unknown-user' || result.reason === 'disabled'
            ? this.#unauthenticated()
            : statusOf(result),
      }
    const principal = await this.#auth.directory.principal(result.identity.principal, signal)
    if (!principal) return { ok: false, response: this.#unauthenticated() }
    return { ok: true, identity: result.identity, principal, via, session: null, token }
  }

  /** A session that asked to be remembered gets a persistent cookie that ends with the session; any other ends with the browser. */
  #setCookie(token: string, session: WebSession): string {
    const maxAge = session.remember ? `; Max-Age=${this.#secondsUntil(this.#sessions.absoluteEnd(session))}` : ''
    return `${this.#cookie}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict${maxAge}`
  }

  #secondsUntil(at: number): number {
    return Math.max(0, Math.floor((at - this.#now()) / 1000))
  }

  /** OAuth's `expires_in`: how long the token lasts if it is not used again. */
  #secondsToEnd(session: WebSession): number {
    return this.#secondsUntil(this.#sessions.endsAt(session).at)
  }

  #clearCookie(): string {
    return `${this.#cookie}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
  }

  /** Password (plus TOTP when enrolled) → identity; app passwords only when `appPasswords`. */
  async #login(
    request: Request,
    body: Record<string, unknown>,
    info: ClientInfo | undefined,
    appPasswords: boolean,
    signal?: Cancellable,
  ): Promise<AuthIdentity | Response> {
    const username = stringField(body, 'username', true)
    const password = stringField(body, 'password', true)
    const code = stringField(body, 'totp')
    const ctx = this.#ctx(request, info, 'http')
    const result = await this.#auth.password(
      ctx,
      'PASSWORD',
      username,
      password,
      null,
      { appPasswords, secondFactor: true },
      signal,
    )
    if (!result.ok) return statusOf(result)
    if (result.identity.credential === 'app-password') return result.identity
    const secret = await this.#auth.directory.totp?.secret(result.identity.principal, signal)
    if (!secret) return result.identity
    if (!code) return problem(401, 'totp-required')
    const step = verifyTotp(secret, code, this.#now())
    if (step === null || !(await this.#auth.directory.totp?.consume(result.identity.principal, step, signal))) {
      return statusOf(this.#auth.fail(ctx, username, 'TOTP', 'bad-credentials') as AuthResult & { ok: false })
    }
    return result.identity
  }

  #describe(identity: AuthIdentity, session: WebSession | null) {
    return {
      principal: identity.principal,
      account: identity.account,
      username: identity.username,
      tenant: identity.tenant,
      domain: identity.domain,
      ...(session?.kind === 'cookie' ? { csrfToken: session.csrf } : {}),
      ...(session ? { expiresAt: this.#sessions.endsAt(session).at } : {}),
    }
  }

  /** The `/auth` HttpMount: login, token, logout, session, password and TOTP enrolment. */
  async handle(request: Request, signal?: Cancellable, info?: ClientInfo): Promise<Response> {
    try {
      const path = new URL(request.url).pathname.replace(/^\/auth/, '').replace(/\/$/, '') || '/'
      const route = `${request.method} ${path}`
      switch (route) {
        case 'POST /login':
        case 'POST /token': {
          if (route === 'POST /login' && !this.#sameOrigin(request)) return problem(403, 'csrf', 'cross-origin login')
          const body = await readBody(request)
          const isToken = route === 'POST /token'
          const identity = await this.#login(request, body, info, isToken, signal)
          if (identity instanceof Response) return identity
          const { token, session } = await this.#sessions.create(
            identity,
            isToken ? 'bearer' : 'cookie',
            signal,
            this.#auth.credentialId(identity),
            undefined,
            rememberField(body),
          )
          if (isToken) {
            return json({
              access_token: token,
              token_type: 'Bearer',
              expires_in: this.#secondsToEnd(session),
              ...this.#describe(identity, session),
            })
          }
          return json(this.#describe(identity, session), 200, { 'set-cookie': this.#setCookie(token, session) })
        }
        case 'GET /session': {
          const auth = await this.verifyRequest(request, info, signal, { appPasswords: true })
          if (!auth.ok) return auth.response
          return json(this.#describe(auth.identity, auth.session))
        }
        case 'POST /logout': {
          const auth = await this.verifyRequest(request, info, signal, { appPasswords: true })
          if (!auth.ok) return auth.response
          if (auth.session && auth.token) await this.#sessions.revoke(auth.token, signal)
          return noContent(auth.via === 'cookie' ? { 'set-cookie': this.#clearCookie() } : {})
        }
        case 'POST /password':
          return await this.#changePassword(request, info, signal)
        case 'POST /reauth':
          return await this.#reauth(request, info, signal)
        case 'POST /sign-out-everywhere': {
          const signed = await this.#signedIn(request, info, signal, false)
          if (signed instanceof Response) return signed
          await this.#credentials.changed(signed.auth.principal.id, 'sign-out-everywhere', { signal })
          return noContent(signed.auth.via === 'cookie' ? { 'set-cookie': this.#clearCookie() } : {})
        }
        case 'POST /webauthn/register/options':
        case 'POST /webauthn/register':
        case 'POST /webauthn/login/options':
        case 'POST /webauthn/login':
          return await this.#webauthn(request, path, info, signal)
        case 'POST /totp/setup':
        case 'POST /totp/confirm':
        case 'POST /totp/disable':
          return await this.#totp(request, path, info, signal)
        default:
          return problem(404, 'not-found')
      }
    } catch (err) {
      if (err instanceof HttpError)
        return problem(err.status, err.type, err.message === err.type ? undefined : err.message)
      if (signal?.aborted) throw err
      return problem(503, 'temporarily-unavailable', undefined, { 'retry-after': '30' })
    }
  }

  /** A signed-in request that may manage the account; `writable`: the directory must take changes. */
  async #signedIn(request: Request, info: ClientInfo | undefined, signal?: Cancellable, writable = true) {
    const auth = await this.verifyRequest(request, info, signal)
    if (!auth.ok) return auth.response
    const admin = this.#auth.directory.admin
    if (!admin && writable) throw new HttpError(405, 'read-only-directory')
    return { auth, admin: admin as NonNullable<typeof admin> }
  }

  /**
   * Whether the request proved a credential within `RECENT_SIGN_IN_MS`: HTTP Basic on every request, a session when
   * it signed in or re-authenticated that recently. A token from elsewhere (OIDC) never does.
   */
  recentSignIn(auth: VerifiedRequest & { ok: true }): boolean {
    if (auth.via === 'basic') return true
    return auth.session !== null && this.#now() - (auth.session.authAt ?? 0) <= RECENT_SIGN_IN_MS
  }

  /** The request's side of a credential change (`Credentials`). */
  actor(auth: VerifiedRequest & { ok: true }): CredentialActor {
    return { principal: auth.principal.id, recent: this.recentSignIn(auth), token: auth.token }
  }

  /** The password (and the TOTP code when enrolled) again, for a change that needs `recentSignIn`. */
  async #reauth(request: Request, info: ClientInfo | undefined, signal?: Cancellable): Promise<Response> {
    const auth = await this.verifyRequest(request, info, signal)
    if (!auth.ok) return auth.response
    if (!auth.session || !auth.token) throw new HttpError(400, 'invalid-request', 'only a session signs in again')
    const body = { ...(await readBody(request)), username: auth.principal.name }
    const identity = await this.#login(request, body, info, false, signal)
    if (identity instanceof Response) return identity
    const session = await this.#sessions.reauthenticated(auth.token, signal)
    return json(this.#describe(auth.identity, session))
  }

  /** The session the request came with keeps working; a request without one gets a new bearer token. */
  async #afterChange(auth: VerifiedRequest & { ok: true }, signal?: Cancellable): Promise<Response> {
    if (auth.session && auth.token) {
      const describe = this.#describe(auth.identity, auth.session)
      if (auth.via === 'cookie') return json(describe, 200, { 'set-cookie': this.#setCookie(auth.token, auth.session) })
      return json({
        ...describe,
        access_token: auth.token,
        token_type: 'Bearer',
        expires_in: this.#secondsToEnd(auth.session),
      })
    }
    const { token, session } = await this.#sessions.create(auth.identity, 'bearer', signal)
    const describe = this.#describe(auth.identity, session)
    return json({
      ...describe,
      access_token: token,
      token_type: 'Bearer',
      expires_in: this.#secondsToEnd(session),
    })
  }

  async #changePassword(request: Request, info: ClientInfo | undefined, signal?: Cancellable): Promise<Response> {
    const signed = await this.#signedIn(request, info, signal)
    if (signed instanceof Response) return signed
    const { auth } = signed
    const body = await readBody(request)
    const current = stringField(body, 'current', true)
    const next = stringField(body, 'new', true)
    const revokeAppPasswords = booleanField(body, 'revokeAppPasswords')
    if ([...next].length < this.#minPassword) {
      throw new HttpError(400, 'weak-password', `at least ${this.#minPassword} characters`)
    }
    const ctx = this.#ctx(request, info, 'http')
    const check = await this.#auth.password(
      ctx,
      'PASSWORD',
      auth.principal.name,
      current,
      null,
      { appPasswords: false, secondFactor: true },
      signal,
    )
    if (!check.ok) return statusOf(check)
    await this.#credentials.setPassword({ ...this.actor(auth), proved: true }, auth.principal.id, next, {
      revokeAppPasswords,
      signal,
    })
    return this.#afterChange(auth, signal)
  }

  async #totp(request: Request, path: string, info: ClientInfo | undefined, signal?: Cancellable): Promise<Response> {
    const signed = await this.#signedIn(request, info, signal)
    if (signed instanceof Response) return signed
    const { auth } = signed
    // confirm finishes what setup started, and only a recent sign-in got the pending secret
    if (path !== '/totp/confirm' && !this.recentSignIn(auth)) throw reauthRequired()
    const pendingKey = `auth:totp-pending:${auth.principal.id}`
    const totp = this.#auth.directory.totp
    if (!totp) throw new HttpError(405, 'totp-unsupported')
    if (path === '/totp/setup') {
      if (await totp.secret(auth.principal.id, signal)) throw new HttpError(409, 'totp-enrolled', 'disable TOTP first')
      const secret = newTotpSecret()
      await this.#kv.set(pendingKey, secret, TOTP_PENDING_SECONDS, signal)
      return json({ secret, uri: totpUri(secret, auth.principal.emails[0] ?? auth.principal.name, this.#issuer) })
    }
    const code = stringField(await readBody(request), 'code', true)
    const ctx = this.#ctx(request, info, 'http')
    const refused = await this.#auth.throttled(ctx, auth.principal.name, signal, 'TOTP')
    if (refused) return statusOf(refused as AuthResult & { ok: false })
    if (path === '/totp/confirm') {
      const pending = await this.#kv.get(pendingKey, signal)
      if (!pending) throw new HttpError(409, 'totp-not-pending', 'call /auth/totp/setup first')
      const step = verifyTotp(pending, code, this.#now())
      if (step === null || this.#auth.lockedOut(ctx, auth.principal.name))
        return statusOf(
          this.#auth.fail(ctx, auth.principal.name, 'TOTP', 'bad-credentials') as AuthResult & { ok: false },
        )
      // only a recent sign-in was given the pending secret
      await this.#credentials.setTotp({ ...this.actor(auth), proved: true }, auth.principal.id, pending, signal)
      await totp.consume(auth.principal.id, step, signal)
      await this.#kv.delete(pendingKey, signal)
      return noContent()
    }
    const secret = await totp.secret(auth.principal.id, signal)
    if (!secret) throw new HttpError(409, 'totp-not-enrolled')
    const step = verifyTotp(secret, code, this.#now())
    const locked = this.#auth.lockedOut(ctx, auth.principal.name)
    if (step === null || locked || !(await totp.consume(auth.principal.id, step, signal))) {
      return statusOf(
        this.#auth.fail(ctx, auth.principal.name, 'TOTP', 'bad-credentials') as AuthResult & { ok: false },
      )
    }
    await this.#credentials.setTotp(this.actor(auth), auth.principal.id, null, signal)
    return noContent()
  }

  #expected(request: Request, type: Expected['type'], challenge: string): Expected {
    const url = new URL(request.url)
    return {
      type,
      challenge,
      origins: new Set([url.origin, ...this.#origins]),
      rpId: this.#rpId ?? url.hostname,
      userVerification: true,
    }
  }

  /**
   * Passkeys (W3C WebAuthn Level 2): a signed-in user registers one; `login` then signs in without a password. User
   * verification is required, so a passkey stands for both factors.
   */
  async #webauthn(
    request: Request,
    path: string,
    info: ClientInfo | undefined,
    signal?: Cancellable,
  ): Promise<Response> {
    const store = this.#auth.directory.webauthn
    if (!store) throw new HttpError(405, 'webauthn-unsupported')
    const rpId = this.#rpId ?? new URL(request.url).hostname
    const ctx = this.#ctx(request, info, 'http')
    if (path === '/webauthn/login/options') {
      if (!this.#sameOrigin(request)) return problem(403, 'csrf', 'cross-origin login')
      await readBody(request)
      if (!(await withinBudget(this.#kv, 'auth:webauthn:budget', info, WEBAUTHN_CHALLENGES_PER_MINUTE, 60, signal)))
        return problem(429, 'too-many-attempts', undefined, { 'retry-after': '60' })
      const challenge = randomBytes(32).toString('base64url')
      await this.#kv.set(`auth:webauthn:login:${challenge}`, '1', WEBAUTHN_CHALLENGE_SECONDS, signal)
      // Never by username: a list for a name would tell anyone which accounts exist and have passkeys. Passkeys are
      // registered as discoverable credentials, so the authenticator finds its own.
      return json({
        challenge,
        rpId,
        timeout: WEBAUTHN_CHALLENGE_SECONDS * 1000,
        userVerification: 'required',
        allowCredentials: [],
      })
    }
    if (path === '/webauthn/login') {
      if (!this.#sameOrigin(request)) return problem(403, 'csrf', 'cross-origin login')
      const body = await readBody(request)
      const credential = credentialField(body)
      const clientData = bytesField(credential.response, 'clientDataJSON')
      const challenge = challengeOf(clientData)
      const stored = await this.#auth.directory.webauthn?.find(credential.id, signal)
      const label = stored?.principal ?? ''
      const refused = await this.#auth.throttled(ctx, label, signal, 'WEBAUTHN')
      if (refused) return statusOf(refused as AuthResult & { ok: false })
      if (!challenge || !(await this.#kv.delete(`auth:webauthn:login:${challenge}`, signal)) || !stored) {
        return statusOf(this.#auth.fail(ctx, label, 'WEBAUTHN', 'bad-credentials') as AuthResult & { ok: false })
      }
      let signCount: number
      try {
        ;({ signCount } = verifyAssertion(
          {
            clientDataJSON: clientData,
            authenticatorData: bytesField(credential.response, 'authenticatorData'),
            signature: bytesField(credential.response, 'signature'),
          },
          stored.publicKey,
          this.#expected(request, 'webauthn.get', challenge),
        ))
      } catch (err) {
        if (!(err instanceof WebAuthnError)) throw err
        return statusOf(this.#auth.fail(ctx, label, 'WEBAUTHN', 'bad-credentials') as AuthResult & { ok: false })
      }
      if (this.#auth.lockedOut(ctx, label))
        return statusOf(this.#auth.fail(ctx, label, 'WEBAUTHN', 'bad-credentials') as AuthResult & { ok: false })
      const principal = await this.#auth.directory.principal(stored.principal, signal)
      if (!principal || principal.disabled || !(await store.used(stored.id, signCount, this.#now(), signal))) {
        return statusOf(
          this.#auth.fail(
            ctx,
            label,
            'WEBAUTHN',
            principal?.disabled ? 'disabled' : 'bad-credentials',
          ) as AuthResult & { ok: false },
        )
      }
      const result = this.#auth.succeed(ctx, principal, principal.name, 'WEBAUTHN', 'certificate')
      const identity = (result as AuthResult & { ok: true }).identity
      const { token, session } = await this.#sessions.create(
        identity,
        'cookie',
        signal,
        undefined,
        undefined,
        rememberField(body),
      )
      return json(this.#describe(identity, session), 200, { 'set-cookie': this.#setCookie(token, session) })
    }
    const signed = await this.#signedIn(request, info, signal)
    if (signed instanceof Response) return signed
    const { auth } = signed
    const pendingKey = `auth:webauthn:register:${auth.principal.id}`
    if (path === '/webauthn/register/options') {
      // registering needs this challenge, so checking here covers both steps
      if (!this.recentSignIn(auth)) throw reauthRequired()
      const challenge = randomBytes(32).toString('base64url')
      await this.#kv.set(pendingKey, challenge, WEBAUTHN_CHALLENGE_SECONDS, signal)
      const existing = await store.list(auth.principal.id, signal)
      return json({
        challenge,
        rp: { id: rpId, name: this.#issuer },
        user: {
          id: Buffer.from(auth.principal.id).toString('base64url'),
          name: auth.principal.emails[0] ?? auth.principal.name,
          displayName: auth.principal.displayName ?? auth.principal.name,
        },
        pubKeyCredParams: [-7, -8, -257].map((alg) => ({ type: 'public-key', alg })),
        timeout: WEBAUTHN_CHALLENGE_SECONDS * 1000,
        attestation: 'none',
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: existing.map((c) => ({ type: 'public-key', id: c.id })),
      })
    }
    const body = await readBody(request)
    const credential = credentialField(body)
    const challenge = await this.#kv.get(pendingKey, signal)
    if (!challenge) throw new HttpError(409, 'webauthn-not-pending', 'call /auth/webauthn/register/options first')
    await this.#kv.delete(pendingKey, signal)
    let created: ReturnType<typeof verifyRegistration>
    try {
      created = verifyRegistration(
        {
          clientDataJSON: bytesField(credential.response, 'clientDataJSON'),
          attestationObject: bytesField(credential.response, 'attestationObject'),
        },
        this.#expected(request, 'webauthn.create', challenge),
      )
    } catch (err) {
      if (!(err instanceof WebAuthnError)) throw err
      throw new HttpError(400, 'webauthn-invalid', err.message)
    }
    const label = stringField(body, 'label') ?? 'passkey'
    // only a recent sign-in was given the challenge
    await this.#credentials.addPasskey(
      { ...this.actor(auth), proved: true },
      {
        id: created.id,
        principal: auth.principal.id,
        publicKey: created.publicKey,
        signCount: created.signCount,
        label,
        createdAt: this.#now(),
      },
      signal,
    )
    return json({ id: created.id, kind: 'webauthn', label, createdAt: this.#now() }, 201)
  }
}

/** JSON `true`/`false`; an HTML form sends a ticked checkbox as `on` and an unticked one not at all. */
function rememberField(body: Record<string, unknown>): boolean {
  const v = body.remember
  if (v === undefined || v === null || v === false || v === '' || v === 'false') return false
  if (v === true || v === 'true' || v === 'on') return true
  throw new HttpError(400, 'invalid-request', 'remember must be a boolean')
}

const WEBAUTHN_CHALLENGE_SECONDS = 300
/** Unauthenticated, and each one is stored for `WEBAUTHN_CHALLENGE_SECONDS`. */
const WEBAUTHN_CHALLENGES_PER_MINUTE = 30

interface CredentialBody {
  readonly id: string
  readonly response: Record<string, unknown>
}

/** `{ credential: { id, response: { …base64url fields } } }`, as `PublicKeyCredential.toJSON()` gives it. */
function credentialField(body: Record<string, unknown>): CredentialBody {
  const c = body.credential as Record<string, unknown> | undefined
  if (
    typeof c !== 'object' ||
    c === null ||
    typeof c.id !== 'string' ||
    typeof c.response !== 'object' ||
    c.response === null
  ) {
    throw new HttpError(400, 'invalid-request', 'credential { id, response } is required')
  }
  return { id: c.id, response: c.response as Record<string, unknown> }
}

function bytesField(response: Record<string, unknown>, name: string): Uint8Array {
  const v = response[name]
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]*$/.test(v))
    throw new HttpError(400, 'invalid-request', `${name} must be base64url`)
  return Buffer.from(v, 'base64url')
}

function challengeOf(clientDataJSON: Uint8Array): string | null {
  try {
    const challenge = (JSON.parse(new TextDecoder().decode(clientDataJSON)) as { challenge?: unknown }).challenge
    return typeof challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(challenge) ? challenge : null
  } catch {
    return null
  }
}
