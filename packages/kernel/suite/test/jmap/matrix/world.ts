import { type DirectoryAdmin, type DirectoryBackend, directoryServiceRef, type Principal } from '#auth'
import {
  type AccountId,
  clockServiceRef,
  type DomainName,
  type LogRecord,
  type PrincipalId,
  type TenantId,
} from 'haraka/core'
import { queueStoreRef } from 'haraka/queue'
import { sharingServiceRef, type SharingService, storeServiceRef, type StoreService } from '#store'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { type JmapServer, jmapServerRef } from '../../../src/jmap/index.ts'
import { memoryQueue } from '../support.ts'

export const T1 = 't1' as TenantId
export const T2 = 't2' as TenantId

/** A directory the test grows: owners are made per case, so no grant of one case reaches the next. */
export interface MatrixDirectory extends DirectoryBackend {
  add(p: Principal): Principal
}

export function matrixDirectory(initial: readonly Principal[]): MatrixDirectory {
  const byId = new Map<PrincipalId, Principal>(initial.map((p) => [p.id, p]))
  const find = (login: string) => {
    const lower = login.toLowerCase()
    return (
      byId.get(login as PrincipalId) ??
      [...byId.values()].find((p) => p.name.toLowerCase() === lower || p.emails.some((e) => e === lower)) ??
      null
    )
  }
  const admin = {
    async listPrincipals(q: { tenant?: TenantId | null; search?: string; limit?: number; after?: string }) {
      const all = [...byId.values()]
        .filter((p) => q.tenant === undefined || p.tenant === q.tenant)
        .filter((p) => !q.search || p.name.includes(q.search) || p.emails.some((e) => e.includes(q.search as string)))
        .filter((p) => q.after === undefined || p.id > q.after)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
      const limit = q.limit ?? 100
      const items = all.slice(0, limit)
      return { items, next: all.length > limit ? (items.at(-1)?.id ?? null) : null }
    },
  } as Pick<DirectoryAdmin, 'listPrincipals'> as DirectoryAdmin
  return {
    name: 'matrix',
    capabilities: { write: false, scram: false, appPasswords: false, groups: true },
    add(p) {
      byId.set(p.id, p)
      return p
    },
    principal: async (id) => byId.get(id) ?? null,
    lookup: async (login) => find(login),
    principalByAccount: async (account) => [...byId.values()].find((p) => p.account === account) ?? null,
    async resolveAddress(address) {
      const p = find(address)
      return p?.account ? { type: 'principal', principal: p, detail: null } : { type: 'unknown' }
    },
    domain: async (name) => ({ name: name as DomainName, tenant: null, kind: 'local' }),
    verifyPassword: async (id, password) => ({ ok: password === passwordOf(id) }),
    admin,
  }
}

export const passwordOf = (id: string) => `pw-${id}`

export const person = (name: string, tenant: TenantId, memberOf: readonly string[] = []): Principal => ({
  id: `p-${name}` as PrincipalId,
  kind: 'individual',
  name,
  displayName: name[0]?.toUpperCase() + name.slice(1),
  emails: [`${name}@${tenant}.example`],
  account: `a-${name}` as AccountId,
  tenant,
  disabled: false,
  memberOf: memberOf.map((g) => `p-${g}` as PrincipalId),
})

const group = (name: string, tenant: TenantId, memberOf: readonly string[] = []): Principal => ({
  id: `p-${name}` as PrincipalId,
  kind: 'group',
  name,
  emails: [],
  account: null,
  tenant,
  disabled: false,
  memberOf: memberOf.map((g) => `p-${g}` as PrincipalId),
})

/** bob is the grantee (in `team`, which is in `staff`), carol a colleague, dave in another tenant. */
export const CAST = {
  bob: person('bob', T1, ['team']),
  carol: person('carol', T1),
  dave: person('dave', T2),
  team: group('team', T1, ['staff']),
  staff: group('staff', T1),
} as const

