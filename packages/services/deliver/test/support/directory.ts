import type { AddressResolution, DirectoryBackend, DomainInfo, Principal, Quota } from '@haraka/auth'
import { type AccountId, type DomainName, HarakaError, type PrincipalId } from '@haraka/core'

export interface DirectoryFixture {
  readonly principals?: readonly (Omit<Partial<Principal>, 'id' | 'members'> & {
    readonly name: string
    readonly emails: readonly string[]
    readonly id?: string
    readonly members?: readonly string[]
  })[]
  readonly aliases?: Readonly<Record<string, readonly string[]>>
  /** List address → member addresses; the list principal is made up. */
  readonly lists?: Readonly<Record<string, readonly string[]>>
  readonly forwards?: Readonly<Record<string, { readonly targets: readonly string[]; readonly keepCopy: boolean }>>
  readonly domains?: readonly (Omit<Partial<DomainInfo>, 'name' | 'aliasOf' | 'catchAll'> & {
    readonly name: string
    readonly aliasOf?: string
    readonly catchAll?: string
  })[]
}

export interface MemoryDirectory extends DirectoryBackend {
  /** Addresses whose lookup throws a temporary error (the directory is down for them). */
  readonly failing: Set<string>
  /** Every address `resolveAddress` was asked for, in order. */
  readonly asked: string[]
}

/** An in-memory DirectoryBackend: principals by email, aliases, lists, forwards and domains. */
export function memoryDirectory(f: DirectoryFixture): MemoryDirectory {
  const principals = new Map<PrincipalId, Principal>()
  const byEmail = new Map<string, Principal>()
  for (const p of f.principals ?? []) {
    const id = (p.id ?? p.name) as PrincipalId
    const { members, ...rest } = p
    const full: Principal = {
      kind: 'individual',
      tenant: null,
      disabled: false,
      ...rest,
      ...(members && { members: members as readonly PrincipalId[] }),
      id,
      account: p.account === undefined ? (id as string as AccountId) : p.account,
    }
    principals.set(id, full)
    for (const e of p.emails) byEmail.set(e.toLowerCase(), full)
  }
  const domains = new Map<string, DomainInfo>(
    (f.domains ?? []).map((d) => [
      d.name,
      { tenant: null, kind: 'local', ...(d as Partial<DomainInfo>), name: d.name as DomainName },
    ]),
  )
  const lower = <T>(r: Readonly<Record<string, T>> | undefined) =>
    new Map(Object.entries(r ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
  const aliases = lower(f.aliases)
  const lists = lower(f.lists)
  const forwards = lower(f.forwards)
  const failing = new Set<string>()
  const asked: string[] = []
  return {
    name: 'memory',
    capabilities: { write: false, scram: false, appPasswords: false, groups: true },
    failing,
    asked,
    async principal(id) {
      return principals.get(id) ?? null
    },
    async lookup(login) {
      return byEmail.get(login.toLowerCase()) ?? principals.get(login as PrincipalId) ?? null
    },
    async resolveAddress(address): Promise<AddressResolution> {
      const key = address.toLowerCase()
      asked.push(key)
      if (failing.has(key)) throw new HarakaError('DIRECTORY_DOWN', 'directory unavailable', { temporary: true })
      const p = byEmail.get(key)
      if (p) return { type: 'principal', principal: p, detail: null }
      const alias = aliases.get(key)
      if (alias) return { type: 'alias', targets: alias }
      const list = lists.get(key)
      if (list) {
        const principal: Principal = {
          id: key as PrincipalId,
          kind: 'list',
          name: key,
          tenant: null,
          account: null,
          emails: [key],
          disabled: false,
        }
        return { type: 'list', list: principal, members: list, detail: null }
      }
      const fwd = forwards.get(key)
      if (fwd) return { type: 'forward', ...fwd }
      return { type: 'unknown' }
    },
    async domain(name) {
      return domains.get(name.toLowerCase()) ?? null
    },
    async verifyPassword() {
      return { ok: false }
    },
  }
}

export const quota = (storage: number | null, messages: number | null = null): Quota => ({
  storage,
  messages,
  mailboxes: null,
})
