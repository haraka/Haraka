import type { AccountId, Cancellable, PrincipalId } from 'haraka/core'
import type { PrincipalResolver, SharingPrincipal } from '#store'
import type { DirectoryBackend } from 'haraka/sasl'

/** Groups nest at most this deep. */
const MAX_DEPTH = 8

/** Answers nothing: the directory a server runs before (or without) its directory service. */
const EMPTY: DirectoryBackend = {
  name: 'none',
  capabilities: { write: false, scram: false, appPasswords: false, groups: false },
  principal: async () => null,
  lookup: async () => null,
  resolveAddress: async () => ({ type: 'unknown' }),
  domain: async () => null,
  verifyPassword: async () => ({ ok: false }),
}

/**
 * The directory as sharing reads it (docs/reference/sharing.md §2): principals by id, account and login or address,
 * `$name` for a group, transitive group memberships, and the tenant's principals for share dialogs. A function is
 * called on every lookup: the store is composed before the directory service exists.
 */
export function directoryPrincipals(
  source: DirectoryBackend | (() => DirectoryBackend | undefined),
): PrincipalResolver {
  const of = typeof source === 'function' ? () => source() ?? EMPTY : () => source
  const lister = (dir: DirectoryBackend) => {
    if (dir.admin) return dir.admin.listPrincipals.bind(dir.admin)
    return dir.search ? dir.search.bind(dir) : null
  }
  const lookup = async (name: string, signal?: Cancellable): Promise<SharingPrincipal | null> => {
    if (name.startsWith('$')) {
      const wanted = name.slice(1).toLowerCase()
      const dir = of()
      const group = await dir.lookup(wanted, signal)
      if (group?.kind === 'group') return group
      // directories whose login filter matches users only (LDAP) find groups by name through their search
      const page = await lister(dir)?.({ kind: 'group', search: wanted, limit: 50 }, signal)
      if (page?.next) dir.endSearch?.(page.next)
      return page?.items.find((p) => p.kind === 'group' && p.name.toLowerCase() === wanted) ?? null
    }
    const found = await of().lookup(name, signal)
    if (found) return found
    // an alias resolving to one principal names it
    const r = await of().resolveAddress(name, signal)
    return r.type === 'principal' ? r.principal : null
  }
  return {
    principal: (id, signal) => of().principal(id, signal),
    byAccount: async (account: AccountId, signal?: Cancellable) =>
      (await of().principalByAccount?.(account, signal)) ?? null,
    lookup,
    async groupsOf(id, signal) {
      const out = new Set<PrincipalId>()
      let level: readonly PrincipalId[] = [id]
      for (let depth = 0; depth < MAX_DEPTH && level.length; depth++) {
        const next: PrincipalId[] = []
        for (const p of level)
          for (const g of (await of().principal(p, signal))?.memberOf ?? [])
            if (!out.has(g) && g !== id) {
              out.add(g)
              next.push(g)
            }
        level = next
      }
      return [...out]
    },
    endSearch: (cursor) => of().endSearch?.(cursor),
    async search(q, signal) {
      const dir = of()
      const list = lister(dir)
      if (!list) return { items: [], next: null }
      const kind = q.kinds?.length === 1 ? q.kinds[0] : undefined
      const page = await list(
        {
          tenant: q.tenant,
          ...(kind ? { kind } : {}),
          ...(q.text ? { search: q.text } : {}),
          limit: q.limit,
          ...(q.after ? { after: q.after } : {}),
        },
        signal,
      )
      return { items: page.items.filter((p) => !q.kinds || q.kinds.includes(p.kind)), next: page.next }
    },
  }
}
