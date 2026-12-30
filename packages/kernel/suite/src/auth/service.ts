import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  type Cancellable,
  clockServiceRef,
  type DomainName,
  importOptional,
  type KeyValueStore,
  kvServiceRef,
  type Logger,
  type OwnHost,
  type ServiceRef,
  type Services,
  type TenantId,
  createServiceRef,
} from 'haraka/core'
import { type ConfigLoader, ConfigError, schema } from '@haraka/config/schema'
import {
  banConfigSchema,
  banServiceRef,
  createBanService,
  createMemoryKv,
  createRedisKv,
  type BanService,
} from 'haraka/ban'
import { type AuthConfig, authConfigSchema } from './config.ts'
import { credentialEventsRef, Credentials } from './credentials.ts'
import type { DirectoryBackend, PrincipalRole, TokenVerifier } from 'haraka/sasl'
import { domainLanguage } from './directory/domain-language.ts'
import { DirectoryError } from './directory/errors.ts'
import { addRoleAliases } from './roles.ts'
import { createLdapDirectory, type LdapDirectoryOptions } from './directory/ldap.ts'
import { routedDirectory } from './directory/routed.ts'
import { sealKey } from './directory/sealed.ts'
import type { SqlDb } from './directory/sql-db.ts'
import { SqlKeyValueStore } from './directory/sql-kv.ts'
import { migrate, SqlDirectory } from './directory/sql.ts'
import { passwordNotifier } from './notice.ts'
import { createDmarcService, dmarcServiceRef } from '../dmarc/service.ts'
import { reportIntakeRef } from '../deliver/index.ts'
import { openSqliteDb } from './directory/sqlite.ts'
import { type MetadataFetch, OAuthServer } from './oauth/server.ts'
import { createOidcVerifier } from './oidc.ts'
import { Authenticator } from 'haraka/sasl'
import {
  cramMd5Mechanism,
  externalMechanism,
  loginMechanism,
  oauthBearerMechanism,
  plainMechanism,
  scramMechanism,
  xoauth2Mechanism,
} from 'haraka/sasl'
import { createSaslService, type SaslServiceImpl } from 'haraka/sasl'
import type { SaslMechanism } from 'haraka/sasl'
import { authFailureSinkRef, directoryServiceRef, saslServiceRef } from 'haraka/sasl'
import { accountLanguagesRef, createLanguageOf, i18nConfigShape, languageOfRef } from '../i18n-server.ts'
import { AdminApi } from './web/admin.ts'
import { sharingServiceRef, storeServiceRef } from '#store'
import { operatorAuthRef } from 'haraka'
import { type ClientInfo, MAX_BODY } from './web/http.ts'
import { SessionStore } from './web/sessions.ts'
import { WebAuth } from './web/web-auth.ts'

/** JMAP, the webmail and other HTTP services verify requests with this (`verifyRequest`). */
export const webAuthServiceRef = createServiceRef<WebAuth>('auth.web')

/** The OAuth 2.1 authorization server: resources register with it and verify its access tokens. */
export const oauthServiceRef = createServiceRef<OAuthServer>('auth.oauth')

/** The part of haraka's `ServiceContext` this service reads. */
export interface AuthServiceContext {
  /** The install root: relative paths in auth.ini resolve against it (library mode: the working directory). */
  readonly root?: string | null
  readonly config: ConfigLoader
  readonly log: Logger
  readonly services: Services
  readonly signal?: Cancellable
  /** The server's own host names (`ServiceContext.ownHost`): the OAuth pages name the server after the request's. */
  readonly ownHost?: OwnHost
  /** The server's name (`ServiceContext.me`); without it a changed password is not mailed to its account. */
  readonly me?: string
}

export interface AuthHttpMount {
  readonly prefix: string
  /** `none`: every route checks its own credentials through `WebAuth.verifyRequest`. */
  readonly auth: 'none'
  /** The listener refuses larger bodies (haraka `HttpMount.maxBodyBytes`); every auth route reads small JSON or forms. */
  readonly maxBodyBytes: number
  handle(request: Request, signal: Cancellable, info?: ClientInfo): Promise<Response>
}

