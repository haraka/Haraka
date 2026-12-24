import { createHash, randomBytes } from 'node:crypto'
import {
  type Cancellable,
  hostTitle,
  type KeyValueStore,
  type Logger,
  type OwnHost,
  type PrincipalId,
} from 'haraka/core'
import { publicFetch } from 'haraka/core/public-net'
import { parseAddress, sourceKey } from 'haraka/ban'
import { type DisplayLocale, loadCatalogs, matchLocale, PSEUDO_LOCALE } from 'haraka/i18n'
import type { DirectoryBackend, Principal } from 'haraka/sasl'
import { type LanguageOf, languageOfRequest } from '../../i18n-server.ts'
import { safeEqual } from '../directory/sql.ts'
import { type ClientInfo, HttpError, json, noContent, readBody, stringField, withinBudget } from '../web/http.ts'
import type { WebAuth } from '../web/web-auth.ts'
import { kvLocked } from '../kv-lock.ts'
import { signInHint } from '../web/sign-in-hint.i18n.ts'
import { oauthPage } from './page.i18n.ts'
import { consentPage, errorPage, HISTORY_CHOICES, loginPage, pageHeaders } from './page.ts'

/** What a scope asks for, as the consent page shows it: one text, or a text per language. */
export type ScopeDescription = string | ((locale: DisplayLocale) => string | Promise<string>)

type Say = ReturnType<typeof oauthPage.in>

/** A protected resource (RFC 9728) that accepts this server's tokens: the MCP endpoint. */
export interface OAuthResource {
  /** Path on this server, e.g. `/mcp`; tokens are bound to `<base><path>` (RFC 8707). */
  readonly path: string
  readonly name: string
  /** Scope → description shown on the consent page. */
  readonly scopes: Readonly<Record<string, ScopeDescription>>
  /** Scopes the consent page leaves unticked (sending mail, operating the server). */
  readonly sensitive?: readonly string[]
  /** Scopes asked for when the client names none. */
  readonly defaultScopes: readonly string[]
  /** The consent page asks how much mail history the application may see; the grant records it (`historyDays`). */
  readonly history?: boolean
  /** May `principal` hold `scope` at all (e.g. `admin` only for operators)? Default: yes. */
  allowScope?(principal: Principal, scope: string): boolean
}

export interface OAuthServerOptions {
  readonly kv: KeyValueStore
  readonly webAuth: WebAuth
  readonly directory: DirectoryBackend
  readonly log: Logger
  /** Issuer identifier (RFC 8414); empty = each request's origin. */
  readonly issuer?: string
  /** The server's own host names: on one of them the sign-in and consent pages name the server after the host. */
  readonly ownHost?: OwnHost
  /** The language resolver; without it the pages follow `?lang=` and `Accept-Language`, else English. */
  readonly language?: () => LanguageOf
  readonly accessTtlSeconds: number
  readonly refreshTtlSeconds: number
  readonly dynamicRegistration: boolean
  readonly clientMetadataDocuments: boolean
  /** Fetches client ID metadata documents; default core's `publicFetch` (public addresses only), 5 s. */
  readonly fetch?: MetadataFetch
  readonly now?: () => number
}

export interface OAuthClient {
  readonly client_id: string
  readonly client_name: string
  readonly client_uri?: string
  readonly redirect_uris: readonly string[]
  /** `dcr` (RFC 7591) or `cimd` (client ID metadata document). */
  readonly kind: 'dcr' | 'cimd'
}

/** One user's authorization of one client for one resource; revoking it ends every token it issued. */
export interface OAuthGrant {
  readonly id: string
  readonly principal: PrincipalId
  readonly clientId: string
  readonly clientName: string
  readonly resource: string
  readonly scopes: readonly string[]
  readonly createdAt: number
  readonly lastUsedAt: number
  /** The principal's credential generation at consent: a credential change ends the grant (`Credentials`). */
  readonly generation?: number
  /** The application sees only the last this many days of mail; absent: all (grants made before the page asked). */
  readonly historyDays?: number
}

export interface VerifiedToken {
  readonly principal: Principal
  readonly grant: OAuthGrant
  readonly scopes: readonly string[]
}

interface Pending {
  readonly clientId: string
  readonly redirectUri: string
  readonly state: string | null
  readonly challenge: string
  readonly resource: string
  readonly scopes: readonly string[]
}

/** One code exchange's tokens, by hash: its refresh token, and its access tokens newest first. */
interface Chain {
  readonly refresh: string
  readonly access: readonly string[]
}

interface CodeRecord extends Pending {
  readonly principal: PrincipalId
  readonly historyDays?: number
}

interface PendingRecord extends Pending {
  /** The signed-in principal the consent page was shown to: only that session may answer it. */
  readonly principal: PrincipalId
}

/** GET of a client ID metadata document URL; resolves with the answer, rejects when it cannot be fetched. */
export type MetadataFetch = (url: string) => Promise<Response>

// only public hosts (SSRF, MCP authorization security considerations); a redirect is not followed
const fetchMetadata: MetadataFetch = (url) =>
  publicFetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) })

const CIMD_MAX_BYTES = 64 * 1024

