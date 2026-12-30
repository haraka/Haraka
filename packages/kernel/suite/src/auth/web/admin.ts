import {
  type Cancellable,
  type DomainName,
  HarakaError,
  type Logger,
  type PrincipalId,
  type TenantId,
} from 'haraka/core'
import type { SharingService, StoreService } from '#store'
import type {
  AliasInfo,
  DirectoryAdmin,
  DirectoryBackend,
  DomainInfo,
  Principal,
  PrincipalKind,
  PrincipalRole,
  Quota,
} from 'haraka/sasl'
import type { LanguageOf, PersonRef } from '../../i18n-server.ts'
import { matchLocale } from 'haraka/i18n'
import { parseLanguage } from '../directory/domain-language.ts'
import { DirectoryError } from '../directory/errors.ts'
import { inWritableDirectory } from '../directory/writable.ts'
import { addRoleAliases, deleteDomainWithRoleAliases } from '../roles.ts'
import type { ClientInfo } from './http.ts'
import { booleanField, HttpError, json, noContent, problem, readBody } from './http.ts'
import type { CredentialActor, CredentialChange, Credentials } from '../credentials.ts'
import type { VerifiedRequest, WebAuth } from './web-auth.ts'
import { sharingRoutes } from './sharing-admin.ts'
import { dmarcRoutes } from './dmarc-admin.ts'
import type { DmarcQueries } from '../../dmarc/store.ts'

/** What the admin API needs from `haraka/ban`, structurally. */
export interface BanAdmin {
  ban(target: string, durationMs: number, reason: string): Promise<unknown>
  unban(target: string): Promise<boolean>
  unlock(username: string): Promise<boolean>
  list(): Promise<readonly unknown[]>
}

export type AdminScope = 'operator' | 'tenant' | 'user'

interface Caller {
  readonly principal: Principal
  readonly operator: boolean
  /** The tenant a tenant-admin manages. */
  readonly tenant: TenantId | null
  /** The caller's session token: a change to its own credentials keeps that session. */
  readonly token: string | null
  /** `WebAuth.recentSignIn`, for `Credentials`. */
  readonly recent: boolean
}

const actorOf = (caller: Caller): CredentialActor => ({
  principal: caller.principal.id,
  recent: caller.recent,
  token: caller.token,
})

interface RouteContext {
  readonly request: Request
  readonly params: Readonly<Record<string, string>>
  readonly query: URLSearchParams
  readonly caller: Caller
  readonly signal: Cancellable
}

export interface DirectoryRoute {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Under `/api/v1/`, with `:name` parameters. */
  readonly path: string
  readonly scope: AdminScope
  run(ctx: RouteContext): Promise<Response>
}

export interface AdminApiOptions {
  readonly directory: DirectoryBackend
  /** Its `credentials` take every credential change the API makes. */
  readonly webAuth: WebAuth
  readonly bans?: BanAdmin
  readonly minPasswordLength?: number
  /** Every change made through the API is logged here (an audit trail): who, what, the result. */
  readonly log?: Logger
  /** The store's sharing service, looked up per request: the account share routes (`sharingRoutes`), and deleting a
   * principal deletes its store data through it. */
  readonly sharing?: () => SharingService | undefined
  /** The mail store, looked up per request: a new principal's account is created in it with the default mailboxes. */
  readonly store?: () => Pick<StoreService, 'ensureAccount'> | undefined
  /** The language resolver, looked up per request: `/me` reports and saves the caller's language through it. */
  readonly language?: () => LanguageOf | undefined
  /** The DMARC report store (an SQL directory has one): `directory/domains/:name/dmarc/...`. */
  readonly dmarc?: () => DmarcQueries | undefined
  /** Whether the server reads DMARC reports (`dmarc_reports.ini [main] enabled`). */
  readonly dmarcIntake?: () => boolean
}

