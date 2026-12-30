import { type ApiClient, seg } from './api.ts'
import type { PasswordChangeOptions } from './auth.ts'

// The shapes of s-auth's admin API (`packages/kernel/suite/src/auth/web/admin.ts`), as JSON.

export type PrincipalKind = 'individual' | 'group' | 'list' | 'shared' | 'resource' | 'domain' | 'tenant'
export type Role = 'operator' | 'tenant-admin'

export interface Quota {
  /** Bytes; null = unlimited. */
  readonly storage: number | null
  readonly messages: number | null
  readonly mailboxes: number | null
}

export interface Principal {
  readonly id: string
  readonly kind: PrincipalKind
  readonly name: string
  readonly tenant: string | null
  readonly account: string | null
  readonly emails: readonly string[]
  readonly displayName?: string
  readonly disabled: boolean
  readonly quota?: Quota
  readonly members?: readonly string[]
  readonly memberOf?: readonly string[]
  readonly roles?: readonly Role[]
}

export interface PrincipalInput {
  readonly kind?: PrincipalKind
  readonly name?: string
  readonly tenant?: string | null
  readonly emails?: readonly string[]
  readonly displayName?: string | null
  readonly disabled?: boolean
  readonly quota?: Quota | null
  readonly members?: readonly string[]
  readonly roles?: readonly Role[]
  /** POST only: the first password. */
  readonly password?: string
}

export interface Domain {
  readonly name: string
  readonly tenant: string | null
  readonly kind: 'local' | 'relay' | 'alias'
  readonly aliasOf?: string
  readonly catchAll?: string
  /** Absent: the server's (auth.ini). */
  readonly separators?: string
  /** Absent: the server's default language. */
  readonly language?: 'en' | 'fr-CA'
  /** Absent: the domain's aggregate DMARC reports are not read. */
  readonly dmarcReports?: boolean
  /** Accounts here may make masked addresses here. Absent: only on their primary address's domain. */
  readonly maskedEmail?: boolean
  /** Accounts whose primary address is here may publish booking pages. Absent: they may. */
  readonly bookingPages?: boolean
  /** New meetings of accounts whose primary address is here may get a video call. Absent: they may. */
  readonly videoCalls?: boolean
  /** Accounts whose primary address is here may use file storage (WebDAV, JMAP, webmail). Absent: they may. */
  readonly files?: boolean
}

export type MaskedState = 'pending' | 'enabled' | 'disabled' | 'deleted'

export interface MaskedEmail {
  readonly id: string
  readonly email: string
  readonly state: MaskedState
  readonly forDomain: string
  readonly description: string
  readonly createdBy: string
  readonly createdAt: number
  readonly lastMessageAt: number | null
}

export interface Alias {
  readonly address: string
  readonly targets: readonly string[]
  readonly tenant: string | null
}

export interface Tenant {
  readonly id: string
  readonly name: string
}

export interface Credential {
  readonly kind: 'password-hash' | 'scram-sha-256' | 'cram-md5' | 'app-password' | 'totp' | 'webauthn'
  readonly id: string
  readonly scopes?: readonly string[]
  readonly label?: string
  readonly createdAt: number
  readonly lastUsedAt?: number
}

/** A new app password: the secret is shown once and never again. */
export interface CreatedAppPassword extends Credential {
  readonly secret: string
}

export interface PrincipalQuery {
  readonly kind?: PrincipalKind
  readonly search?: string
  /** Operators only; '' = principals without a tenant. */
  readonly tenant?: string
  readonly limit?: number
  readonly after?: string
}

export interface Page<T> {
  readonly items: readonly T[]
  readonly next: string | null
}

export interface AppPasswordInput {
  readonly label: string
  /** Protocols it may be used for (`imap`, `smtp`, `pop3`, `http`); empty = all. */
  readonly scopes?: readonly string[]
}

const query = (q: Readonly<Record<string, string | number | undefined>>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}

/**
 * One page of several kinds at once, the way a page lists groups and mailing lists together. The cursor it returns
 * carries one per kind (null once that kind is done); pass it back as `after`.
 */