/** Shaped as haraka's `HarakaService`. */
export interface AuthService {
  readonly name: 'auth'
  readonly http: readonly AuthHttpMount[]
  readonly provides: readonly { readonly ref: ServiceRef<unknown>; readonly impl: unknown }[]
  readonly sasl: SaslServiceImpl
  readonly directory: DirectoryBackend
  readonly webAuth: WebAuth
  /** Null when auth.ini `[oauth] enabled = false`. */
  readonly oauth: OAuthServer | null
  readonly ban: BanService | null
  start(): Promise<void>
  drain(deadlineMs: number): Promise<void>
  health(): readonly { readonly name: string; readonly ok: boolean; readonly detail?: string }[]
  close(): Promise<void>
}

export interface AuthServiceSeams {
  /** Resolves relative paths in auth.ini. Default `ctx.root`, else `process.cwd()`. */
  readonly cwd?: string
  readonly now?: () => number
  /** A directory backend for `backend = ldap` (or any other), built from auth.ini. */
  readonly directory?: (config: AuthConfig, log: Logger) => Promise<DirectoryBackend & { close?(): Promise<void> }>
  /** Fetches OAuth client ID metadata documents. */
  readonly fetch?: MetadataFetch
}

const HEALTH_INTERVAL_MS = 30_000

/** auth.ini `[ldap]` → `createLdapDirectory` options. */
export async function ldapOptions(cfg: AuthConfig, cwd: string): Promise<LdapDirectoryOptions> {
  const l = cfg.ldap
  if (!l.url || !l.bind_dn || !l.bind_password || !l.base_dn || l.domains.length === 0) {
    throw new ConfigError(
      'CONFIG_INVALID',
      'auth.ini [ldap] needs url, bind_dn, bind_password, base_dn and domains',
      [],
    )
  }
  const domains = l.domains.map((d) => {
    const [name, catchAll] = d.split(':') as [string, string | undefined]
    return catchAll ? { name, catchAll } : name
  })
  return {
    url: l.url,
    startTls: l.start_tls,
    ...(l.ca ? { tlsOptions: { ca: [await fs.readFile(path.resolve(cwd, l.ca), 'utf8')] } } : {}),
    bindDn: l.bind_dn,
    bindPassword: l.bind_password,
    baseDn: l.base_dn,
    domains,
    separators: cfg.main.separators,
    timeoutMs: l.timeout,
    cacheTtlMs: l.cache_ttl,
    cacheSize: l.cache_size,
    ...(l.user_filter ? { userFilter: l.user_filter } : {}),
    ...(l.address_filter ? { addressFilter: l.address_filter } : {}),
    ...(l.group_filter ? { groupFilter: l.group_filter } : {}),
    ...(l.principal_filter ? { principalFilter: l.principal_filter } : {}),
    ...(l.disabled_filter ? { disabledFilter: l.disabled_filter === 'none' ? null : l.disabled_filter } : {}),
    ...(l.email_attributes.length ? { attributes: { emails: l.email_attributes } } : {}),
  }
}

async function openInternal(
  cfg: AuthConfig,
  cwd: string,
  log: Logger,
  seams: AuthServiceSeams,
): Promise<{ directory: DirectoryBackend; db: SqlDb | null; close(): Promise<void> }> {
  const sql = async (db: SqlDb) => {
    await migrate(db)
    const directory = new SqlDirectory({
      db,
      separators: cfg.main.separators,
      scrypt: { ln: cfg.main.scrypt_cost, r: 8, p: 1 },
      scramIterations: cfg.main.scram_iterations,
      cramMd5: cfg.main.cram_md5,
      ...(cfg.main.secret_key ? { secretKey: sealKey(cfg.main.secret_key) } : {}),
      ...(seams.now ? { now: seams.now } : {}),
    })
    return { directory, db, close: () => db.close() }
  }
  if (seams.directory) {
    const directory = await seams.directory(cfg, log)
    return { directory, db: null, close: async () => directory.close?.() }
  }
  if (cfg.directory.backend === 'postgres') {
    if (!cfg.directory.url)
      throw new ConfigError('CONFIG_INVALID', 'auth.ini [directory] url is required for postgres', [])
    const { openPostgresDb } = await importOptional(
      import('@haraka/postgres/directory'),
      '@haraka/postgres',
      'auth.ini [directory] backend = postgres',
    )
    return sql(await openPostgresDb({ connectionString: cfg.directory.url, schema: cfg.directory.schema }))
  }
  const file = path.resolve(cwd, cfg.directory.path)
  await fs.mkdir(path.dirname(file), { recursive: true })
  return sql(openSqliteDb(file))
}

