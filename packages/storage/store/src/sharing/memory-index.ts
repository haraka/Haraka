import type { AccountId, Grantee, PrincipalId } from '@haraka/core'
import type { ShareIndexDriver, ShareIndexEntry } from './contract.ts'

/** The share index in a map: the memory driver's, and the reference for the SQL ones. */
export function createMemoryShareIndex(): ShareIndexDriver {
  let rows: ShareIndexEntry[] = []
  const subscribed = new Map<PrincipalId, Map<AccountId, number>>()
  return {
    async find(grantees, tenant) {
      return rows.filter((r) => grantees.includes(r.grantee) && (r.grantee !== 'anyone' || r.tenant === tenant))
    },
    async replace(account, kind, object, next) {
      rows = [
        ...rows.filter((r) => !(r.account === account && r.kind === kind && r.object === object)),
        ...next.map((r) => ({ ...r, account, kind, object })),
      ]
    },
    async entriesOf(account) {
      return rows.filter((r) => r.account === account)
    },
    async removeAccount(account) {
      rows = rows.filter((r) => r.account !== account)
      for (const counts of subscribed.values()) counts.delete(account)
    },
    async removeGrantee(grantee: Grantee) {
      rows = rows.filter((r) => r.grantee !== grantee)
      subscribed.delete(grantee as PrincipalId)
    },
    async setSubscribed(principal, account, count) {
      const counts = subscribed.get(principal) ?? new Map<AccountId, number>()
      subscribed.set(principal, counts)
      if (count > 0) counts.set(account, count)
      else counts.delete(account)
    },
    async subscribedAccounts(principal) {
      return [...(subscribed.get(principal)?.keys() ?? [])]
    },
    async close() {},
  }
}