export async function kindsPage(
  principals: (q: PrincipalQuery) => Promise<Page<Principal>>,
  kinds: readonly PrincipalKind[],
  limit: number,
  after: string | undefined,
): Promise<Page<Principal>> {
  const cursors = (after === undefined ? {} : JSON.parse(after)) as Partial<Record<PrincipalKind, string | null>>
  const todo = kinds.filter((k) => cursors[k] !== null)
  const pages = await Promise.all(
    todo.map(async (kind) => [kind, await principals({ kind, limit, after: cursors[kind] ?? undefined })] as const),
  )
  const next: Partial<Record<PrincipalKind, string | null>> = {}
  for (const k of kinds) next[k] = null
  for (const [k, page] of pages) next[k] = page.next
  return {
    items: pages.flatMap(([, page]) => page.items),
    next: Object.values(next).some((c) => c !== null) ? JSON.stringify(next) : null,
  }
}

/** `/api/v1/directory/*`: operators see everything, tenant admins their tenant (the server filters). */
export class DirectoryApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  domains = async (): Promise<readonly Domain[]> =>
    (await this.#api.get<{ items: Domain[] }>('/directory/domains')).items
  domain = (name: string): Promise<Domain> => this.#api.get(`/directory/domains/${seg(name)}`)
  putDomain = (d: Omit<Domain, 'name'> & { name: string }): Promise<Domain> => {
    const { name, ...body } = d
    return this.#api.put(`/directory/domains/${seg(name)}`, body)
  }
  deleteDomain = (name: string): Promise<void> => this.#api.delete(`/directory/domains/${seg(name)}`)

  tenants = async (): Promise<readonly Tenant[]> =>
    (await this.#api.get<{ items: Tenant[] }>('/directory/tenants')).items
  putTenant = (t: Tenant): Promise<Tenant> => this.#api.put(`/directory/tenants/${seg(t.id)}`, { name: t.name })
  deleteTenant = (id: string): Promise<void> => this.#api.delete(`/directory/tenants/${seg(id)}`)

  principals = (q: PrincipalQuery = {}): Promise<Page<Principal>> =>
    this.#api.get(
      `/directory/principals${query({ kind: q.kind, search: q.search, tenant: q.tenant, limit: q.limit, after: q.after })}`,
    )
  principal = (id: string): Promise<Principal> => this.#api.get(`/directory/principals/${seg(id)}`)
  /** The principal with `address` as its name or one of its addresses; the search matches substrings, so every page. */
  findAddress = async (address: string): Promise<Principal | undefined> => {
    const a = address.toLowerCase()
    for (let after: string | undefined; ; ) {
      const page = await this.principals({ search: address, limit: 100, after })
      const found = page.items.find((p) => p.name.toLowerCase() === a || p.emails.some((m) => m.toLowerCase() === a))
      if (found !== undefined || page.next === null) return found
      after = page.next
    }
  }
  /** A group's members; one the caller may not manage has only its id, as `name` too. */
  members = async (id: string): Promise<readonly Principal[]> =>
    (await this.#api.get<{ items: Principal[] }>(`/directory/principals/${seg(id)}/members`)).items
  createPrincipal = (p: PrincipalInput): Promise<Principal> => this.#api.post('/directory/principals', p)
  updatePrincipal = (id: string, p: PrincipalInput): Promise<Principal> =>
    this.#api.patch(`/directory/principals/${seg(id)}`, p)
  deletePrincipal = (id: string): Promise<void> => this.#api.delete(`/directory/principals/${seg(id)}`)
  setPassword = (id: string, password: string, options: PasswordChangeOptions = {}): Promise<void> =>
    this.#api.put(`/directory/principals/${seg(id)}/password`, {
      password,
      revokeAppPasswords: options.revokeAppPasswords ?? false,
    })
  /** Ends every session, OAuth grant and app password of the account. */
  signOutEverywhere = (id: string): Promise<void> =>
    this.#api.post(`/directory/principals/${seg(id)}/sign-out-everywhere`)
  credentials = async (id: string): Promise<readonly Credential[]> =>
    (await this.#api.get<{ items: Credential[] }>(`/directory/principals/${seg(id)}/credentials`)).items
  createAppPassword = (id: string, input: AppPasswordInput): Promise<CreatedAppPassword> =>
    this.#api.post(`/directory/principals/${seg(id)}/app-passwords`, input)
  masked = async (id: string): Promise<readonly MaskedEmail[]> =>
    (await this.#api.get<{ items: MaskedEmail[] }>(`/directory/principals/${seg(id)}/masked`)).items
  setMaskedState = (id: string, masked: string, state: 'enabled' | 'disabled'): Promise<MaskedEmail> =>
    this.#api.patch(`/directory/principals/${seg(id)}/masked/${seg(masked)}`, { state })
  revokeCredential = (id: string, credential: string): Promise<void> =>
    this.#api.delete(`/directory/principals/${seg(id)}/credentials/${seg(credential)}`)

  aliases = async (domain?: string): Promise<readonly Alias[]> =>
    (await this.#api.get<{ items: Alias[] }>(`/directory/aliases${query({ domain })}`)).items
  putAlias = (address: string, targets: readonly string[]): Promise<Alias> =>
    this.#api.put(`/directory/aliases/${seg(address)}`, { targets })
  deleteAlias = (address: string): Promise<void> => this.#api.delete(`/directory/aliases/${seg(address)}`)

  /** Connected applications of any principal: operators only. */
  grants = async (principal: string): Promise<readonly OAuthGrant[]> =>
    (await this.#api.get<{ grants: OAuthGrant[] }>(`/oauth/grants${query({ principal })}`)).grants
  revokeGrant = (principal: string, grant: string): Promise<void> =>
    this.#api.delete(`/oauth/grants/${seg(grant)}${query({ principal })}`)
}

/** An application (an MCP client) the user allowed through OAuth (`haraka-suite/auth` grants). */
export interface OAuthGrant {
  readonly id: string
  readonly client: string
  readonly clientId: string
  readonly resource: string
  readonly scopes: readonly string[]
  /** The app sees only this many days of mail; absent: all of it. */
  readonly historyDays?: number
  readonly createdAt: string
  readonly lastUsedAt: string
}

/** `/api/v1/me/*`: every signed-in user, for their own account. */
export class MeApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  me = (): Promise<Principal> => this.#api.get('/me')
  credentials = async (): Promise<readonly Credential[]> =>
    (await this.#api.get<{ items: Credential[] }>('/me/credentials')).items
  createAppPassword = (input: AppPasswordInput): Promise<CreatedAppPassword> =>
    this.#api.post('/me/app-passwords', input)
  /** An app password or a passkey. */
  revoke = (credential: string): Promise<void> => this.#api.delete(`/me/credentials/${seg(credential)}`)
  /** Applications (MCP clients) the user connected; revoking one ends its tokens at once. */
  grants = async (): Promise<readonly OAuthGrant[]> =>
    (await this.#api.get<{ grants: OAuthGrant[] }>('/me/oauth/grants')).grants
  revokeGrant = (grant: string): Promise<void> => this.#api.delete(`/me/oauth/grants/${seg(grant)}`)
}

export interface Ban {
  /** An IPv4 address, an IPv6 /64, or a banned range. */
  readonly target: string
  readonly until: number
  readonly reason: string
}

/** `/api/v1/bans`: operators only. Account locks are not listed; `unlock` lifts one by username. */
export class BansApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  list = async (): Promise<readonly Ban[]> => (await this.#api.get<{ items: Ban[] }>('/bans')).items
  ban = (target: string, seconds: number, reason: string): Promise<void> =>
    this.#api.put(`/bans/${seg(target)}`, { seconds, reason })
  unban = (target: string): Promise<void> => this.#api.delete(`/bans/${seg(target)}`)
  unlock = (username: string): Promise<void> => this.#api.delete(`/bans/accounts/${seg(username)}`)
}