/**
 * The directory auth.ini names. `backend = ldap` is LDAP only; an `[ldap] url` next to an internal backend routes the
 * `[ldap] domains` to LDAP and everything else to the internal directory.
 */
export async function openDirectory(
  cfg: AuthConfig,
  cwd: string,
  log: Logger,
  seams: AuthServiceSeams,
): Promise<{ directory: DirectoryBackend; db: SqlDb | null; close(): Promise<void> }> {
  if (cfg.directory.backend === 'ldap' && !seams.directory) {
    const directory = createLdapDirectory(await ldapOptions(cfg, cwd))
    return { directory, db: null, close: () => directory.close() }
  }
  const internal = await openInternal(cfg, cwd, log, seams)
  if (!cfg.ldap.url || seams.directory) return internal
  const ldap = createLdapDirectory(await ldapOptions(cfg, cwd))
  const domains = cfg.ldap.domains.map((d) => d.split(':')[0] as string)
  return {
    directory: routedDirectory([{ backend: ldap, domains }], internal.directory),
    db: internal.db,
    close: async () => {
      await ldap.close()
      await internal.close()
    },
  }
}

/**
 * auth.ini `[kv]`: Redis, the shared KV service, the SQL directory's table, or memory (one process only). `persistent`:
 * Redis or SQL, which the suite's other services may share (`kvServiceRef`).
 */
export function openKv(
  cfg: AuthConfig,
  services: Services,
  db: SqlDb | null,
  log: Logger,
  now: (() => number) | undefined,
): { kv: KeyValueStore; persistent: boolean; volatile?: true; close(): Promise<void> } {
  const none = async () => {}
  const backend = cfg.kv.backend
  if (backend === 'redis') {
    if (!cfg.kv.redis_url) throw new ConfigError('CONFIG_INVALID', 'auth.ini [kv] redis_url is required for redis', [])
    const kv = createRedisKv({ url: cfg.kv.redis_url, log: log.child({ origin: 'kv' }) })
    return { kv, persistent: true, close: () => kv.close() }
  }
  const shared = backend === 'auto' ? services.find(kvServiceRef) : undefined
  if (shared) return { kv: shared, persistent: false, close: none }
  if (backend !== 'memory' && db) return { kv: new SqlKeyValueStore(db, now), persistent: true, close: none }
  if (backend === 'sql')
    throw new ConfigError('CONFIG_INVALID', 'auth.ini [kv] backend = sql needs a SQL directory', [])
  const kv = createMemoryKv()
  return { kv, persistent: false, volatile: true, close: async () => kv.close() }
}

/** How long a worker's claim to write the first server secret holds; a worker that died meanwhile frees it so. */
const SECRET_CLAIM_SECONDS = 5

/**
 * The SCRAM decoy secret. Workers starting together on a new KV store must agree on it, or unknown users get a
 * different salt on each worker while real ones keep theirs: the first to claim the key writes it, the others wait.
 */
