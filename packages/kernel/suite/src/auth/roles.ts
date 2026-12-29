import type { Cancellable, DomainName, TenantId } from 'haraka/core'
import type { AliasInfo, DirectoryAdmin, DirectoryBackend, DomainInfo, Principal, PrincipalRole } from 'haraka/sasl'
import { domainKey } from './directory/resolve.ts'

/**
 * The mailbox names every local domain gets as aliases of its admin: RFC 5321 §4.5.1 requires `postmaster`, RFC 2142
 * reserves `abuse` for reports about a domain's users. They are made when the domain is created, and by `haraka roles
 * ensure`, never otherwise: they are ordinary aliases, and an admin who deletes or repoints one is not undone.
 */
export const ROLE_MAILBOXES = ['postmaster', 'abuse'] as const
export type RoleMailbox = (typeof ROLE_MAILBOXES)[number]

const roleAddress = (mailbox: RoleMailbox, domain: string) => `${mailbox}@${domain}`

/** A principal's first address: its primary one, else a login name that is an address. */
const addressOf = (p: Principal): string | null => p.emails[0] ?? (p.name.includes('@') ? p.name : null)

/** The first enabled principal with `role` that has an address, in the directory's listing order. */
async function firstWithRole(
  admin: DirectoryAdmin,
  role: PrincipalRole,
  tenant: TenantId | null | undefined,
  signal?: Cancellable,
): Promise<string | null> {
  let after: string | undefined
  do {
    const page = await admin.listPrincipals({ tenant, limit: 1000, ...(after ? { after } : {}) }, signal)
    for (const p of page.items) {
      if (p.disabled || !p.roles?.includes(role)) continue
      const address = addressOf(p)
      if (address) return address
    }
    after = page.next ?? undefined
  } while (after)
  return null
}

/**
 * Where a domain's role addresses point: the first `tenant-admin` of its tenant, else the first `operator`; null
 * when nobody has an address.
 */
export async function roleTarget(
  admin: DirectoryAdmin,
  domain: DomainInfo,
  signal?: Cancellable,
): Promise<string | null> {
  if (domain.tenant !== null) {
    const adminAddress = await firstWithRole(admin, 'tenant-admin', domain.tenant, signal)
    if (adminAddress) return adminAddress
  }
  return firstWithRole(admin, 'operator', undefined, signal)
}

/** Whether mail for `address` has a destination already (an account's or a list's address, an alias, a catch-all). */
async function taken(directory: DirectoryBackend, address: string, signal?: Cancellable): Promise<boolean> {
  return (await directory.resolveAddress(address, signal)).type !== 'unknown'
}

/** The role mailboxes of `domain` whose address has no destination yet. */
async function missingMailboxes(
  directory: DirectoryBackend,
  domain: DomainInfo,
  signal?: Cancellable,
): Promise<RoleMailbox[]> {
  const missing: RoleMailbox[] = []
  for (const mailbox of ROLE_MAILBOXES)
    if (!(await taken(directory, roleAddress(mailbox, domain.name), signal))) missing.push(mailbox)
  return missing
}

async function add(
  admin: DirectoryAdmin,
  domain: DomainInfo,
  mailboxes: readonly RoleMailbox[],
  target: string,
  signal?: Cancellable,
): Promise<AliasInfo[]> {
  const created: AliasInfo[] = []
  for (const mailbox of mailboxes) {
    const alias: AliasInfo = { address: roleAddress(mailbox, domain.name), targets: [target], tenant: domain.tenant }
    await admin.upsertAlias(alias, signal)
    created.push(alias)
  }
  return created
}

export interface RoleAddressesAdded {
  /** The aliases created. */
  readonly created: readonly AliasInfo[]
  /** A role address is still missing: nobody has an address to point it at. */
  readonly noAdmin: boolean
}

const NONE: RoleAddressesAdded = { created: [], noAdmin: false }

/**
 * Adds the role addresses `domain` lacks, as aliases of `target` (default: `roleTarget`). An address that already
 * has a destination is left as it is. A directory without write access adds none.
 */
export async function addRoleAliases(
  directory: DirectoryBackend,
  domain: DomainInfo,
  options: { readonly target?: string | null; readonly signal?: Cancellable } = {},
): Promise<RoleAddressesAdded> {
  const admin = directory.admin
  if (!admin) return NONE
  const missing = await missingMailboxes(directory, domain, options.signal)
  if (!missing.length) return NONE
  const target = options.target === undefined ? await roleTarget(admin, domain, options.signal) : options.target
  if (!target) return { created: [], noAdmin: true }
  return { created: await add(admin, domain, missing, target, options.signal), noAdmin: false }
}

export interface RoleAddressesReport {
  readonly created: readonly AliasInfo[]
  /** The local domains that still lack a role address: nobody has an address to point it at. */
  readonly noAdmin: readonly DomainName[]
  /** The local domains checked. */
  readonly domains: number
}

/**
 * `haraka roles ensure`: the role addresses every local domain lacks, as `addRoleAliases` makes them. Null when the
 * directory is read-only (LDAP): its role addresses are managed there.
 */
export async function ensureRoleAddresses(
  directory: DirectoryBackend,
  signal?: Cancellable,
): Promise<RoleAddressesReport | null> {
  const admin = directory.admin
  if (!admin) return null
  const created: AliasInfo[] = []
  const noAdmin: DomainName[] = []
  const targets = new Map<TenantId | null, Promise<string | null>>()
  const local = (await admin.listDomains({}, signal)).filter((d) => d.kind === 'local')
  for (const domain of local) {
    const missing = await missingMailboxes(directory, domain, signal)
    if (!missing.length) continue
    // the domains of a tenant share their admins: looked up once
    if (!targets.has(domain.tenant)) targets.set(domain.tenant, roleTarget(admin, domain, signal))
    const target = await (targets.get(domain.tenant) as Promise<string | null>)
    if (target) created.push(...(await add(admin, domain, missing, target, signal)))
    else noAdmin.push(domain.name)
  }
  return { created, noAdmin, domains: local.length }
}

/**
 * Deletes a domain with the role addresses that came with it. The directory refuses a domain while an address uses
 * it, so they go first, and come back when accounts or other aliases keep the domain.
 */
export async function deleteDomainWithRoleAliases(
  admin: DirectoryAdmin,
  name: DomainName,
  signal?: Cancellable,
): Promise<void> {
  const key = domainKey(name)
  const aliases = await admin.listAliases({ domain: key }, signal)
  const role = ROLE_MAILBOXES.flatMap((mailbox) => aliases.filter((a) => a.address === roleAddress(mailbox, key)))
  if (!role.length) return admin.deleteDomain(name, signal)
  for (const a of role) await admin.deleteAlias(a.address, signal)
  try {
    await admin.deleteDomain(name, signal)
  } catch (err) {
    for (const a of role) await admin.upsertAlias(a, signal)
    throw err
  }
}