const DIRECTORY_STATUS: Record<string, [number, string]> = {
  DIRECTORY_NOT_FOUND: [404, 'not-found'],
  DIRECTORY_CONFLICT: [409, 'conflict'],
  DIRECTORY_IN_USE: [409, 'in-use'],
  DIRECTORY_INVALID: [400, 'invalid-request'],
  DIRECTORY_READ_ONLY: [405, 'read-only-directory'],
  DIRECTORY_SCHEMA: [500, 'schema'],
  DIRECTORY_UNAVAILABLE: [503, 'temporarily-unavailable'],
  DIRECTORY_LIMIT: [429, 'rate-limited'],
}

const personOf = (p: Principal): PersonRef => ({ id: p.id, account: p.account, emails: p.emails, name: p.name })

const forbidden = () => new HttpError(403, 'forbidden')
const notFound = () => new HttpError(404, 'not-found')

function strings(value: unknown, name: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new HttpError(400, 'invalid-request', `${name} must be an array of strings`)
  }
  return value as string[]
}

const optionalString = (value: unknown, name: string): string | null => {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new HttpError(400, 'invalid-request', `${name} must be a string`)
  return value
}

function quotaOf(value: unknown): Quota | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') throw new HttpError(400, 'invalid-request', 'quota must be an object')
  const q = value as Record<string, unknown>
  const field = (k: string) => {
    const v = q[k] ?? null
    if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)) {
      throw new HttpError(400, 'invalid-request', `quota.${k} must be a non-negative integer or null`)
    }
    return v as number | null
  }
  return { storage: field('storage'), messages: field('messages'), mailboxes: field('mailboxes') }
}

/** A principal as the API takes it: the body's fields over `base` (PATCH) or over defaults (POST). */
function principalInput(body: Record<string, unknown>, base?: Principal): Omit<Principal, 'id'> & { id?: PrincipalId } {
  const has = (k: string) => Object.hasOwn(body, k)
  const kind = (has('kind') ? body.kind : (base?.kind ?? 'individual')) as PrincipalKind
  const name = has('name') ? optionalString(body.name, 'name') : (base?.name ?? null)
  if (!name) throw new HttpError(400, 'invalid-request', 'name is required')
  if (has('disabled') && typeof body.disabled !== 'boolean')
    throw new HttpError(400, 'invalid-request', 'disabled must be a boolean')
  const quota = has('quota') ? quotaOf(body.quota) : base?.quota
  const displayName = has('displayName') ? optionalString(body.displayName, 'displayName') : (base?.displayName ?? null)
  return {
    ...(base ? { id: base.id } : {}),
    kind,
    name,
    tenant: (has('tenant') ? optionalString(body.tenant, 'tenant') : (base?.tenant ?? null)) as TenantId | null,
    account: base?.account ?? null,
    emails: has('emails') ? strings(body.emails, 'emails') : (base?.emails ?? []),
    ...(displayName ? { displayName } : {}),
    disabled: has('disabled') ? (body.disabled as boolean) : (base?.disabled ?? false),
    ...(quota ? { quota } : {}),
    members: (has('members') ? strings(body.members, 'members') : (base?.members ?? [])) as PrincipalId[],
    roles: (has('roles') ? strings(body.roles, 'roles') : (base?.roles ?? [])) as PrincipalRole[],
  }
}

/**
 * The directory admin API (07 §4.1: "CRUD for principals, domains, … bans"). Operators manage everything; a
 * `tenant-admin` manages its own tenant's principals, aliases and existing domains; every user manages its own app
 * passwords under `/me`.
 */
export class AdminApi {
  readonly routes: readonly DirectoryRoute[]
  readonly #dir: DirectoryBackend
  readonly #web: WebAuth
  readonly #changes: Credentials
  readonly #bans: BanAdmin | undefined
  readonly #minPassword: number
  readonly #log: Logger | undefined
  readonly #sharing: (() => SharingService | undefined) | undefined
  readonly #store: (() => Pick<StoreService, 'ensureAccount'> | undefined) | undefined
  readonly #language: (() => LanguageOf | undefined) | undefined
  readonly #dmarc: (() => DmarcQueries | undefined) | undefined
  readonly #dmarcIntake: () => boolean

