import type { AccountId, PrincipalId } from 'haraka/core'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  DEFAULT_GROUPWARE_DEFAULTS,
  groupwareSharingDriver,
  type PrincipalResolver,
  type SharingPrincipal,
  type SharingService,
  type StoreService,
} from 'haraka-suite/store'
import type { JmapPrincipal } from './protocol.ts'

/** The sharing principal id of a JMAP user: the directory's, else one made from its account. */
export const principalIdOf = (p: JmapPrincipal): PrincipalId => p.principalId ?? (`jmap:${p.accountId}` as PrincipalId)

/** A directory of the JMAP users made known to it: one tenant, individuals only, no groups. */
export interface UsersDirectory {
  readonly principals: PrincipalResolver
  register(p: JmapPrincipal): void
}

export function usersDirectory(): UsersDirectory {
  const users = new Map<PrincipalId, SharingPrincipal>()
  return {
    principals: {
      principal: async (id) => users.get(id) ?? null,
      byAccount: async (account) => [...users.values()].find((p) => p.account === account) ?? null,
      lookup: async (name) => {
        const lower = name.toLowerCase()
        return (
          [...users.values()].find((p) => p.name.toLowerCase() === lower || p.emails.some((e) => e === lower)) ?? null
        )
      },
      groupsOf: async () => [],
      search: async (q) => {
        const text = q.text?.toLowerCase() ?? ''
        const all = [...users.values()]
          .filter((p) => !text || p.name.toLowerCase().includes(text) || p.emails.some((e) => e.includes(text)))
          .filter((p) => q.after === undefined || p.id > q.after)
          .sort((a, b) => (a.id < b.id ? -1 : 1))
        const items = all.slice(0, q.limit)
        return { items, next: all.length > q.limit ? (items.at(-1)?.id ?? null) : null }
      },
    },
    register(p) {
      const id = principalIdOf(p)
      if (users.has(id)) return
      users.set(id, {
        id,
        kind: 'individual',
        name: p.username,
        displayName: p.name,
        emails: p.emails.filter((e) => !e.startsWith('*@')).map((e) => e.toLowerCase()),
        account: p.accountId as AccountId,
        tenant: null,
        disabled: false,
      })
    },
  }
}

export interface StandaloneSharing extends UsersDirectory {
  readonly sharing: SharingService
  close(): Promise<void>
}

/**
 * A `SharingService` for a mail-only JMAP server built without the store service's one (the JMAP-TestSuite server,
 * embedders of `createJmapServer`): its directory is the users the authenticator returned (`usersDirectory`) and its
 * sharing rows live in memory. Every account is still opened through the sharing views.
 */
export function standaloneSharing(store: StoreService): StandaloneSharing {
  const directory = usersDirectory()
  const notifier = createInProcessNotifier()
  const gwDriver = createMemoryGroupwareDriver()
  const gw = createGroupwareService({ driver: gwDriver, notifier })
  const sharing = createSharingService({
    store,
    groupware: gw,
    principals: directory.principals,
    notifier,
    driver: groupwareSharingDriver({
      groupware: gwDriver,
      index: createMemoryShareIndex(),
      defaults: DEFAULT_GROUPWARE_DEFAULTS,
    }),
  })
  return {
    ...directory,
    sharing,
    async close() {
      await gw.close()
      await notifier.close()
    },
  }
}