async function serverSecret(cfg: AuthConfig, kv: KeyValueStore): Promise<Buffer> {
  if (cfg.main.server_secret) return Buffer.from(cfg.main.server_secret)
  for (;;) {
    const stored = await kv.get('auth:server-secret')
    if (stored) return Buffer.from(stored, 'base64')
    if ((await kv.incr('auth:server-secret:claim', 1, SECRET_CLAIM_SECONDS)) === 1) {
      const fresh = randomBytes(32)
      // kept: a new secret would give unknown users new decoy salts while real ones keep theirs
      await kv.set('auth:server-secret', fresh.toString('base64'), { keep: true })
      return fresh
    }
    await sleep(50)
  }
}

/**
 * Token mechanisms are offered only with an external token source (OIDC, the backend's own): web session tokens alone
 * do not justify advertising OAuth to mail clients.
 */
function mechanisms(
  cfg: AuthConfig,
  auth: Authenticator,
  secret: Buffer,
  log: Logger,
  oidcConfig: string | undefined,
  externalTokens: boolean,
): SaslMechanism[] {
  const oauth = {
    ...(oidcConfig ? { openidConfiguration: oidcConfig } : {}),
    ...(cfg.oidc.required_scope ? { scope: cfg.oidc.required_scope } : {}),
  }
  const scram = { serverSecret: secret, iterations: cfg.main.scram_iterations }
  const factories: Record<string, () => SaslMechanism> = {
    PLAIN: () => plainMechanism(auth),
    LOGIN: () => loginMechanism(auth),
    'SCRAM-SHA-256': () => scramMechanism(auth, scram),
    'SCRAM-SHA-256-PLUS': () => scramMechanism(auth, scram, true),
    OAUTHBEARER: () => oauthBearerMechanism(auth, oauth),
    XOAUTH2: () => xoauth2Mechanism(auth, oauth),
    'CRAM-MD5': () => cramMd5Mechanism(auth),
    EXTERNAL: () => externalMechanism(auth),
  }
  const out: SaslMechanism[] = []
  for (const name of cfg.main.mechanisms) {
    const upper = name.toUpperCase()
    const make = factories[upper]
    if (make && (externalTokens || (upper !== 'OAUTHBEARER' && upper !== 'XOAUTH2'))) out.push(make())
    else if (make) log.debug(`auth.ini: ${name} needs [oidc] issuer or a token-capable directory; not offered`)
    else log.warn(`auth.ini: mechanism ${name} is not available; skipped`)
  }
  return out
}

interface SeedFile {
  readonly domains?: readonly string[]
  readonly accounts?: readonly {
    readonly login: string
    readonly password: string
    readonly aliases?: readonly string[]
    readonly roles?: readonly PrincipalRole[]
  }[]
}

const SEED_WAIT_MS = 60_000

/**
 * First start with an empty directory: creates `[bootstrap] operator` and imports `[bootstrap] accounts` (domains,
 * then accounts with their aliases as extra addresses). A login with an `@` is also the primary address. Each domain
 * it creates then gets its role addresses, pointing at the operator.
 */