  constructor(options: AdminApiOptions) {
    this.#log = options.log
    this.#sharing = options.sharing
    this.#store = options.store
    this.#language = options.language
    this.#dmarc = options.dmarc
    this.#dmarcIntake = options.dmarcIntake ?? (() => false)
    this.#dir = options.directory
    this.#web = options.webAuth
    this.#changes = options.webAuth.credentials
    this.#bans = options.bans
    this.#minPassword = options.minPasswordLength ?? 8
    this.routes = this.#build()
  }

  get #admin(): DirectoryAdmin {
    const admin = this.#dir.admin
    if (!admin) throw new HttpError(405, 'read-only-directory')
    return admin
  }

  #tenantOf(caller: Caller): TenantId | null | undefined {
    return caller.operator ? undefined : caller.tenant
  }

  /** A principal the caller may manage, or 404 (never 403, so ids of other tenants do not leak). */
  async #managed(caller: Caller, id: string, signal: Cancellable): Promise<Principal> {
    const p = await this.#dir.principal(id as PrincipalId, signal)
    if (!p) throw notFound()
    if (caller.operator) return p
    if (p.tenant === null || p.tenant !== caller.tenant) throw notFound()
    if (p.roles?.includes('operator')) throw forbidden()
    return p
  }

  /**
   * A tenant admin's principal stays inside its tenant: no operator role, and every address, login name with a domain
   * and member it adds belongs to the tenant (an address elsewhere would take another tenant's mail and logins).
   */
  async #checkPrincipalInput(
    caller: Caller,
    input: Omit<Principal, 'id'>,
    base: Principal | null,
    signal: Cancellable,
  ): Promise<Omit<Principal, 'id'>> {
    if (caller.operator) return input
    if (input.roles?.includes('operator')) throw forbidden()
    const addresses = [...input.emails, ...(input.name.includes('@') ? [input.name] : [])]
    const kept = new Set([...(base?.emails ?? []), ...(base ? [base.name] : [])].map((a) => a.toLowerCase()))
    for (const address of addresses)
      if (!kept.has(address.toLowerCase())) await this.#domainFor(caller, address, signal)
    for (const member of input.members ?? []) {
      if (base?.members?.includes(member)) continue
      const p = await this.#dir.principal(member, signal)
      if (p?.tenant !== caller.tenant) throw notFound()
    }
    return { ...input, tenant: caller.tenant }
  }

  #password(body: Record<string, unknown>): string {
    const password = optionalString(body.password, 'password')
    if (!password || [...password].length < this.#minPassword) {
      throw new HttpError(400, 'weak-password', `at least ${this.#minPassword} characters`)
    }
    return password
  }

  /** `Credentials.changed` for `id`; the caller's own session stays when it changed its own credentials. */
  #changed(
    caller: Caller,
    id: PrincipalId,
    change: CredentialChange,
    signal: Cancellable,
    revokeAppPasswords = false,
  ): Promise<void> {
    const keep = caller.principal.id === id ? caller.token : null
    return this.#changes.changed(id, change, { keep, revokeAppPasswords, signal })
  }

  async #appPassword(
    caller: Caller,
    id: PrincipalId,
    body: Record<string, unknown>,
    signal: Cancellable,
  ): Promise<Response> {
    const label = optionalString(body.label, 'label') ?? 'app password'
    const scopes = strings(body.scopes, 'scopes')
    const created = await this.#changes.createAppPassword(actorOf(caller), id, label, scopes, signal)
    return json({ ...created.credential, secret: created.secret }, 201)
  }

  async #credentials(id: PrincipalId, signal: Cancellable): Promise<Response> {
    return json({ items: (await this.#dir.credentials?.(id, signal)) ?? [] })
  }

  async #domainFor(caller: Caller, address: string, signal: Cancellable): Promise<DomainInfo> {
    const domain = await this.#dir.domain(address.slice(address.lastIndexOf('@') + 1), signal)
    // one answer for 'no such domain' and 'another tenant's domain', so a tenant admin cannot map other tenants
    if (!caller.operator && domain?.tenant !== caller.tenant) throw forbidden()
    if (!domain) throw new HttpError(400, 'invalid-request', `${address}: not a local domain`)
    return domain
  }

  #build(): DirectoryRoute[] {
    const route = (
      method: DirectoryRoute['method'],
      path: string,
      scope: AdminScope,
      run: DirectoryRoute['run'],
    ): DirectoryRoute => ({ method, path, scope, run })
    const body = (ctx: RouteContext) => readBody(ctx.request)
    return [
      ...(this.#sharing ? sharingRoutes(this.#sharing) : []),
      ...(this.#dmarc ? dmarcRoutes(this.#dmarc, this.#dir, this.#dmarcIntake) : []),
      route('GET', 'directory/tenants', 'operator', async ({ signal }) =>
        json({ items: await this.#admin.listTenants(signal) }),
      ),
      route('PUT', 'directory/tenants/:id', 'operator', async (ctx) => {
        const name = optionalString((await body(ctx)).name, 'name') ?? ctx.params.id
        await this.#admin.upsertTenant({ id: ctx.params.id as TenantId, name: name as string }, ctx.signal)
        return json({ id: ctx.params.id, name })
      }),
      route('DELETE', 'directory/tenants/:id', 'operator', async (ctx) => {
        await this.#admin.deleteTenant(ctx.params.id as TenantId, ctx.signal)
        return noContent()
      }),
      route('GET', 'directory/domains', 'tenant', async ({ caller, signal }) =>
        json({ items: await this.#admin.listDomains(caller.operator ? {} : { tenant: caller.tenant }, signal) }),
      ),
      route('GET', 'directory/domains/:name', 'tenant', async ({ caller, params, signal }) => {
        const d = await this.#dir.domain(params.name as string, signal)
        if (!d || (!caller.operator && d.tenant !== caller.tenant)) throw notFound()
        return json(d)
      }),
      route('PUT', 'directory/domains/:name', 'tenant', async (ctx) => {
        const b = await body(ctx)
        const name = ctx.params.name as DomainName
        const existing = await this.#dir.domain(name, ctx.signal)
        // A tenant-admin may change its own domains' catch-all and separators only: claiming a domain decides where
        // its mail goes.
        if (!ctx.caller.operator && (!existing || existing.tenant !== ctx.caller.tenant)) throw forbidden()
        const separators = optionalString(b.separators, 'separators')
        const language = parseLanguage(b.language)
        const { tenant, kind, aliasOf } = ctx.caller.operator
          ? {
              tenant: optionalString(b.tenant, 'tenant') as TenantId | null,
              kind: (optionalString(b.kind, 'kind') ?? 'local') as DomainInfo['kind'],
              aliasOf: (b.aliasOf ? optionalString(b.aliasOf, 'aliasOf') : null) as DomainName | null,
            }
          : { ...(existing as DomainInfo), aliasOf: (existing as DomainInfo).aliasOf ?? null }
        const domain: DomainInfo = {
          name,
          tenant,
          kind,
          ...(aliasOf ? { aliasOf } : {}),
          ...(b.catchAll ? { catchAll: optionalString(b.catchAll, 'catchAll') as PrincipalId } : {}),
          ...(separators === null ? {} : { separators }),
          ...(typeof b.maskedEmail === 'boolean' ? { maskedEmail: b.maskedEmail } : {}),
          ...(typeof b.bookingPages === 'boolean' ? { bookingPages: b.bookingPages } : {}),
          ...(typeof b.videoCalls === 'boolean' ? { videoCalls: b.videoCalls } : {}),
          ...(typeof b.files === 'boolean' ? { files: b.files } : {}),
          ...(typeof b.dmarcReports === 'boolean' ? { dmarcReports: b.dmarcReports } : {}),
          ...(language ? { language } : {}),
        }
        if (domain.catchAll) await this.#managed(ctx.caller, domain.catchAll, ctx.signal)
        await this.#admin.upsertDomain(domain, ctx.signal)
        const stored = (await this.#dir.domain(name, ctx.signal)) as DomainInfo
        // made once, with the domain: whatever an admin later does to them is not undone
        if (existing === null && stored.kind === 'local') {
          const { created, noAdmin } = await addRoleAliases(this.#dir, stored, { signal: ctx.signal })
          const audit = `admin ${ctx.caller.principal.name}: new domain ${stored.name}:`
          if (created.length)
            this.#log?.info(`${audit} ${created.map((a) => `${a.address} -> ${a.targets.join(', ')}`).join(', ')}`)
          if (noAdmin) this.#log?.info(`${audit} no admin to point postmaster@ and abuse@ at (haraka roles ensure)`)
        }
        return json(stored)
      }),
      route('DELETE', 'directory/domains/:name', 'operator', async (ctx) => {
        await deleteDomainWithRoleAliases(this.#admin, ctx.params.name as DomainName, ctx.signal)
        return noContent()
      }),
      route('GET', 'directory/principals', 'tenant', async ({ caller, query, signal }) => {
        const tenantParam = query.get('tenant')
        const tenant = caller.operator ? (tenantParam === null ? undefined : tenantParam || null) : caller.tenant
        const limit = query.get('limit')
        const page = await this.#admin.listPrincipals(
          {
            ...(tenant === undefined ? {} : { tenant: tenant as TenantId | null }),
            ...(query.get('kind') ? { kind: query.get('kind') as PrincipalKind } : {}),
            ...(query.get('search') ? { search: query.get('search') as string } : {}),
            ...(limit ? { limit: Number(limit) || 100 } : {}),
            ...(query.get('after') ? { after: query.get('after') as string } : {}),
          },
          signal,
        )
        return json(page)
      }),
      route('POST', 'directory/principals', 'tenant', async (ctx) => {
        const b = await body(ctx)
        const input = await this.#checkPrincipalInput(ctx.caller, principalInput(b), null, ctx.signal)
        const password = b.password === undefined ? null : this.#password(b)
        const created = await this.#admin.upsertPrincipal(input, ctx.signal)
        if (password !== null) await this.#admin.setPassword(created.id, password, ctx.signal)
        // every client then finds the default mailboxes, also one that never creates an account (a sharee)
        if (created.account) await this.#store?.()?.ensureAccount(created.account, ctx.signal)
        return json(created, 201)
      }),
      route('GET', 'directory/principals/:id', 'tenant', async ({ caller, params, signal }) =>
        json(await this.#managed(caller, params.id as string, signal)),
      ),
      // one request for a group page however many members it has; a member out of the caller's reach shows as its id
      route('GET', 'directory/principals/:id/members', 'tenant', async ({ caller, params, signal }) => {
        const group = await this.#managed(caller, params.id as string, signal)
        const items = await Promise.all(
          (group.members ?? []).map((m) => this.#managed(caller, m, signal).catch(() => ({ id: m, name: m }))),
        )
        return json({ items })
      }),
      // an admin sees a user's masked addresses and may switch one off or on; making and deleting them is the user's
      route('GET', 'directory/principals/:id/masked', 'tenant', async ({ caller, params, signal }) => {
        const p = await this.#managed(caller, params.id as string, signal)
        return json({ items: (await this.#dir.masked?.list(p.id, signal)) ?? [] })
      }),
      route('PATCH', 'directory/principals/:id/masked/:masked', 'tenant', async (ctx) => {
        const p = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        const { state } = await body(ctx)
        if (state !== 'enabled' && state !== 'disabled')
          throw new HttpError(400, 'invalid-request', 'state must be enabled or disabled')
        const masked = this.#dir.masked
        if (!masked) throw notFound()
        const updated = await masked.update(p.id, ctx.params.masked as string, { state }, ctx.signal)
        this.#log?.info(`admin ${ctx.caller.principal.name}: masked address ${updated.email} ${state}`)
        return json(updated)
      }),
      route('PATCH', 'directory/principals/:id', 'tenant', async (ctx) => {
        const base = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        const input = await this.#checkPrincipalInput(
          ctx.caller,
          principalInput(await body(ctx), base),
          base,
          ctx.signal,
        )
        const updated = await this.#admin.upsertPrincipal({ ...input, id: base.id }, ctx.signal)
        if (updated.disabled && !base.disabled) await this.#changed(ctx.caller, base.id, 'disabled', ctx.signal)
        return json(updated)
      }),
      route('DELETE', 'directory/principals/:id', 'tenant', async (ctx) => {
        const p = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        const admin = this.#admin
        if (!(await inWritableDirectory(admin, p, ctx.signal)))
          throw new HttpError(405, 'read-only-directory', `${p.name} is in a read-only directory`)
        // the store goes first: a tenant-wide legal hold looks up the account's owner, and a refusal keeps both
        await this.#sharing?.()
          ?.deletePrincipal(p.id, p.account, ctx.signal)
          .catch((err: unknown) => {
            if ((err as { code?: string }).code !== 'STORE_CANNOT') throw err
            throw new HttpError(409, 'conflict', `cannot delete ${p.name}: ${(err as Error).message}`)
          })
        await admin.deletePrincipal(p.id, ctx.signal)
        await this.#changed(ctx.caller, p.id, 'deleted', ctx.signal)
        return noContent()
      }),
      route('PUT', 'directory/principals/:id/password', 'tenant', async (ctx) => {
        const p = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        const b = await body(ctx)
        const password = this.#password(b)
        const revokeAppPasswords = booleanField(b, 'revokeAppPasswords')
        await this.#changes.setPassword(actorOf(ctx.caller), p.id, password, { revokeAppPasswords, signal: ctx.signal })
        return noContent()
      }),
      route('POST', 'directory/principals/:id/sign-out-everywhere', 'tenant', async (ctx) => {
        const p = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        await this.#changed(ctx.caller, p.id, 'sign-out-everywhere', ctx.signal)
        return noContent()
      }),
      route('GET', 'directory/principals/:id/credentials', 'tenant', async ({ caller, params, signal }) =>
        this.#credentials((await this.#managed(caller, params.id as string, signal)).id, signal),
      ),
      route('POST', 'directory/principals/:id/app-passwords', 'tenant', async (ctx) => {
        const p = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        return this.#appPassword(ctx.caller, p.id, await body(ctx), ctx.signal)
      }),
      route('DELETE', 'directory/principals/:id/credentials/:credential', 'tenant', async (ctx) => {
        const p = await this.#managed(ctx.caller, ctx.params.id as string, ctx.signal)
        const own = (await this.#dir.credentials?.(p.id, ctx.signal)) ?? []
        const target = own.find((c) => c.id === ctx.params.credential)
        if (!target) throw notFound()
        await this.#changes.revoke(actorOf(ctx.caller), p.id, target, ctx.signal)
        return noContent()
      }),
      route('GET', 'directory/aliases', 'tenant', async ({ caller, query, signal }) => {
        const domain = query.get('domain')
        const tenant = this.#tenantOf(caller)
        const items = await this.#admin.listAliases(
          { ...(tenant === undefined ? {} : { tenant }), ...(domain ? { domain } : {}) },
          signal,
        )
        return json({ items })
      }),
      route('PUT', 'directory/aliases/:address', 'tenant', async (ctx) => {
        const address = ctx.params.address as string
        const domain = await this.#domainFor(ctx.caller, address, ctx.signal)
        const b = await body(ctx)
        const alias: AliasInfo = {
          address,
          targets: strings(b.targets, 'targets'),
          tenant: ctx.caller.operator
            ? ((optionalString(b.tenant, 'tenant') as TenantId | null) ?? domain.tenant)
            : ctx.caller.tenant,
        }
        await this.#admin.upsertAlias(alias, ctx.signal)
        return json(alias)
      }),
      route('DELETE', 'directory/aliases/:address', 'tenant', async (ctx) => {
        const address = ctx.params.address as string
        await this.#domainFor(ctx.caller, address, ctx.signal)
        await this.#admin.deleteAlias(address, ctx.signal)
        return noContent()
      }),
      route('GET', 'directory/resolve', 'operator', async ({ query, signal }) => {
        const address = query.get('address')
        if (!address) throw new HttpError(400, 'invalid-request', 'address is required')
        return json(await this.#dir.resolveAddress(address, signal))
      }),
      route('GET', 'me', 'user', async ({ caller, signal }) =>
        json({ ...caller.principal, ...(await this.#languageOf(caller.principal, signal)) }),
      ),
      route('PUT', 'me/language', 'user', async (ctx) => {
        const language = (await body(ctx)).language
        if (language !== '' && (typeof language !== 'string' || matchLocale(language) !== language))
          throw new HttpError(400, 'invalid-request', "language must be '', 'en' or 'fr-CA'")
        const resolver = this.#language?.()
        if (!resolver) throw new HttpError(404, 'not-found', 'no language service')
        const saved = await resolver.save(personOf(ctx.caller.principal), language, ctx.signal)
        if (saved === 'no-account')
          throw new HttpError(
            409,
            'no-mailbox-account',
            'This sign-in has no mailbox account to keep the language in; the admin UI keeps the choice on this device.',
          )
        if (saved === 'no-webmail')
          throw new HttpError(409, 'webmail-unavailable', 'The JMAP service that keeps the language is not running.')
        return json(await this.#languageOf(ctx.caller.principal, ctx.signal))
      }),
      route('GET', 'me/credentials', 'user', async ({ caller, signal }) =>
        this.#credentials(caller.principal.id, signal),
      ),
      route('POST', 'me/app-passwords', 'user', async (ctx) =>
        this.#appPassword(ctx.caller, ctx.caller.principal.id, await body(ctx), ctx.signal),
      ),
      route('DELETE', 'me/credentials/:credential', 'user', async (ctx) => {
        const own = (await this.#dir.credentials?.(ctx.caller.principal.id, ctx.signal)) ?? []
        const target = own.find((c) => c.id === ctx.params.credential)
        // Password and TOTP have their own flows under /auth; here app passwords and passkeys are revoked.
        if (target?.kind !== 'app-password' && target?.kind !== 'webauthn') throw notFound()
        await this.#changes.revoke(actorOf(ctx.caller), ctx.caller.principal.id, target, ctx.signal)
        return noContent()
      }),
      route('GET', 'bans', 'operator', async () => json({ items: await this.#banService().list() })),
      route('PUT', 'bans/:target', 'operator', async (ctx) => {
        const b = await body(ctx)
        const seconds = b.seconds
        if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) {
          throw new HttpError(400, 'invalid-request', 'seconds must be a positive integer')
        }
        try {
          await this.#banService().ban(
            ctx.params.target as string,
            seconds * 1000,
            optionalString(b.reason, 'reason') ?? 'admin',
          )
        } catch (err) {
          if (err instanceof HarakaError && err.code === 'BAN_TARGET')
            throw new HttpError(400, 'invalid-request', err.message)
          throw err
        }
        return noContent()
      }),
      route('DELETE', 'bans/accounts/:username', 'operator', async (ctx) =>
        (await this.#banService().unlock(ctx.params.username as string)) ? noContent() : problem(404, 'not-found'),
      ),
      route('DELETE', 'bans/:target', 'operator', async (ctx) =>
        (await this.#banService().unban(ctx.params.target as string)) ? noContent() : problem(404, 'not-found'),
      ),
    ]
  }

  /** `language`: the person's own choice (`''` automatic); `effectiveLanguage`: what their pages and mail use. */
  async #languageOf(principal: Principal, signal: Cancellable) {
    const resolver = this.#language?.()
    if (!resolver) return {}
    const person = personOf(principal)
    return {
      language: await resolver.setting(person, signal),
      effectiveLanguage: await resolver.forPerson(person, signal),
    }
  }

  #banService(): BanAdmin {
    if (!this.#bans) throw new HttpError(404, 'not-found', 'no ban service')
    return this.#bans
  }

  /** Matches `/api/v1/<route>`; parameters are percent-decoded. */
  match(method: string, pathname: string): { route: DirectoryRoute; params: Record<string, string> } | 'method' | null {
    const rest = pathname.replace(/^\/api\/v1\//, '').replace(/\/$/, '')
    const segments = rest.split('/')
    let methodMismatch = false
    for (const route of this.routes) {
      const pattern = route.path.split('/')
      if (pattern.length !== segments.length) continue
      const params: Record<string, string> = {}
      const ok = pattern.every((p, i) => {
        const seg = segments[i] as string
        if (p.startsWith(':')) {
          try {
            params[p.slice(1)] = decodeURIComponent(seg)
          } catch {
            return false
          }
          return seg !== ''
        }
        return p === seg
      })
      if (!ok) continue
      if (route.method === method) return { route, params }
      methodMismatch = true
    }
    return methodMismatch ? 'method' : null
  }

  #caller(auth: VerifiedRequest & { ok: true }): Caller {
    const roles = auth.principal.roles ?? []
    return {
      principal: auth.principal,
      operator: roles.includes('operator'),
      tenant: roles.includes('tenant-admin') ? auth.principal.tenant : null,
      token: auth.session ? auth.token : null,
      recent: this.#web.recentSignIn(auth),
    }
  }

  /**
   * The routes in `AdminRoute` shape (haraka `adminRoutesExtensionPoint`), for a server that mounts admin routes one by
   * one; each verifies the request itself.
   */
  adminRoutes(): {
    method: DirectoryRoute['method']
    path: string
    scope: AdminScope
    handle(request: Request, params: Readonly<Record<string, string>>): Promise<Response>
  }[] {
    return this.routes.map((route) => ({
      method: route.method,
      path: route.path,
      scope: route.scope,
      handle: async (request, params) => {
        const auth = await this.#web.verifyRequest(request)
        if (!auth.ok) return auth.response
        return this.run(route, { ...params }, request, this.#caller(auth), undefined)
      },
    }))
  }

  /** The HttpMount handler for `/api/v1/directory`, `/api/v1/me` and `/api/v1/bans`. */
  async handle(request: Request, signal?: Cancellable, info?: ClientInfo): Promise<Response> {
    const url = new URL(request.url)
    const found = this.match(request.method, url.pathname)
    if (found === null) return problem(404, 'not-found')
    if (found === 'method') return problem(405, 'method-not-allowed')
    const auth = await this.#web.verifyRequest(request, info, signal)
    if (!auth.ok) return auth.response
    return this.run(found.route, found.params, request, this.#caller(auth), signal)
  }

  async run(
    route: DirectoryRoute,
    params: Record<string, string>,
    request: Request,
    caller: Caller,
    signal: Cancellable,
  ): Promise<Response> {
    const response = await this.#run(route, params, request, caller, signal)
    if (route.method !== 'GET') {
      const target = route.path.replace(/:(\w+)/g, (_, k: string) => params[k] ?? '')
      // the parameters are percent-decoded request input: quoted, a newline in one cannot start a forged line
      this.#log?.info(
        `admin ${caller.principal.name} ${route.method} ${JSON.stringify(`/api/v1/${target}`)} -> ${response.status}`,
      )
    }
    return response
  }

  async #run(
    route: DirectoryRoute,
    params: Record<string, string>,
    request: Request,
    caller: Caller,
    signal: Cancellable,
  ): Promise<Response> {
    if (route.scope === 'operator' && !caller.operator) return problem(403, 'forbidden')
    if (route.scope === 'tenant' && !caller.operator && caller.tenant === null) return problem(403, 'forbidden')
    try {
      return await route.run({ request, params, query: new URL(request.url).searchParams, caller, signal })
    } catch (err) {
      if (err instanceof HttpError)
        return problem(err.status, err.type, err.message === err.type ? undefined : err.message)
      if (err instanceof DirectoryError) {
        const [status, type] = DIRECTORY_STATUS[err.code] as [number, string]
        return problem(status, type, err.message)
      }
      throw err
    }
  }
}
