import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import type { ConnectionOptions } from 'node:tls'
import type { AccountId, Cancellable, DomainName, PrincipalId } from 'haraka/core'
import { Lru } from 'haraka/core/lru'
import type { Client, Entry, SearchResult } from 'ldapts'
import type {
  AddressResolution,
  DirectoryBackend,
  DomainInfo,
  PasswordCheck,
  Principal,
  PrincipalQuery,
} from 'haraka/sasl'
import { DirectoryError } from './errors.ts'
import { domainSeparators, type ResolveSource, resolveAddress } from './resolve.ts'
import { normalizeAddress, normalizeLogin } from './sql.ts'

export interface LdapAttributeMap {
  /** A stable per-entry attribute for principal ids; null uses the DN. */
  readonly id: string | null
  /** The first present one names the principal (users `uid`, groups `cn`). */
  readonly name: readonly string[]
  /** All values, in this order; the first is the primary address. */
  readonly emails: readonly string[]
  readonly displayName: readonly string[]
  /** An entry with any value here is a group; the values are member DNs. */
  readonly members: readonly string[]
}

export interface LdapDomain {
  readonly name: string
  /** A login or address; the principal it finds takes the domain's otherwise unknown addresses. */
  readonly catchAll?: string
}

export interface LdapDirectoryOptions {
  /** `ldap://host:port` or `ldaps://host:port`. */
  readonly url: string
  /** RFC 4513 §3 StartTLS on an `ldap://` connection, before any bind. */
  readonly startTls?: boolean
  readonly tlsOptions?: ConnectionOptions
  /** The read-only service account searches run as. */
  readonly bindDn: string
  readonly bindPassword: string
  readonly baseDn: string
  readonly name?: string
  /** Entries that are users or groups; an id, a member DN or a password check reaches only these. */
  readonly principalFilter?: string
  /** Finds a user by login; `{login}` is the escaped, lower-cased login. */
  readonly userFilter?: string
  /** Finds the user or group holding an address; `{address}` is the escaped, lower-cased address. */
  readonly addressFilter?: string
  /** Finds the groups an entry is a member of; `{dn}` is the escaped member DN. */
  readonly groupFilter?: string
  /** An entry matching this is disabled; null skips the check. */
  readonly disabledFilter?: string | null
  readonly attributes?: Partial<LdapAttributeMap>
  /** LDAP rarely holds the mail domains, so they are configured here; all are `local`. */
  readonly domains: readonly (string | LdapDomain)[]
  /** RFC 5233 subaddress separators of every domain here (LDAP holds no per-domain ones). Default `+`. */
  readonly separators?: string
  /** Per operation and per TCP connect. */
  readonly timeoutMs?: number
  /** Lookups (hits and misses) are reused this long; password checks never are. */
  readonly cacheTtlMs?: number
  readonly cacheSize?: number
  readonly now?: () => number
}

const PRINCIPALS = '(|(objectClass=inetOrgPerson)(objectClass=groupOfNames)(objectClass=groupOfUniqueNames))'

export const LDAP_DEFAULTS = {
  principalFilter: PRINCIPALS,
  userFilter: '(&(objectClass=inetOrgPerson)(|(uid={login})(mail={login})))',
  addressFilter: `(&${PRINCIPALS}(|(mail={address})(mailAlternateAddress={address})))`,
  groupFilter: '(&(|(objectClass=groupOfNames)(objectClass=groupOfUniqueNames))(|(member={dn})(uniqueMember={dn})))',
  disabledFilter: '(nsAccountLock=TRUE)',
  attributes: {
    id: 'entryUUID',
    name: ['uid', 'cn'],
    emails: ['mail', 'mailAlternateAddress'],
    displayName: ['displayName', 'cn'],
    members: ['member', 'uniqueMember'],
  } satisfies LdapAttributeMap,
  timeoutMs: 5_000,
  cacheTtlMs: 60_000,
  cacheSize: 20_000,
} as const