async function bootstrap(cfg: AuthConfig, directory: DirectoryBackend, root: string, log: Logger): Promise<void> {
  const admin = directory.admin
  const { operator, password, accounts } = cfg.bootstrap
  if (!admin || (!accounts && !(operator && password))) return
  if ((await admin.listPrincipals({ limit: 1 })).items.length > 0) return
  const seed: SeedFile = accounts ? JSON.parse(await fs.readFile(path.resolve(root, accounts), 'utf8')) : {}
  const users = [
    ...(operator && password ? [{ login: operator, password, roles: ['operator'] as PrincipalRole[] }] : []),
    ...(seed.accounts ?? []),
  ]
  const domains = new Set(seed.domains?.map((d) => d.toLowerCase()))
  for (const u of users)
    for (const a of [u.login, ...(u.aliases ?? [])])
      if (a.includes('@')) domains.add(a.slice(a.lastIndexOf('@') + 1).toLowerCase())
  const newDomains: DomainName[] = []
  try {
    for (const name of domains) {
      if (!(await directory.domain(name))) {
        await admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local' })
        newDomains.push(name as DomainName)
      }
    }
    for (const u of users) {
      const p = await admin.upsertPrincipal({
        kind: 'individual',
        name: u.login,
        tenant: null as TenantId | null,
        account: null,
        emails: [...(u.login.includes('@') ? [u.login] : []), ...(u.aliases ?? [])],
        disabled: false,
        roles: u.roles ?? [],
      })
      await admin.setPassword(p.id, u.password)
    }
    // once the accounts exist: each new domain's role addresses point at the operator
    const role: string[] = []
    const target = operator && password ? operator : undefined
    for (const name of newDomains) {
      const { created } = await addRoleAliases(directory, { name, tenant: null, kind: 'local' }, { target })
      for (const a of created) role.push(`${a.address} -> ${a.targets.join(', ')}`)
    }
    if (role.length) log.info(`bootstrap: role addresses of the new domains: ${role.join(', ')}`)
  } catch (err) {
    // workers (smtp.ini nodes > 0) and cluster nodes start together: the first to create a principal seeds it all,
    // and the others wait for its last principal, so none answers "no such user" for an account still being seeded
    if (!(err instanceof DirectoryError && err.code === 'DIRECTORY_CONFLICT')) throw err
    log.info('bootstrap: another process is seeding the directory')
    const last = (users.at(-1) as (typeof users)[number]).login
    for (const end = Date.now() + SEED_WAIT_MS; !(await directory.lookup(last)); await sleep(50)) {
      if (Date.now() > end) throw new DirectoryError('DIRECTORY_UNAVAILABLE', `bootstrap: ${last} not seeded in time`)
    }
    return
  }
  log.notice(`bootstrap: created ${users.length} principals in an empty directory`)
}

/**
 * The auth service (s-auth): the directory, the shared SASL service, web sessions (`/auth`),
 * the directory admin API (`/api/v1/directory`, `/api/v1/me`, `/api/v1/bans`, `/api/v1/accounts` shares) and auto-ban. Provides
 * `saslServiceRef`, `directoryServiceRef`, `authFailureSinkRef`, `banServiceRef`, `webAuthServiceRef` and haraka's
 * `operatorAuthRef` (the admin API's web sign-in).
 */