/** The body as text, or null past `max` bytes: read as it arrives, so a huge answer is never held whole. */
async function cappedText(res: Response, max: number): Promise<string | null> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > max) {
      await res.body?.cancel()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const CODE_TTL = 60
/** A client ID metadata document that could not be used is not fetched again for this long. */
const CIMD_MISS_TTL = 300
const PENDING_TTL = 600
const CIMD_TTL = 3600
const CIMD_FETCHES_PER_MINUTE = 10
const DCR_TTL = 90 * 86_400
const MAX_GRANTS = 100
const KEPT = { keep: true } as const
/** Per source prefix (IPv4 /24, IPv6 /56). */
const REGISTRATIONS_PER_HOUR = 20
/** A registered client nobody connected yet; its first code exchange keeps it for `DCR_TTL`. */
const UNUSED_CLIENT_TTL = 86_400
/** Code exchanges whose tokens a grant keeps at once. */
const MAX_CHAINS = 4
/** A worker that died holding a principal's grant-index lock frees it after this long. */
const INDEX_LOCK_SECONDS = 5

const sha = (s: string) => createHash('sha256').update(s).digest('base64url')
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`

/** Lower-case scheme and host, no trailing slash: how resource identifiers compare (RFC 8707 §2, MCP canonical URI). */
export function canonicalResource(uri: string): string | null {
  try {
    const u = new URL(uri)
    if (u.hash || !/^https?:$/.test(u.protocol)) return null
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}${u.search}`
  } catch {
    return null
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** OAuth 2.1 §2.3.1 / RFC 8252: https, http on loopback, or a private-use scheme of a native app. */
export function validRedirectUri(uri: string): boolean {
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.hash || u.username || u.password) return false
  if (u.protocol === 'https:') return true
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname)
  return !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ws:', 'wss:'].includes(u.protocol)
}

/** RFC 8252 §7.3: a loopback redirect matches whatever port the native app listens on this time. */
function redirectMatches(registered: readonly string[], given: string): boolean {
  if (registered.includes(given)) return true
  let g: URL
  try {
    g = new URL(given)
  } catch {
    return false
  }
  if (g.protocol !== 'http:' || !LOOPBACK.has(g.hostname) || g.hash || g.username || g.password) return false
  return registered.some((r) => {
    const u = new URL(r)
    return u.protocol === 'http:' && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search
  })
}

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status, { 'access-control-allow-origin': '*' })

/**
 * OAuth 2.1 authorization server for Haraka's own resources (the MCP endpoint): RFC 8414 metadata, the code flow
 * with PKCE S256 only, RFC 9207 `iss`, refresh tokens with rotation, RFC 7009 revocation, RFC 7591 registration and
 * client ID metadata documents. Users sign in with the web session (`/auth/login`); tokens, codes and grants live in
 * the auth KV store as hashes.
 */
export class OAuthServer {
  readonly #o: OAuthServerOptions
  readonly #now: () => number
  readonly #resources = new Map<string, OAuthResource>()

  constructor(options: OAuthServerOptions) {
    this.#o = options
    this.#now = options.now ?? Date.now
  }

  registerResource(resource: OAuthResource): void {
    this.#resources.set(resource.path, resource)
  }