export interface MatrixWorld {
  readonly server: Server
  readonly url: string
  readonly directory: MatrixDirectory
  readonly sharing: SharingService
  readonly store: StoreService
  readonly jmap: JmapServer
  readonly queue: ReturnType<typeof memoryQueue>
  readonly logs: LogRecord[]
  /** The server's clock: from 2026-01-01 at real speed, so the cases' 2026 events stay inside the index window. */
  now(): number
  /** Moves the server's clock forward; what was indexed before keeps its index window around the old now. */
  advance(ms: number): void
  /** One JMAP request as `who` (HTTP Basic against the directory); the method responses. */
  call(
    who: Principal,
    calls: readonly (readonly [string, Record<string, unknown>, string])[],
    using?: readonly string[],
  ): Promise<Json[]>
  fetch(who: Principal, path: string): Promise<Response>
  close(): Promise<void>
}

// biome-ignore lint/suspicious/noExplicitAny: the tests walk JMAP JSON freely
export type Json = any

export const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:submission',
  'urn:ietf:params:jmap:mdn',
  'urn:ietf:params:jmap:vacationresponse',
  'urn:ietf:params:jmap:contacts',
  'urn:ietf:params:jmap:calendars',
  'urn:ietf:params:jmap:principals',
  'urn:ietf:params:jmap:principals:availability',
  'urn:ietf:params:jmap:blob',
  'urn:ietf:params:jmap:filenode',
  'https://harakamail.com/jmap/delegation',
]

/**
 * The whole server (`createServer`: the store service with its sharing service, `haraka-suite/jmap`), on an ephemeral
 * port, with the matrix directory and a memory queue. `store.ini [sharing]` lets users name `anyone` (the matrix
 * grants it) and gives no free/busy by default (the availability row grants it).
 */
export async function matrixWorld(): Promise<MatrixWorld> {
  const directory = matrixDirectory(Object.values(CAST))
  const queue = memoryQueue()
  const logs: LogRecord[] = []
  const started = performance.now()
  let offset = 0
  const now = () => Date.UTC(2026, 0, 1) + (performance.now() - started) + offset
  const server = await createServer({
    config: {
      services: ['store', 'jmap'],
      store: {
        main: { driver: 'memory', blob: 'memory', search: 'none' },
        sharing: { users_may_share_with_anyone: 'true', freebusy: 'none' },
      },
      smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' }, main: { host_list: 'example.com' } },
      http: { main: { host: '127.0.0.1', port: 0 } },
      me: 'mx.test',
    },
    log: { sinks: [{ format: 'json', write: (r) => void logs.push(r) }], level: 'warn' },
    services: [
      { ref: directoryServiceRef, impl: directory },
      { ref: queueStoreRef, impl: queue },
      { ref: clockServiceRef, impl: { now, monotonic: () => performance.now() } },
    ],
  })
  await server.listen()
  const url = `http://127.0.0.1:${server.http?.port}`
  const auth = (who: Principal) => `Basic ${Buffer.from(`${who.name}:${passwordOf(who.id)}`).toString('base64')}`
  return {
    server,
    url,
    directory,
    queue,
    logs,
    now,
    advance(ms) {
      offset += ms
    },
    sharing: server.services.get(sharingServiceRef),
    store: server.services.get(storeServiceRef),
    jmap: server.services.get(jmapServerRef),
    async call(who, calls, using = USING) {
      const res = await fetch(`${url}/jmap/api`, {
        method: 'POST',
        headers: { authorization: auth(who), 'content-type': 'application/json' },
        body: JSON.stringify({ using, methodCalls: calls }),
      })
      if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
      return ((await res.json()) as { methodResponses: Json[] }).methodResponses
    },
    fetch: (who, path) => fetch(`${url}${path}`, { headers: { authorization: auth(who) } }),
    close: () => server.close(),
  }
}