const NO_SUCH_OBJECT = 32
const INVALID_DN_SYNTAX = 34
const INVALID_CREDENTIALS = 49
const PREFIX = 'ldap:'
const MAX_SEARCH_PAGE = 500
/** Searches in flight while one search page is hydrated. */
const HYDRATION_SEARCHES = 16
/** A search cursor unused this long is gone; the client starts the search again. */
const WALK_TTL_MS = 5 * 60_000
/** Searches kept between pages; the oldest goes first. */
const MAX_WALKS = 100
/** Connections for walks, besides the service connection. */
const MAX_WALK_CONNECTIONS = 4
/** How long a walk waits for a free connection. */
const WALK_WAIT_MS = 30_000

/** RFC 4515 §3: a filter assertion value escapes `*`, `(`, `)`, `\` and NUL as `\XX`. */
export const escapeFilterValue = (value: string) =>
  value.replace(/[*()\\\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

const fill = (template: string, key: string, value: string) => template.replaceAll(`{${key}}`, escapeFilterValue(value))

/** RFC 4517 §3.3.21 NameAndOptionalUID: a `uniqueMember` value may end in `#'0101'B`. */
const memberDn = (value: string) => value.replace(/#'[01]*'B$/, '')

const ACCOUNT_PREFIX = 'ldap-'

/** Stable for as long as the principal id is: the same key, hashed into a store-safe token. */
export const ldapAccountId = (id: PrincipalId) =>
  `${ACCOUNT_PREFIX}${createHash('sha256').update(id).digest('hex').slice(0, 32)}` as AccountId

const unavailable = (err: unknown) =>
  new DirectoryError('DIRECTORY_UNAVAILABLE', `ldap: ${(err as Error).message}`, { cause: err })

/**
 * ldapts loads on the first LDAP directory, synchronously (the filters are checked in the constructor): every process
 * imports haraka-suite/auth.
 */
const require = createRequire(import.meta.url)
let ldaptsModule: typeof import('ldapts') | undefined
const ldapts = () => (ldaptsModule ??= require('ldapts') as typeof import('ldapts'))

/** At most `slots` calls of `run` at once; the others wait their turn. */
class Gate {
  #free: number
  readonly #waiting: (() => void)[] = []

  constructor(slots: number) {
    this.#free = slots
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--
    else await new Promise<void>((resolve) => this.#waiting.push(resolve))
    try {
      return await fn()
    } finally {
      const next = this.#waiting.shift()
      if (next) next()
      else this.#free++
    }
  }
}

/** A search between pages: its connection until the server's last page, the remaining pages, and the page in hand. */
interface Walk {
  client: Client | undefined
  readonly pages: AsyncIterator<SearchResult>
  readonly pageSize: number
  readonly kind: PrincipalQuery['kind']
  entries: readonly Entry[]
  at: number
  ended: boolean
  usedAt: number
}

const noop = (): undefined => undefined
/** Best effort: ldapts destroys the socket whether or not the unbind is sent. */
const release = (client: Client | undefined) => client?.unbind().then(noop, noop)

const resultCode = (err: unknown) => (err instanceof ldapts().ResultCodeError ? err.code : null)

/** ldapts gives every requested attribute a key, spelled as the server spells it. */
function values(entry: Entry, attribute: string): string[] {
  const key = Object.keys(entry).find((k) => k.toLowerCase() === attribute.toLowerCase()) as string
  const value = entry[key]
  return (Array.isArray(value) ? value : [value]).map(String)
}

const first = (entry: Entry, attributes: readonly string[]) =>
  attributes.flatMap((a) => values(entry, a)).find((v) => v !== '')

function addresses(entry: Entry, attributes: readonly string[]): string[] {
  const out = new Set<string>()
  for (const value of attributes.flatMap((a) => values(entry, a))) {
    try {
      out.add(normalizeAddress(value))
    } catch {}
  }
  return [...out]
}

/**
 * A read-only directory (07 §4.3 `directory/`) over LDAP (RFC 4511): users and groups come from the server, domains
 * from config. Searches run on one service-bound connection; each password check binds as the user on its own.
 */
class LdapDirectory implements DirectoryBackend, ResolveSource {
  readonly name: string
  readonly capabilities = { write: false, scram: false, appPasswords: false, groups: true, subaddress: true } as const
  readonly #o: LdapDirectoryOptions
  readonly #attrs: LdapAttributeMap
  readonly #filters: { principal: string; user: string; address: string; group: string; disabled: string | null }
  readonly #domains: Map<string, LdapDomain>
  readonly #ttl: number
  readonly #now: () => number
  readonly #cache: Lru<string, { expires: number; value: Promise<unknown> }>
  readonly #accountOwners = new Map<AccountId, PrincipalId>()
  readonly #walks = new Map<string, Walk>()
  readonly #idleWalkClients: Client[] = []
  #walkConnections = 0
  readonly #walkWaiters = new Set<() => void>()
  #client: Client | undefined
  #binding: Promise<Client> | undefined
  /** RFC 4514 attribute value of the decoy entry's DN: random, so no real entry has it. */
  readonly #decoyName = `haraka-decoy-${randomBytes(8).toString('hex')}`

  constructor(options: LdapDirectoryOptions) {
    this.#o = options
    this.name = options.name ?? 'ldap'
    this.#attrs = { ...LDAP_DEFAULTS.attributes, ...options.attributes }
    this.#filters = {
      principal: options.principalFilter ?? LDAP_DEFAULTS.principalFilter,
      user: options.userFilter ?? LDAP_DEFAULTS.userFilter,
      address: options.addressFilter ?? LDAP_DEFAULTS.addressFilter,
      group: options.groupFilter ?? LDAP_DEFAULTS.groupFilter,
      disabled: options.disabledFilter === undefined ? LDAP_DEFAULTS.disabledFilter : options.disabledFilter,
    }
    for (const filter of Object.values(this.#filters)) {
      if (filter === null) continue
      try {
        ldapts().FilterParser.parseString(filter.replace(/\{(login|address|dn)\}/g, 'x'))
      } catch (err) {
        throw new DirectoryError('DIRECTORY_INVALID', `ldap: bad filter ${filter}`, { cause: err })
      }
    }
    this.#domains = new Map(
      options.domains.map((d) => {
        const domain = typeof d === 'string' ? { name: d } : d
        return [domain.name.trim().toLowerCase().replace(/\.$/, ''), domain]
      }),
    )
    this.#ttl = options.cacheTtlMs ?? LDAP_DEFAULTS.cacheTtlMs
    this.#cache = new Lru(options.cacheSize ?? LDAP_DEFAULTS.cacheSize)
    this.#now = options.now ?? Date.now
  }

  #cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = this.#now()
    const hit = this.#cache.get(key)
    if (hit && hit.expires > now) return hit.value as Promise<T>
    const value = load()
    this.#cache.set(key, { expires: now + this.#ttl, value })
    // A failure is not an answer: the next call asks the server again.
    value.catch(() => this.#cache.get(key)?.value === value && this.#cache.delete(key))
    return value
  }

  async #connect(): Promise<Client> {
    const timeout = this.#o.timeoutMs ?? LDAP_DEFAULTS.timeoutMs
    // ldapts treats constructor tlsOptions as implicit TLS even on ldap://, and startTLS writes into its options.
    const client = new (ldapts().Client)({
      url: this.#o.url,
      timeout,
      connectTimeout: timeout,
      strictDN: false,
      ...(this.#o.startTls ? {} : { tlsOptions: this.#o.tlsOptions }),
    })
    try {
      if (this.#o.startTls) await client.startTLS({ ...this.#o.tlsOptions })
      return client
    } catch (err) {
      await release(client)
      throw err
    }
  }

  /** A new connection bound as the service account. */
  async #bound(): Promise<Client> {
    const client = await this.#connect()
    try {
      await client.bind(this.#o.bindDn, this.#o.bindPassword)
    } catch (err) {
      await release(client)
      throw err
    }
    return client
  }

  #service(): Promise<Client> {
    if (this.#client?.isBound) return Promise.resolve(this.#client)
    this.#binding ??= (async () => {
      const client = await this.#bound()
      this.#client = client
      return client
    })().finally(() => {
      this.#binding = undefined
    })
    return this.#binding
  }

  async #search(
    base: string,
    scope: 'base' | 'sub',
    filter: string,
    attributes: readonly string[],
    signal?: Cancellable,
    options: { readonly paged?: boolean; readonly gate?: Gate } = {},
  ): Promise<Entry[]> {
    if (signal?.aborted) throw signal.reason
    try {
      const client = await this.#service()
      const search = () =>
        client.search(base, {
          scope,
          filter,
          attributes: [...attributes],
          derefAliases: 'never',
          paged: options.paged ?? false,
        })
      return (await (options.gate ? options.gate.run(search) : search())).searchEntries
    } catch (err) {
      const code = resultCode(err)
      if (scope === 'base' && (code === NO_SUCH_OBJECT || code === INVALID_DN_SYNTAX)) return []
      if (code === null) this.#client = undefined
      throw unavailable(err)
    }
  }

  get #idAttributes() {
    return this.#attrs.id ? [this.#attrs.id] : ['1.1']
  }

  get #entryAttributes() {
    const a = this.#attrs
    return [...this.#idAttributes, ...a.name, ...a.emails, ...a.displayName, ...a.members].filter((x) => x !== '1.1')
  }

  #idOf(entry: Entry): PrincipalId {
    const stable = this.#attrs.id ? values(entry, this.#attrs.id)[0] : undefined
    return `${PREFIX}${stable || entry.dn}` as PrincipalId
  }

  /** The id of the entry at a DN, or null when there is none: a dangling member is dropped. */
  #idByDn(dn: string, signal?: Cancellable, gate?: Gate): Promise<PrincipalId | null> {
    return this.#cached(`dn:${dn.toLowerCase()}`, async () => {
      const [entry] = await this.#search(dn, 'base', this.#filters.principal, this.#idAttributes, signal, { gate })
      return entry ? this.#idOf(entry) : null
    })
  }

  #memberDns(entry: Entry): string[] {
    return this.#attrs.members.flatMap((a) => values(entry, a)).map(memberDn)
  }

  /** `gate` bounds the searches it makes in flight. */
  async #toPrincipal(entry: Entry, signal?: Cancellable, gate?: Gate): Promise<Principal> {
    const id = this.#idOf(entry)
    const memberDns = this.#memberDns(entry)
    const group = memberDns.length > 0
    const disabledFilter = this.#filters.disabled
    const [disabled, groups, members] = await Promise.all([
      disabledFilter
        ? this.#search(entry.dn, 'base', disabledFilter, ['1.1'], signal, { gate }).then((r) => r.length > 0)
        : false,
      this.#search(this.#o.baseDn, 'sub', fill(this.#filters.group, 'dn', entry.dn), this.#idAttributes, signal, {
        gate,
      }),
      Promise.all(memberDns.map((dn) => this.#idByDn(dn, signal, gate))),
    ])
    const displayName = first(entry, this.#attrs.displayName)
    if (!group) this.#accountOwners.set(ldapAccountId(id), id)
    return {
      id,
      kind: group ? 'group' : 'individual',
      name: normalizeLogin(first(entry, this.#attrs.name) ?? entry.dn),
      tenant: null,
      account: group ? null : ldapAccountId(id),
      emails: addresses(entry, this.#attrs.emails),
      ...(displayName === undefined ? {} : { displayName }),
      disabled,
      ...(group ? { members: [...new Set(members.filter((m) => m !== null))] } : {}),
      memberOf: groups.map((g) => this.#idOf(g)),
    }
  }

  /** Exactly one match, or null: an ambiguous login or address names nobody. */
  async #one(filter: string, signal?: Cancellable): Promise<Principal | null> {
    const entries = await this.#search(this.#o.baseDn, 'sub', filter, this.#entryAttributes, signal)
    return entries.length === 1 && entries[0] ? this.#toPrincipal(entries[0], signal) : null
  }

  #entryById(id: PrincipalId, signal?: Cancellable): Promise<Entry | null> {
    return this.#cached(`entry:${id}`, async () => {
      if (!id.startsWith(PREFIX)) return null
      const key = id.slice(PREFIX.length)
      if (key.includes('='))
        return (await this.#search(key, 'base', this.#filters.principal, this.#entryAttributes, signal))[0] ?? null
      if (!this.#attrs.id) return null
      const filter = `(&${this.#filters.principal}(${this.#attrs.id}=${escapeFilterValue(key)}))`
      const entries = await this.#search(this.#o.baseDn, 'sub', filter, this.#entryAttributes, signal)
      return entries.length === 1 ? (entries[0] as Entry) : null
    })
  }

  principal(id: PrincipalId, signal?: Cancellable): Promise<Principal | null> {
    return this.#cached(`principal:${id}`, async () => {
      const entry = await this.#entryById(id, signal)
      return entry ? this.#toPrincipal(entry, signal) : null
    })
  }

  async principalByAccount(account: AccountId, signal?: Cancellable): Promise<Principal | null> {
    if (!account.startsWith(ACCOUNT_PREFIX)) return null
    if (!this.#accountOwners.has(account)) await this.#readAccountOwners(signal)
    const id = this.#accountOwners.get(account)
    const principal = id ? await this.principal(id, signal) : null
    return principal?.account === account ? principal : null
  }

  /** Account ids are hashes of principal ids: an unknown one reads every principal's id, at most once per TTL. */
  #readAccountOwners(signal?: Cancellable): Promise<void> {
    return this.#cached('account-owners', async () => {
      const entries = await this.#search(this.#o.baseDn, 'sub', this.#filters.principal, this.#idAttributes, signal, {
        paged: true,
      })
      for (const entry of entries) {
        const id = this.#idOf(entry)
        this.#accountOwners.set(ldapAccountId(id), id)
      }
    })
  }

  lookup(login: string, signal?: Cancellable): Promise<Principal | null> {
    const key = normalizeLogin(login)
    if (!key) return Promise.resolve(null)
    return this.#cached(`login:${key}`, () => this.#one(fill(this.#filters.user, 'login', key), signal))
  }

  byEmail(address: string, signal?: Cancellable): Promise<Principal | null> {
    return this.#cached(`address:${address}`, () => this.#one(fill(this.#filters.address, 'address', address), signal))
  }

  /**
   * Share dialogs (`directoryPrincipals`): principals whose login, address or display name contain `search`, `limit`
   * (at most 500) at a time, in the server's order. `next` is a single-use cursor on the search in progress: each page
   * reads one RFC 2696 page past the last (a server without paged results answers everything at once, kept for the
   * next pages). LDAP principals have no tenant, and are individuals or groups.
   */
  async search(query: PrincipalQuery, signal?: Cancellable): Promise<{ items: Principal[]; next: string | null }> {
    if (query.tenant || (query.kind && query.kind !== 'individual' && query.kind !== 'group')) {
      return { items: [], next: null }
    }
    const limit = Math.min(Math.max(query.limit ?? 100, 1), MAX_SEARCH_PAGE)
    const walk = query.after === undefined ? await this.#startWalk(query, limit, signal) : this.#resume(query.after)
    try {
      const page: Entry[] = []
      for (let entry = await this.#nextEntry(walk, signal); entry; entry = await this.#nextEntry(walk, signal)) {
        if (page.length === limit) {
          walk.at--
          break
        }
        page.push(entry)
      }
      // one service connection: a page of 500 would otherwise put about a thousand searches on it at once
      const gate = new Gate(HYDRATION_SEARCHES)
      const items = await Promise.all(
        page.map((entry) =>
          this.#cached(`principal:${this.#idOf(entry)}`, () => this.#toPrincipal(entry, signal, gate)),
        ),
      )
      return { items, next: walk.at < walk.entries.length || !walk.ended ? this.#keep(walk) : null }
    } catch (err) {
      this.#endWalk(walk, true)
      throw err
    }
  }

  async #startWalk(query: PrincipalQuery, limit: number, signal?: Cancellable): Promise<Walk> {
    const text = query.search?.trim()
    const a = this.#attrs
    const like = text
      ? `(|${[...a.name, ...a.emails, ...a.displayName].map((attr) => `(${attr}=*${escapeFilterValue(text)}*)`).join('')})`
      : ''
    const client = await this.#walkClient(signal)
    const pages = client.searchPaginated(this.#o.baseDn, {
      scope: 'sub',
      filter: `(&${this.#filters.principal}${like})`,
      attributes: this.#entryAttributes,
      derefAliases: 'never',
      paged: { pageSize: limit + 1 },
    })
    return { client, pages, pageSize: limit + 1, kind: query.kind, entries: [], at: 0, ended: false, usedAt: 0 }
  }

  /**
   * A pooled connection for a walk (at most `MAX_WALK_CONNECTIONS`): slapd keeps one paged search per connection, so
   * walks sharing one would end each other's cookies. With none free, this waits up to `WALK_WAIT_MS` for a walk to
   * end (its last page, `endSearch`, or its idle TTL).
   */
  async #walkClient(signal?: Cancellable): Promise<Client> {
    const deadline = this.#now() + WALK_WAIT_MS
    for (;;) {
      if (signal?.aborted) throw signal.reason
      const idle = this.#idleWalkClients.pop()
      if (idle) return idle
      if (this.#walkConnections < MAX_WALK_CONNECTIONS) {
        this.#walkConnections++
        try {
          return await this.#bound()
        } catch (err) {
          this.#walkConnections--
          this.#wakeWalk()
          throw unavailable(err)
        }
      }
      const now = this.#now()
      // the map is in last-use order: the first paused walk holding a connection has been idle longest
      let held: [string, Walk] | undefined
      for (const kept of this.#walks) {
        if (!kept[1].client) continue
        held = kept
        break
      }
      if (held && held[1].usedAt + WALK_TTL_MS <= now) {
        this.#walks.delete(held[0])
        this.#endWalk(held[1], true)
        continue
      }
      if (now >= deadline) {
        throw new DirectoryError(
          'DIRECTORY_UNAVAILABLE',
          `ldap: all ${MAX_WALK_CONNECTIONS} search connections stayed busy for ${WALK_WAIT_MS / 1000} s`,
        )
      }
      const until = Math.min(deadline, held ? held[1].usedAt + WALK_TTL_MS : deadline)
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.#walkWaiters.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, until - now)
        this.#walkWaiters.add(wake)
      })
    }
  }

  /** Ends a search before its last page (a caller that read what it needed), freeing its connection. */
  endSearch(cursor: string): void {
    const walk = this.#walks.get(cursor)
    if (!walk) return
    this.#walks.delete(cursor)
    this.#endWalk(walk, true)
  }

  /** Gives the walk's connection back (`reusable`) or closes it, and lets one waiting walk try again. */
  #endWalk(walk: Walk, reusable: boolean): void {
    const client = walk.client
    if (!client) return
    walk.client = undefined
    if (reusable) this.#idleWalkClients.push(client)
    else {
      this.#walkConnections--
      void release(client)
    }
    this.#wakeWalk()
  }

  #wakeWalk(): void {
    const [first] = this.#walkWaiters
    first?.()
  }

  /** The walk's next entry of its kind, reading the next server page when the last is used up; null at the end. */
  async #nextEntry(walk: Walk, signal?: Cancellable): Promise<Entry | null> {
    for (;;) {
      while (walk.at < walk.entries.length) {
        const entry = walk.entries[walk.at++] as Entry
        if (!walk.kind || (this.#memberDns(entry).length > 0 ? 'group' : 'individual') === walk.kind) return entry
      }
      if (walk.ended) return null
      if (signal?.aborted) throw signal.reason
      let next: IteratorResult<SearchResult>
      try {
        next = await walk.pages.next()
      } catch (err) {
        // a server's refusal leaves the connection usable; a transport failure does not
        this.#endWalk(walk, resultCode(err) !== null)
        throw unavailable(err)
      }
      // more than a page: the server ignored paged results and answered the whole search
      if (next.done || next.value.searchEntries.length > walk.pageSize) {
        walk.ended = true
        this.#endWalk(walk, true)
      }
      if (!next.done) {
        walk.entries = next.value.searchEntries
        walk.at = 0
      }
    }
  }

  #keep(walk: Walk): string {
    const cursor = randomBytes(18).toString('base64url')
    walk.usedAt = this.#now()
    if (this.#walks.size >= MAX_WALKS) {
      const [oldest, dropped] = this.#walks.entries().next().value as [string, Walk]
      this.#walks.delete(oldest)
      this.#endWalk(dropped, true)
    }
    this.#walks.set(cursor, walk)
    return cursor
  }

  #resume(cursor: string): Walk {
    const walk = this.#walks.get(cursor)
    this.#walks.delete(cursor)
    if (walk && walk.usedAt + WALK_TTL_MS <= this.#now()) this.#endWalk(walk, true)
    if (!walk || walk.usedAt + WALK_TTL_MS <= this.#now()) {
      throw new DirectoryError('DIRECTORY_INVALID', 'ldap: unknown or expired search cursor; start the search again')
    }
    return walk
  }

  async alias(): Promise<readonly string[] | null> {
    return null
  }

  resolveAddress(address: string, signal?: Cancellable): Promise<AddressResolution> {
    return resolveAddress(this, address, { separators: this.#o.separators ?? '+' }, signal)
  }

  separators(domain: string, signal?: Cancellable): Promise<string | null> {
    return domainSeparators(this, domain, { separators: this.#o.separators ?? '+' }, signal)
  }

  async firstDomain(): Promise<DomainName | null> {
    return (this.#domains.keys().next().value ?? null) as DomainName | null
  }

  async domain(name: string, signal?: Cancellable): Promise<DomainInfo | null> {
    const key = name.trim().toLowerCase().replace(/\.$/, '')
    const domain = this.#domains.get(key)
    if (!domain) return null
    const catchAll = domain.catchAll ? (await this.lookup(domain.catchAll, signal))?.id : undefined
    return { name: key as DomainName, tenant: null, kind: 'local', ...(catchAll ? { catchAll } : {}) }
  }

  async verifyPassword(principal: PrincipalId, password: string, signal?: Cancellable): Promise<PasswordCheck> {
    // RFC 4513 §5.1.2: a simple bind with an empty password is an unauthenticated bind, which succeeds.
    if (!password) return { ok: false }
    const entry = await this.#entryById(principal, signal)
    if (!entry || this.#memberDns(entry).length) return { ok: false }
    return (await this.#bindAs(entry.dn, password, signal)) ? { ok: true, credential: 'password' } : { ok: false }
  }

  /** A fresh connection bound as `dn`: true on success, false for invalidCredentials. */
  async #bindAs(dn: string, password: string, signal?: Cancellable): Promise<boolean> {
    if (signal?.aborted) throw signal.reason
    const client = await this.#connect().catch((err) => {
      throw unavailable(err)
    })
    try {
      await client.bind(dn, password)
    } catch (err) {
      await release(client)
      if (resultCode(err) === INVALID_CREDENTIALS) return false
      throw unavailable(err)
    }
    await release(client)
    return true
  }

  /**
   * An unusable login does the LDAP work a known one does after its user search: the searches of `#toPrincipal` and
   * `#entryById` (cached per login, as theirs are), then a bind on a fresh connection, all for an entry that does not
   * exist. The server answers invalidCredentials for a DN it does not hold (RFC 4513 §6.3.1).
   */
  async decoyPassword(login: string, password: string, signal?: Cancellable): Promise<void> {
    const dn = `cn=${this.#decoyName},${this.#o.baseDn}`
    const key = normalizeLogin(login)
    await this.#cached(`decoy:${key}`, async () => {
      const disabledFilter = this.#filters.disabled
      await Promise.all([
        disabledFilter ? this.#search(dn, 'base', disabledFilter, ['1.1'], signal) : null,
        this.#search(this.#o.baseDn, 'sub', fill(this.#filters.group, 'dn', dn), this.#idAttributes, signal),
      ])
    })
    if (!password) return
    await this.#cached(`decoy-entry:${key}`, async () => {
      const id = this.#attrs.id
      if (!id) return this.#search(dn, 'base', this.#filters.principal, this.#entryAttributes, signal)
      const filter = `(&${this.#filters.principal}(${id}=${escapeFilterValue(this.#decoyName)}))`
      return this.#search(this.#o.baseDn, 'sub', filter, this.#entryAttributes, signal)
    })
    await this.#bindAs(dn, password, signal)
  }

  async close(): Promise<void> {
    const client = this.#client ?? (await this.#binding?.then((c) => c, noop))
    this.#client = undefined
    this.#cache.clear()
    for (const walk of this.#walks.values()) this.#endWalk(walk, true)
    this.#walks.clear()
    await Promise.all(this.#idleWalkClients.splice(0).map(release))
    await release(client)
  }
}

export function createLdapDirectory(options: LdapDirectoryOptions): DirectoryBackend & { close(): Promise<void> } {
  return new LdapDirectory(options)
}