  #base(request: Request): string {
    return new URL(request.url).origin
  }

  #issuer(request: Request): string {
    return this.#o.issuer?.replace(/\/$/, '') || this.#base(request)
  }

  /** The registered resource a `resource` URI names (on this server), or the only one when none is given. */
  #resource(request: Request, uri: string | undefined): { resource: OAuthResource; uri: string } | null {
    if (uri === undefined) {
      if (this.#resources.size !== 1) return null
      const only = [...this.#resources.values()][0] as OAuthResource
      return { resource: only, uri: `${this.#base(request)}${only.path}` }
    }
    const canonical = canonicalResource(uri)
    if (canonical === null) return null
    const u = new URL(canonical)
    // RFC 8707 audience: a token for another origin's resource would be replayed here by that origin (MCP token
    // passthrough), with its own name in the Host header
    if (u.origin !== this.#base(request) && u.origin !== this.#issuerOrigin()) return null
    const resource = this.#resources.get(u.pathname || '/')
    return resource ? { resource, uri: canonical } : null
  }

  #issuerOrigin(): string | null {
    return this.#o.issuer ? new URL(this.#o.issuer).origin : null
  }

  metadata(request: Request): Response {
    const issuer = this.#issuer(request)
    const scopes = [...new Set([...this.#resources.values()].flatMap((r) => Object.keys(r.scopes)))]
    return json(
      {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        ...(this.#o.dynamicRegistration ? { registration_endpoint: `${issuer}/oauth/register` } : {}),
        scopes_supported: scopes,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: this.#o.clientMetadataDocuments,
      },
      200,
      { 'access-control-allow-origin': '*', 'cache-control': 'max-age=3600' },
    )
  }

  /** The `/oauth` mount and `/.well-known/oauth-authorization-server`. */
  async handle(request: Request, signal?: Cancellable, info?: ClientInfo): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/\/$/, '')
    try {
      if (request.method === 'OPTIONS')
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST',
            'access-control-allow-headers': 'Content-Type, Authorization',
          },
        })
      if (path.startsWith('/.well-known/oauth-authorization-server')) return this.metadata(request)
      const route = `${request.method} ${path}`
      switch (route) {
        case 'GET /oauth/authorize':
          return await this.#authorizeGet(request, signal, info)
        case 'POST /oauth/authorize':
          return await this.#authorizePost(request, signal, info)
        case 'POST /oauth/token':
          return await this.#token(request, signal, info)
        case 'POST /oauth/register':
          return await this.#register(request, signal, info)
        case 'POST /oauth/revoke':
          return await this.#revoke(request, signal)
        default:
          return json({ error: 'not_found' }, 404)
      }
    } catch (err) {
      if (err instanceof HttpError) return oauthError('invalid_request', err.message)
      if (signal?.aborted) throw err
      this.#o.log.error(`oauth ${requestLine(request)} failed`, err as Error)
      return oauthError('server_error', 'temporarily unavailable', 503)
    }
  }

  async #client(clientId: string, info: ClientInfo | undefined, signal?: Cancellable): Promise<OAuthClient | null> {
    if (clientId.startsWith('https://'))
      return this.#o.clientMetadataDocuments ? this.#cimd(clientId, info, signal) : null
    const raw = await this.#o.kv.get(`oauth:client:${clientId}`, signal)
    return raw ? (JSON.parse(raw) as OAuthClient) : null
  }

  /** draft-ietf-oauth-client-id-metadata-document: fetch, check `client_id` equals the URL, cache an hour. */
  async #cimd(url: string, info: ClientInfo | undefined, signal?: Cancellable): Promise<OAuthClient | null> {
    const key = `oauth:cimd:${sha(url)}`
    const cached = await this.#o.kv.get(key, signal)
    if (cached) return JSON.parse(cached) as OAuthClient | null
    // each URL is a new fetch and a new key: the miss cache alone does not bound them
    if (!(await withinBudget(this.#o.kv, 'oauth:cimd-budget', info, CIMD_FETCHES_PER_MINUTE, 60, signal))) return null
    const client = await this.#fetchClient(url)
    // a miss is remembered too: an unauthenticated authorize request must not make this server fetch on every hit
    await this.#o.kv.set(key, JSON.stringify(client), client ? CIMD_TTL : CIMD_MISS_TTL, signal)
    return client
  }

  async #fetchClient(url: string): Promise<OAuthClient | null> {
    const u = new URL(url)
    if (u.pathname === '/') return null
    let doc: Record<string, unknown>
    try {
      const res = await (this.#o.fetch ?? fetchMetadata)(url)
      const text = res.ok ? await cappedText(res, CIMD_MAX_BYTES) : null
      if (text === null) return null
      doc = JSON.parse(text)
    } catch {
      return null
    }
    const uris = doc?.redirect_uris
    if (
      doc.client_id !== url ||
      !Array.isArray(uris) ||
      !uris.length ||
      !uris.every((r) => typeof r === 'string' && validRedirectUri(r)) ||
      (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none')
    )
      return null
    const client: OAuthClient = {
      client_id: url,
      client_name: typeof doc.client_name === 'string' ? doc.client_name.slice(0, 200) : u.host,
      ...(typeof doc.client_uri === 'string' ? { client_uri: doc.client_uri } : {}),
      redirect_uris: uris as string[],
      kind: 'cimd',
    }
    return client
  }

  /** RFC 7591. Every client is public (`none`): MCP clients are native or browser apps without a secret. */
  async #register(request: Request, signal?: Cancellable, info?: ClientInfo): Promise<Response> {
    if (!this.#o.dynamicRegistration) return oauthError('access_denied', 'dynamic registration is off', 403)
    // Registration is unauthenticated: a client nobody connected is an evictable key (a flood of them evicts only
    // others nobody connected, which register again), and each source prefix, as auto-ban counts one, gets a budget.
    const address = parseAddress(info?.ip ?? '')
    const source = address ? sourceKey(address) : 'unknown'
    const count = await this.#o.kv.incr(`oauth:register:${source}`, 1, 3600, signal)
    if (count > REGISTRATIONS_PER_HOUR) return oauthError('too_many_requests', 'too many registrations; try later', 429)
    const body = await readBody(request)
    const uris = body.redirect_uris
    if (
      !Array.isArray(uris) ||
      !uris.length ||
      uris.length > 10 ||
      !uris.every((u) => typeof u === 'string' && u.length <= 2000)
    )
      return oauthError('invalid_redirect_uri', 'redirect_uris must be a list of URIs')
    if (!uris.every((u) => validRedirectUri(u as string)))
      return oauthError('invalid_redirect_uri', 'redirect URIs must be https, http on loopback, or an app scheme')
    const grants = body.grant_types
    if (
      grants !== undefined &&
      (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))
    )
      return oauthError('invalid_client_metadata', 'grant_types: authorization_code and refresh_token only')
    const name =
      typeof body.client_name === 'string' && body.client_name ? body.client_name.slice(0, 200) : 'MCP client'
    const client: OAuthClient = {
      client_id: `hkc_${randomBytes(16).toString('base64url')}`,
      client_name: name,
      ...(typeof body.client_uri === 'string' ? { client_uri: body.client_uri.slice(0, 500) } : {}),
      redirect_uris: uris as string[],
      kind: 'dcr',
    }
    await this.#o.kv.set(`oauth:client:${client.client_id}`, JSON.stringify(client), UNUSED_CLIENT_TTL, signal)
    this.#o.log.info(`oauth client registered ${client.client_id} name=${JSON.stringify(name)}`)
    return json(
      {
        client_id: client.client_id,
        client_id_issued_at: Math.floor(this.#now() / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        ...(typeof body.application_type === 'string' ? { application_type: body.application_type } : {}),
      },
      201,
      { 'access-control-allow-origin': '*' },
    )
  }

  /** A redirect to the client with RFC 9207 `iss`. */
  #redirect(request: Request, redirectUri: string, params: Record<string, string | null>): Response {
    const u = new URL(redirectUri)
    for (const [k, v] of Object.entries({ ...params, iss: this.#issuer(request) }))
      if (v !== null) u.searchParams.set(k, v)
    return new Response(null, { status: 303, headers: { location: u.toString(), 'cache-control': 'no-store' } })
  }

  /**
   * `?lang=` first, so a page asked for in one language stays in it after the sign-in reload; then the signed-in
   * person's own language when `principal` is known; else the request's.
   */
  async #language(request: Request, principal: PrincipalId | undefined, signal?: Cancellable): Promise<DisplayLocale> {
    const explicit = new URL(request.url).searchParams.get('lang')
    if (explicit?.toLowerCase() === PSEUDO_LOCALE.toLowerCase()) return PSEUDO_LOCALE
    const languageOf = this.#o.language?.()
    if (principal !== undefined && languageOf && matchLocale(explicit) === undefined)
      return languageOf.forPrincipal(principal, signal)
    return (languageOf?.forRequest(request) ?? languageOfRequest(request, 'en')).locale
  }

  async #page(
    request: Request,
    render: (nonce: string, locale: DisplayLocale) => string | Promise<string>,
    status = 200,
    principal?: PrincipalId,
    signal?: Cancellable,
  ): Promise<Response> {
    const locale = await this.#language(request, principal, signal)
    await loadCatalogs(locale, [oauthPage.name, signInHint.name])
    const nonce = randomBytes(16).toString('base64')
    return new Response(await render(nonce, locale), { status, headers: pageHeaders(nonce, locale) })
  }

  #refuse(
    request: Request,
    status: number,
    message: (say: Say) => string,
    principal?: PrincipalId,
    signal?: Cancellable,
  ): Promise<Response> {
    return this.#page(
      request,
      (nonce, locale) => errorPage(nonce, locale, message(oauthPage.in(locale))),
      status,
      principal,
      signal,
    )
  }

  /** The signed-in cookie session's principal, or null. */
  async #session(request: Request, info: ClientInfo | undefined, signal?: Cancellable) {
    const headers = new Headers({ cookie: request.headers.get('cookie') ?? '' })
    const verified = await this.#o.webAuth.verifyRequest(new Request(request.url, { headers }), info, signal)
    return verified.ok && verified.via === 'cookie' && verified.session
      ? { principal: verified.principal, session: verified.session }
      : null
  }

  async #authorizeGet(
    request: Request,
    signal: Cancellable | undefined,
    info: ClientInfo | undefined,
  ): Promise<Response> {
    const q = new URL(request.url).searchParams
    const clientId = q.get('client_id') ?? ''
    const redirectUri = q.get('redirect_uri') ?? ''
    const client = clientId ? await this.#client(clientId, info, signal) : null
    // OAuth 2.1 §4.1.2.1: without a known client and an exact redirect URI, never redirect
    if (!client) return this.#refuse(request, 400, (say) => say.t('error.unknownClient'), undefined, signal)
    if (!redirectMatches(client.redirect_uris, redirectUri))
      return this.#refuse(request, 400, (say) => say.t('error.redirectNotRegistered'), undefined, signal)
    const state = q.get('state')
    // RFC 9700 §4.11.2: an error before the user acted is a page, never a redirect: anyone can register a client (DCR,
    // CIMD) with any redirect URI, which would make this an open redirector
    const fail = (code: string, description: (say: Say) => string, principal?: PrincipalId) =>
      this.#refuse(
        request,
        400,
        (say) => say.t('error.withCode', { description: description(say), code }),
        principal,
        signal,
      )
    if (q.get('response_type') !== 'code')
      return fail('unsupported_response_type', (say) => say.t('error.responseType'))
    const challenge = q.get('code_challenge')
    if (!challenge || q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
      return fail('invalid_request', (say) => say.t('error.pkce'))
    const target = this.#resource(request, q.get('resource') ?? undefined)
    if (!target) return fail('invalid_target', (say) => say.t('error.unknownResource'))
    const asked = (q.get('scope') ?? '').split(' ').filter(Boolean)
    const scopes = asked.length ? asked : [...target.resource.defaultScopes]
    if (scopes.some((s) => !Object.hasOwn(target.resource.scopes, s)))
      return fail('invalid_scope', (say) =>
        say.t('error.unknownScope', { scopes: Object.keys(target.resource.scopes).join(' ') }),
      )
    const session = await this.#session(request, info, signal)
    // what the pages call the resource
    const site = (locale: DisplayLocale) =>
      hostTitle(request, this.#o.ownHost, target.resource.name, oauthPage.in(locale).t('site.mail'))
    if (!session)
      return this.#page(
        request,
        async (n, locale) => loginPage(n, locale, client.client_name, await site(locale)),
        200,
        undefined,
        signal,
      )
    const allowed = scopes.filter((s) => target.resource.allowScope?.(session.principal, s) ?? true)
    if (!allowed.length) return fail('invalid_scope', (say) => say.t('error.noScope'), session.principal.id)
    const pendingId = randomBytes(24).toString('base64url')
    const pending: PendingRecord = {
      clientId,
      redirectUri,
      state,
      challenge,
      resource: target.uri,
      scopes: allowed,
      principal: session.principal.id,
    }
    await this.#o.kv.set(`oauth:pending:${pendingId}`, JSON.stringify(pending), PENDING_TTL, signal)
    const sensitive = new Set(target.resource.sensitive ?? [])
    const describe = (scope: string, locale: DisplayLocale) => {
      const description = target.resource.scopes[scope] as ScopeDescription
      return typeof description === 'string' ? description : description(locale)
    }
    return this.#page(
      request,
      async (n, locale) =>
        consentPage(n, locale, {
          clientName: client.client_name,
          clientUri: client.kind === 'cimd' ? client.client_id : (client.client_uri ?? null),
          redirectHost: new URL(redirectUri).host || redirectUri,
          user: session.principal.name,
          resourceName: await site(locale),
          scopes: await Promise.all(
            allowed.map(async (s) => ({
              name: s,
              description: await describe(s, locale),
              sensitive: sensitive.has(s),
            })),
          ),
          dropped: scopes.filter((s) => !allowed.includes(s)),
          history: target.resource.history === true,
          pending: pendingId,
          csrf: session.session.csrf,
        }),
      200,
      session.principal.id,
      signal,
    )
  }

  async #authorizePost(
    request: Request,
    signal: Cancellable | undefined,
    info: ClientInfo | undefined,
  ): Promise<Response> {
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== new URL(request.url).origin)
      return this.#refuse(request, 403, (say) => say.t('error.crossOrigin'), undefined, signal)
    const text = await request.text()
    const form = new URLSearchParams(text)
    const session = await this.#session(request, info, signal)
    if (!session || !safeEqual(form.get('csrf') ?? '', session.session.csrf))
      return this.#refuse(request, 403, (say) => say.t('error.sessionExpired'), undefined, signal)
    const pendingId = form.get('pending') ?? ''
    const raw = await this.#o.kv.get(`oauth:pending:${pendingId}`, signal)
    if (!raw) return this.#refuse(request, 400, (say) => say.t('error.requestExpired'), session.principal.id, signal)
    await this.#o.kv.delete(`oauth:pending:${pendingId}`, signal)
    const { principal: shownTo, ...pending } = JSON.parse(raw) as PendingRecord
    if (shownTo !== session.principal.id)
      return this.#refuse(request, 403, (say) => say.t('error.otherSignIn'), session.principal.id, signal)
    if (form.get('decision') !== 'allow')
      return this.#redirect(request, pending.redirectUri, {
        error: 'access_denied',
        error_description: 'the user denied access',
        state: pending.state,
      })
    const ticked = form.getAll('scope').filter((s) => pending.scopes.includes(s))
    if (!ticked.length)
      return this.#redirect(request, pending.redirectUri, {
        error: 'access_denied',
        error_description: 'no scope was granted',
        state: pending.state,
      })
    const asksHistory = this.#resources.get(new URL(pending.resource).pathname || '/')?.history === true
    const choice = HISTORY_CHOICES.find((c) => c.value === form.get('history'))
    if (asksHistory && !choice)
      return this.#refuse(request, 400, (say) => say.t('error.chooseHistory'), session.principal.id, signal)
    const historyDays = asksHistory ? choice?.days : null
    const code = token('hkx')
    const record: CodeRecord = {
      ...pending,
      scopes: ticked,
      principal: session.principal.id,
      ...(typeof historyDays === 'number' ? { historyDays } : {}),
    }
    await this.#o.kv.set(`oauth:code:${sha(code)}`, JSON.stringify(record), CODE_TTL, signal)
    this.#o.log.info(
      `oauth consent principal=${session.principal.name} client=${pending.clientId} scopes="${ticked.join(' ')}"${typeof historyDays === 'number' ? ` history=${historyDays}d` : ''}`,
    )
    return this.#redirect(request, pending.redirectUri, { code, state: pending.state })
  }

  async #token(request: Request, signal?: Cancellable, info?: ClientInfo): Promise<Response> {
    const body = await readBody(request)
    const grantType = stringField(body, 'grant_type', true)
    const clientId = stringField(body, 'client_id', true)
    if (grantType === 'authorization_code') {
      const code = stringField(body, 'code', true)
      const key = `oauth:code:${sha(code)}`
      const raw = await this.#o.kv.get(key, signal)
      // single use: delete first, so a replayed code fails even while the first exchange runs
      if (!raw || !(await this.#o.kv.delete(key, signal))) {
        await this.#replayed(code, signal)
        return oauthError('invalid_grant', 'unknown or used code')
      }
      const c = JSON.parse(raw) as CodeRecord
      if (c.clientId !== clientId) return oauthError('invalid_grant', 'code issued to another client')
      if (stringField(body, 'redirect_uri') !== c.redirectUri)
        return oauthError('invalid_grant', 'redirect_uri does not match')
      const verifier = stringField(body, 'code_verifier', true)
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || sha(verifier) !== c.challenge)
        return oauthError('invalid_grant', 'PKCE verification failed')
      const resource = stringField(body, 'resource')
      if (resource !== undefined && canonicalResource(resource) !== c.resource)
        return oauthError('invalid_target', 'resource does not match the authorization')
      const client = await this.#client(clientId, info, signal)
      if (!client) return oauthError('invalid_client', 'unknown client', 401)
      const grant = await this.#saveGrant(c.principal, client, c.resource, c.scopes, c.historyDays, signal)
      await this.#used(code, grant.id, CODE_TTL * 10, signal)
      return this.#issue(grant, signal)
    }
    if (grantType === 'refresh_token') {
      const refresh = stringField(body, 'refresh_token', true)
      const key = `oauth:refresh:${sha(refresh)}`
      const grantId = await this.#o.kv.get(key, signal)
      if (!grantId || !(await this.#o.kv.delete(key, signal))) {
        await this.#replayed(refresh, signal)
        return oauthError('invalid_grant', 'unknown refresh token')
      }
      await this.#used(refresh, grantId, this.#o.refreshTtlSeconds, signal)
      const grant = await this.#grant(grantId, signal)
      if (!grant || grant.clientId !== clientId) return oauthError('invalid_grant', 'grant revoked')
      const principal = await this.#o.directory.principal(grant.principal, signal)
      if (!principal || principal.disabled) return oauthError('invalid_grant', 'account disabled')
      const resource = stringField(body, 'resource')
      if (resource !== undefined && canonicalResource(resource) !== grant.resource)
        return oauthError('invalid_target', 'resource does not match the grant')
      const narrowed = stringField(body, 'scope')?.split(' ').filter(Boolean)
      if (narrowed?.some((s) => !grant.scopes.includes(s))) return oauthError('invalid_scope', 'scope beyond the grant')
      return this.#issue(grant, signal, narrowed, sha(refresh))
    }
    return oauthError('unsupported_grant_type', 'authorization_code or refresh_token')
  }

  /** Remembers a spent code or refresh token, so a second use is recognised as a replay. */
  async #used(value: string, grantId: string, ttl: number, signal?: Cancellable): Promise<void> {
    await this.#o.kv.set(`oauth:used:${sha(value)}`, grantId, ttl, signal)
  }

  /**
   * OAuth 2.1 §4.1.3 and RFC 9700 §4.14.2: a spent code or refresh token presented again means one copy was stolen.
   * Which one is unknown, so the grant ends: both the thief's and the client's tokens stop.
   */
  async #replayed(value: string, signal?: Cancellable): Promise<void> {
    const grantId = await this.#o.kv.get(`oauth:used:${sha(value)}`, signal)
    const grant = grantId ? await this.#grant(grantId, signal) : null
    if (!grant) return
    await this.revokeGrant(grant.principal, grant.id, signal)
    this.#o.log.notice(`oauth replayed token: grant ended principal=${grant.principal} client=${grant.clientId}`)
  }

  /**
   * New tokens for a grant, kept (a flood of counters must not disconnect an app) and so bounded per grant: one chain
   * per code exchange, at most `MAX_CHAINS`, the oldest ended past it. A chain holds its refresh token, its access
   * token and the one before (a request sent just before a refresh still works). `from`: the refresh token's hash
   * this refresh rotates.
   */
  async #issue(grant: OAuthGrant, signal?: Cancellable, scopes = grant.scopes, from?: string): Promise<Response> {
    const access = token('hka')
    const refresh = token('hkr')
    const ttl = this.#o.accessTtlSeconds
    await this.#locked(
      grant.principal,
      async () => {
        const chains = await this.#chains(grant.id, signal)
        const chain = chains.find((c) => c.refresh === from)
        const next: Chain = { refresh: sha(refresh), access: [sha(access), ...(chain?.access.slice(0, 1) ?? [])] }
        for (const old of chain?.access.slice(1) ?? []) await this.#o.kv.delete(`oauth:access:${old}`, signal)
        if (chain) chains.splice(chains.indexOf(chain), 1, next)
        else chains.push(next)
        for (const dropped of chains.splice(0, Math.max(0, chains.length - MAX_CHAINS)))
          await this.#dropChain(dropped, signal)
        const record = JSON.stringify({ grant: grant.id, scopes })
        await this.#o.kv.set(`oauth:access:${sha(access)}`, record, { ttl, keep: true }, signal)
        await this.#o.kv.set(`oauth:refresh:${sha(refresh)}`, grant.id, this.#keptGrant, signal)
        await this.#o.kv.set(`oauth:chains:${grant.id}`, JSON.stringify(chains), this.#keptGrant, signal)
      },
      signal,
    )
    return json(
      { access_token: access, token_type: 'Bearer', expires_in: ttl, refresh_token: refresh, scope: scopes.join(' ') },
      200,
      { 'access-control-allow-origin': '*', pragma: 'no-cache' },
    )
  }

  async #chains(grantId: string, signal?: Cancellable): Promise<Chain[]> {
    return JSON.parse((await this.#o.kv.get(`oauth:chains:${grantId}`, signal)) ?? '[]') as Chain[]
  }

  async #dropChain(chain: Chain, signal?: Cancellable): Promise<void> {
    await this.#o.kv.delete(`oauth:refresh:${chain.refresh}`, signal)
    for (const access of chain.access) await this.#o.kv.delete(`oauth:access:${access}`, signal)
  }

  /** Deletes a grant with every token it issued. */
  async #dropGrant(id: string, signal?: Cancellable): Promise<void> {
    await this.#o.kv.delete(`oauth:grant:${id}`, signal)
    for (const chain of await this.#chains(id, signal)) await this.#dropChain(chain, signal)
    await this.#o.kv.delete(`oauth:chains:${id}`, signal)
  }

  /** A live grant: every use (token, refresh, list, revoke) reads it here, so a credential change ends it everywhere. */
  async #grant(id: string, signal?: Cancellable): Promise<OAuthGrant | null> {
    const raw = await this.#o.kv.get(`oauth:grant:${id}`, signal)
    if (!raw) return null
    const grant = JSON.parse(raw) as OAuthGrant
    if ((grant.generation ?? 0) >= (await this.#o.webAuth.sessions.generation(grant.principal, signal))) return grant
    await this.#dropGrant(id, signal)
    return null
  }

  /**
   * Grants and each principal's grant index are kept: an evicted index entry hides a live grant from the connected
   * applications its owner revokes it in. Both are bounded by `MAX_GRANTS` per principal.
   */
  get #keptGrant() {
    return { ttl: this.#o.refreshTtlSeconds, keep: true }
  }

  async #index(principal: PrincipalId, signal?: Cancellable): Promise<string[]> {
    return JSON.parse((await this.#o.kv.get(`oauth:grants:${principal}`, signal)) ?? '[]') as string[]
  }

  /** One grant per principal, client and resource: a new consent widens it (MCP step-up keeps earlier scopes). */
  async #saveGrant(
    principal: PrincipalId,
    client: OAuthClient,
    resource: string,
    scopes: readonly string[],
    historyDays: number | undefined,
    signal?: Cancellable,
  ): Promise<OAuthGrant> {
    return this.#locked(
      principal,
      () => this.#upsertGrant(principal, client, resource, scopes, historyDays, signal),
      signal,
    )
  }

  async #upsertGrant(
    principal: PrincipalId,
    client: OAuthClient,
    resource: string,
    scopes: readonly string[],
    historyDays: number | undefined,
    signal?: Cancellable,
  ): Promise<OAuthGrant> {
    const index = await this.#index(principal, signal)
    let existing: OAuthGrant | null = null
    const live: string[] = []
    for (const id of index) {
      const g = await this.#grant(id, signal)
      if (!g) continue
      live.push(id)
      if (g.clientId === client.client_id && g.resource === resource) existing = g
    }
    const now = this.#now()
    const generation = await this.#o.webAuth.sessions.generation(principal, signal)
    // scopes only widen; the history window is the one this consent chose
    const { historyDays: _replaced, ...kept } = existing ?? {}
    const limit = historyDays === undefined ? {} : { historyDays }
    const grant: OAuthGrant = existing
      ? {
          ...(kept as OAuthGrant),
          scopes: [...new Set([...existing.scopes, ...scopes])],
          lastUsedAt: now,
          generation,
          ...limit,
        }
      : {
          ...limit,
          generation,
          id: randomBytes(16).toString('base64url'),
          principal,
          clientId: client.client_id,
          clientName: client.client_name,
          resource,
          scopes,
          createdAt: now,
          lastUsedAt: now,
        }
    if (!existing && live.length >= MAX_GRANTS)
      throw new HttpError(400, 'too-many-grants', 'disconnect an application first')
    await this.#o.kv.set(`oauth:grant:${grant.id}`, JSON.stringify(grant), this.#keptGrant, signal)
    if (!existing) live.push(grant.id)
    await this.#o.kv.set(`oauth:grants:${principal}`, JSON.stringify(live), KEPT, signal)
    // a client someone connected stays as long as a client is kept; one nobody used goes after UNUSED_CLIENT_TTL
    if (client.kind === 'dcr')
      await this.#o.kv.set(
        `oauth:client:${client.client_id}`,
        JSON.stringify(client),
        { ttl: DCR_TTL, keep: true },
        signal,
      )
    return grant
  }

  /**
   * Runs `fn` holding the principal's grant lock: its grant index and token chains are read, changed and written back,
   * and two workers doing that at once would lose one's change (a live grant missing from connected applications, a
   * token its chain no longer bounds).
   */
  #locked<T>(principal: PrincipalId, fn: () => Promise<T>, signal?: Cancellable): Promise<T> {
    return kvLocked(this.#o.kv, `oauth:grants-lock:${principal}`, INDEX_LOCK_SECONDS, fn, signal)
  }

  /** RFC 7009: a refresh token ends its grant; an access token ends itself. Always 200. */
  async #revoke(request: Request, signal?: Cancellable): Promise<Response> {
    const body = await readBody(request)
    const value = stringField(body, 'token', true)
    const grantId = await this.#o.kv.get(`oauth:refresh:${sha(value)}`, signal)
    if (grantId) {
      const grant = await this.#grant(grantId, signal)
      if (grant) await this.revokeGrant(grant.principal, grant.id, signal)
      await this.#o.kv.delete(`oauth:refresh:${sha(value)}`, signal)
    } else await this.#o.kv.delete(`oauth:access:${sha(value)}`, signal)
    return json({}, 200, { 'access-control-allow-origin': '*' })
  }

  /**
   * An access token for `resource` (RFC 8707 audience): its live grant, the principal (not disabled) and the scopes.
   * Null for anything else.
   */
  async verifyAccessToken(accessToken: string, resource: string, signal?: Cancellable): Promise<VerifiedToken | null> {
    if (!/^hka_[A-Za-z0-9_-]{43}$/.test(accessToken)) return null
    const raw = await this.#o.kv.get(`oauth:access:${sha(accessToken)}`, signal)
    if (!raw) return null
    const { grant: grantId, scopes } = JSON.parse(raw) as { grant: string; scopes: string[] }
    const grant = await this.#grant(grantId, signal)
    if (!grant || grant.resource !== canonicalResource(resource)) return null
    const principal = await this.#o.directory.principal(grant.principal, signal)
    if (!principal || principal.disabled) return null
    const resourceDef = this.#resources.get(new URL(grant.resource).pathname || '/')
    const live = scopes.filter((s) => grant.scopes.includes(s) && (resourceDef?.allowScope?.(principal, s) ?? true))
    if (this.#now() - grant.lastUsedAt > 3_600_000) {
      const touched = { ...grant, lastUsedAt: this.#now() }
      await this.#o.kv.set(`oauth:grant:${grant.id}`, JSON.stringify(touched), this.#keptGrant, signal)
    }
    return { principal, grant, scopes: live }
  }

  /** Connected applications of a principal, newest first. */
  async listGrants(principal: PrincipalId, signal?: Cancellable): Promise<OAuthGrant[]> {
    const out: OAuthGrant[] = []
    for (const id of await this.#index(principal, signal)) {
      const g = await this.#grant(id, signal)
      if (g) out.push(g)
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Ends the grant: its access and refresh tokens stop working at once. False when it is not the principal's. */
  async revokeGrant(principal: PrincipalId, grantId: string, signal?: Cancellable): Promise<boolean> {
    const grant = await this.#grant(grantId, signal)
    if (!grant || grant.principal !== principal) return false
    await this.#dropGrant(grantId, signal)
    await this.#locked(
      principal,
      async () => {
        const index = (await this.#index(principal, signal)).filter((id) => id !== grantId)
        await this.#o.kv.set(`oauth:grants:${principal}`, JSON.stringify(index), KEPT, signal)
      },
      signal,
    )
    this.#o.log.info(`oauth grant revoked principal=${principal} client=${grant.clientId}`)
    return true
  }

  /**
   * `/api/v1/me/oauth/grants` (the signed-in user's) and `/api/v1/oauth/grants?principal=` (operators):
   * GET lists, DELETE `/<id>` revokes.
   */
  async handleGrants(request: Request, signal?: Cancellable, info?: ClientInfo): Promise<Response> {
    const auth = await this.#o.webAuth.verifyRequest(request, info, signal)
    if (!auth.ok) return auth.response
    const url = new URL(request.url)
    const operatorApi = url.pathname.startsWith('/api/v1/oauth')
    if (operatorApi && !auth.principal.roles?.includes('operator')) return json({ error: 'forbidden' }, 403)
    const principal = operatorApi ? ((url.searchParams.get('principal') ?? '') as PrincipalId) : auth.principal.id
    const m = /\/oauth\/grants(?:\/([^/]+))?\/?$/.exec(url.pathname)
    if (!m) return json({ error: 'not found' }, 404)
    const id = m[1]
    if (request.method === 'GET' && !id) {
      const grants = await this.listGrants(principal, signal)
      return json({
        grants: grants.map((g) => ({
          id: g.id,
          client: g.clientName,
          clientId: g.clientId,
          resource: g.resource,
          scopes: g.scopes,
          ...(g.historyDays === undefined ? {} : { historyDays: g.historyDays }),
          createdAt: new Date(g.createdAt).toISOString(),
          lastUsedAt: new Date(g.lastUsedAt).toISOString(),
        })),
      })
    }
    if (request.method === 'DELETE' && id) {
      let decoded: string
      try {
        decoded = decodeURIComponent(id)
      } catch {
        return json({ error: 'not found' }, 404)
      }
      return (await this.revokeGrant(principal, decoded, signal)) ? noContent() : json({ error: 'not found' }, 404)
    }
    return json({ error: 'not found' }, 404)
  }
}

const requestLine = (request: Request) => `${request.method} ${new URL(request.url).pathname}`
