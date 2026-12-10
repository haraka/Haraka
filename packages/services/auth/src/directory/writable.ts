import type { Cancellable } from '@haraka/core'
import type { DirectoryAdmin, Principal } from '@haraka/sasl'

/**
 * Whether `admin` (the writable directory) holds `p`. A routed directory also returns its LDAP principals, which only
 * the LDAP server can delete: deleting one must not delete its store data first.
 */
export async function inWritableDirectory(admin: DirectoryAdmin, p: Principal, signal?: Cancellable): Promise<boolean> {
  let after: string | undefined
  do {
    const query = { tenant: p.tenant, kind: p.kind, search: p.name, limit: 1000, ...(after ? { after } : {}) }
    const page = await admin.listPrincipals(query, signal)
    if (page.items.some((item) => item.id === p.id)) return true
    after = page.next ?? undefined
  } while (after)
  return false
}
