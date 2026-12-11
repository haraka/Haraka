import type { AccountId, PrincipalId, TenantId } from 'haraka/core'
import type { PrincipalResolver, SharingPrincipal } from 'haraka-suite/store'

/** A principal of the fixture directory, with the group memberships `groupsOf` walks. */
export interface FixturePrincipal extends SharingPrincipal {
  readonly memberOf?: readonly PrincipalId[]
}

/** A `PrincipalResolver` over a list: the in-memory directory of the sharing kit. `lookup` takes names, addresses and `$group`. */
export function fixtureResolver(list: readonly FixturePrincipal[]): PrincipalResolver & {
  set(p: FixturePrincipal): void
  remove(id: PrincipalId): void
  /** While true, `groupsOf` fails as an unreachable LDAP server would. */
  down(on: boolean): void
} {
  const byId = new Map(list.map((p) => [p.id, p]))
  let down = false
  return {
    down: (on) => {
      down = on
    },
    set: (p) => void byId.set(p.id, p),
    remove: (id) => void byId.delete(id),
    async principal(id) {
      return byId.get(id) ?? null
    },
    async byAccount(account) {
      return [...byId.values()].find((p) => p.account === account) ?? null
    },
    async lookup(name) {
      const lower = name.toLowerCase()
      const group = lower.startsWith('$') ? lower.slice(1) : null
      return (
        [...byId.values()].find((p) =>
          group !== null
            ? p.kind === 'group' && p.name.toLowerCase() === group
            : p.name.toLowerCase() === lower || p.emails.some((e) => e.toLowerCase() === lower),
        ) ?? null
      )
    },
    async groupsOf(id) {
      if (down) throw new Error('directory down')
      const out = new Set<PrincipalId>()
      const walk = (p: PrincipalId, depth: number) => {
        for (const g of byId.get(p)?.memberOf ?? [])
          if (!out.has(g) && depth < 8) {
            out.add(g)
            walk(g, depth + 1)
          }
      }
      walk(id, 0)
      return [...out]
    },
    async search(q) {
      const text = q.text?.toLowerCase() ?? ''
      const all = [...byId.values()]
        .filter((p) => p.tenant === q.tenant && (!q.kinds || q.kinds.includes(p.kind)))
        .filter((p) => !text || p.name.includes(text) || p.emails.some((e) => e.includes(text)))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .filter((p) => q.after === undefined || p.id > q.after)
      const items = all.slice(0, q.limit)
      return { items, next: all.length > q.limit ? (items.at(-1)?.id ?? null) : null }
    },
  }
}

const T1 = 't1' as TenantId
const T2 = 't2' as TenantId

const person = (name: string, tenant: TenantId, memberOf: string[] = []): FixturePrincipal => ({
  id: `p-${name}` as PrincipalId,
  kind: 'individual',
  name,
  displayName: name[0]?.toUpperCase() + name.slice(1),
  emails: [`${name}@${tenant}.example`],
  account: name as AccountId,
  tenant,
  disabled: false,
  memberOf: memberOf.map((g) => `p-${g}` as PrincipalId),
})

/**
 * The cast of every sharing test: alice owns objects and erin her account (template rows), bob is the grantee (in
 * `team`, which is in `staff`), carol a colleague, dave in another tenant, support a shared account, ops an operator,
 * ta a tenant admin.
 */
export const CAST = {
  alice: person('alice', T1),
  bob: person('bob', T1, ['team']),
  carol: person('carol', T1),
  erin: { ...person('erin', T1), displayName: undefined },
  /** frank and gina have no store account until something creates one. */
  frank: person('frank', T1),
  gina: person('gina', T1),
  dave: person('dave', T2),
  team: {
    id: 'p-team' as PrincipalId,
    kind: 'group',
    name: 'team',
    emails: [],
    account: null,
    tenant: T1,
    disabled: false,
    memberOf: ['p-staff' as PrincipalId],
  },
  staff: {
    id: 'p-staff' as PrincipalId,
    kind: 'group',
    name: 'staff',
    emails: [],
    account: null,
    tenant: T1,
    disabled: false,
  },
  outsiders: {
    id: 'p-outsiders' as PrincipalId,
    kind: 'group',
    name: 'outsiders',
    emails: [],
    account: null,
    tenant: T2,
    disabled: false,
  },
  support: {
    id: 'p-support' as PrincipalId,
    kind: 'shared',
    name: 'support',
    emails: ['support@t1.example'],
    account: 'support' as AccountId,
    tenant: T1,
    disabled: false,
  },
  list: {
    id: 'p-list' as PrincipalId,
    kind: 'list',
    name: 'all',
    emails: ['all@t1.example'],
    account: null,
    tenant: T1,
    disabled: false,
  },
  gone: { ...person('gone', T1), disabled: true },
  ops: { ...person('ops', T1), account: null, emails: [], roles: ['operator'] },
  ta: { ...person('ta', T1), account: null, roles: ['tenant-admin'] },
  ta2: { ...person('ta2', T2), account: null, roles: ['tenant-admin'] },
} as const satisfies Record<string, FixturePrincipal>