export async function createAuthService(ctx: AuthServiceContext, given: AuthServiceSeams = {}): Promise<AuthService> {
  const clock = ctx.services.find(clockServiceRef)
  // one injected clock drives TOTP, sessions, OAuth tokens and bans
  const seams: AuthServiceSeams = given.now || !clock ? given : { ...given, now: () => clock.now() }
  const log = ctx.log.child({ origin: 'auth' })
  const cfg = (await ctx.config.load('auth.ini', authConfigSchema)).current().value as AuthConfig
  const banCfg = (await ctx.config.load('ban.ini', banConfigSchema)).current().value
  const root = seams.cwd ?? ctx.root ?? process.cwd()
  const opened = await openDirectory(cfg, root, log, seams)
  // the reports live in the directory's SQL database: LDAP alone keeps none
  const dmarc = opened.db ? await createDmarcService(ctx, opened.db, opened.directory, seams.now) : null
  const store = openKv(cfg, ctx.services, opened.db, log, seams.now)
  const kv = store.kv
  if (store.volatile) log.warn('auth.ini [kv]: web sessions are kept in memory and end when the server restarts')
  const ban = banCfg.main.enabled
    ? createBanService({
        kv,
        log: log.child({ origin: 'ban' }),
        config: banCfg,
        accountExists: async (username) => (await opened.directory.lookup(username))?.kind === 'individual',
        ...(given.now ? { clock: { now: given.now, monotonic: given.now } } : clock ? { clock } : {}),
      })
    : null
  const sessions = new SessionStore({
    kv,
    idleMs: cfg.web.idle,
    absoluteMs: cfg.web.absolute,
    rememberIdleMs: cfg.web.remember_idle,
    rememberAbsoluteMs: cfg.web.remember_absolute,
    ...(seams.now ? { now: seams.now } : {}),
  })
  const tokens: TokenVerifier[] = [sessions.verifier()]
  const issuer = cfg.oidc.issuer?.replace(/\/$/, '')
  if (issuer) {
    if (!cfg.oidc.audience.length)
      throw new ConfigError('CONFIG_INVALID', 'auth.ini [oidc] audience is required with an issuer', [])
    tokens.push(
      createOidcVerifier({
        issuer,
        audience: cfg.oidc.audience,
        ...(cfg.oidc.jwks_uri ? { jwksUri: cfg.oidc.jwks_uri } : {}),
        usernameClaim: cfg.oidc.username_claim,
        ...(cfg.oidc.required_scope ? { requiredScope: cfg.oidc.required_scope } : {}),
      }),
    )
  }
  const directory = opened.directory
  const verifyToken = directory.verifyToken?.bind(directory)
  if (verifyToken) {
    tokens.push({
      name: directory.name,
      verify: async (token, signal) => {
        const principal = await verifyToken(token, 'oauthbearer', signal)
        return principal ? { principal } : null
      },
    })
  }
  const authenticator = new Authenticator({
    directory,
    log,
    ...(ban ? { throttle: ban } : {}),
    tokens,
    policy: {
      plaintextWithoutTls: cfg.main.plaintext_without_tls,
      totpBlocksPasswords: cfg.main.totp_blocks_passwords,
      impersonation: cfg.main.impersonation,
    },
    generation: (principal, signal) => sessions.generation(principal, signal),
    ...(seams.now ? { now: seams.now } : {}),
  })
  const credentials = new Credentials({
    sessions,
    directory,
    log,
    ...(ctx.me && {
      notifyPassword: passwordNotifier({
        me: ctx.me,
        services: ctx.services,
        directory,
        log,
        now: seams.now ?? Date.now,
      }),
    }),
  })
  const secret = await serverSecret(cfg, kv)
  const sasl = createSaslService({
    authenticator,
    mechanisms: mechanisms(
      cfg,
      authenticator,
      secret,
      log,
      issuer ? `${issuer}/.well-known/openid-configuration` : undefined,
      tokens.length > 1,
    ),
  })
  const webAuth = new WebAuth({
    authenticator,
    sessions,
    credentials,
    kv,
    cookieName: cfg.web.cookie_name,
    allowBasic: cfg.web.allow_basic,
    origins: cfg.web.origins,
    issuer: cfg.web.issuer,
    minPasswordLength: cfg.web.min_password_length,
    ...(cfg.web.rp_id ? { rpId: cfg.web.rp_id } : {}),
    ...(seams.now ? { now: seams.now } : {}),
  })
  const i18n = await ctx.config.load('i18n.ini', schema(i18nConfigShape))
  const languageOf = createLanguageOf({
    serverDefault: () => i18n.current().value.main.language,
    principal: (id, signal) => directory.principal(id, signal),
    principalOfAccount: async (account, signal) => (await directory.principalByAccount?.(account, signal)) ?? null,
    accounts: () => ctx.services.find(accountLanguagesRef),
    domainDefault: (domain) => domainLanguage(directory, domain),
  })
  const adminApi = new AdminApi({
    language: () => languageOf,
    directory,
    webAuth,
    minPasswordLength: cfg.web.min_password_length,
    log: ctx.log.child({ scope: 'admin', origin: 'auth' }),
    ...(ban ? { bans: ban } : {}),
    sharing: () => ctx.services.find(sharingServiceRef),
    store: () => ctx.services.find(storeServiceRef),
    ...(dmarc && { dmarc: () => dmarc.store, dmarcIntake: dmarc.enabled }),
  })

  const oauth = cfg.oauth.enabled
    ? new OAuthServer({
        kv,
        webAuth,
        directory,
        log: ctx.log.child({ scope: 'admin', origin: 'oauth' }),
        ...(cfg.oauth.issuer ? { issuer: cfg.oauth.issuer } : {}),
        ...(ctx.ownHost && { ownHost: ctx.ownHost }),
        language: () => languageOf,
        accessTtlSeconds: Math.ceil(cfg.oauth.access_ttl / 1000),
        refreshTtlSeconds: Math.ceil(cfg.oauth.refresh_ttl / 1000),
        dynamicRegistration: cfg.oauth.dynamic_registration,
        clientMetadataDocuments: cfg.oauth.client_metadata_documents,
        ...(seams.now ? { now: seams.now } : {}),
        ...(seams.fetch ? { fetch: seams.fetch } : {}),
      })
    : null

  let healthy: { ok: boolean; detail: string } = { ok: true, detail: directory.name }
  const ping = async () => {
    try {
      await directory.lookup('health-check@health.invalid')
      healthy = { ok: true, detail: directory.name }
    } catch (err) {
      healthy = { ok: false, detail: err instanceof DirectoryError ? err.code : String(err) }
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    await store.close()
    await opened.close()
  }
  ctx.signal?.addEventListener('abort', () => void close(), { once: true })

  const mount = (prefix: string, handle: AuthHttpMount['handle']): AuthHttpMount => ({
    prefix,
    auth: 'none',
    maxBodyBytes: MAX_BODY,
    handle,
  })
  const admin = (request: Request, signal: Cancellable, info?: ClientInfo) => adminApi.handle(request, signal, info)
  return {
    name: 'auth',
    sasl,
    directory,
    webAuth,
    oauth,
    ban,
    http: [
      mount('/auth', (request, signal, info) => webAuth.handle(request, signal, info)),
      mount('/api/v1/directory', admin),
      mount('/api/v1/me', admin),
      mount('/api/v1/bans', admin),
      mount('/api/v1/accounts', admin),
      ...(oauth
        ? [
            mount('/oauth', (request, signal, info) => oauth.handle(request, signal, info)),
            mount('/.well-known/oauth-authorization-server', (request, signal, info) =>
              oauth.handle(request, signal, info),
            ),
            mount('/api/v1/me/oauth', (request, signal, info) => oauth.handleGrants(request, signal, info)),
            mount('/api/v1/oauth', (request, signal, info) => oauth.handleGrants(request, signal, info)),
          ]
        : []),
    ],
    provides: [
      { ref: saslServiceRef as ServiceRef<unknown>, impl: sasl },
      { ref: directoryServiceRef as ServiceRef<unknown>, impl: directory },
      { ref: webAuthServiceRef as ServiceRef<unknown>, impl: webAuth },
      { ref: operatorAuthRef as ServiceRef<unknown>, impl: webAuth },
      { ref: credentialEventsRef as ServiceRef<unknown>, impl: credentials },
      { ref: languageOfRef as ServiceRef<unknown>, impl: languageOf },
      ...(oauth ? [{ ref: oauthServiceRef as ServiceRef<unknown>, impl: oauth }] : []),
      ...(dmarc
        ? [
            { ref: dmarcServiceRef as ServiceRef<unknown>, impl: dmarc },
            { ref: reportIntakeRef as ServiceRef<unknown>, impl: dmarc.intake },
          ]
        : []),
      // the default shared KV: services that keep counters across processes (DAV's iMIP limit) find it
      ...(store.persistent && !ctx.services.find(kvServiceRef)
        ? [{ ref: kvServiceRef as ServiceRef<unknown>, impl: kv }]
        : []),
      ...(ban
        ? [
            { ref: authFailureSinkRef as ServiceRef<unknown>, impl: ban },
            { ref: banServiceRef as ServiceRef<unknown>, impl: ban },
          ]
        : []),
    ],
    async start() {
      await bootstrap(cfg, directory, root, log)
      await ping()
      timer = setInterval(() => void ping(), HEALTH_INTERVAL_MS)
      timer.unref()
    },
    async drain() {
      await close()
    },
    health: () => [{ name: 'auth.directory', ...healthy }],
    close,
  }
}

export const authServiceFactory = (ctx: AuthServiceContext): Promise<AuthService> => createAuthService(ctx)

/** `config/services` loads a package's `service` export. */
export const service = authServiceFactory
