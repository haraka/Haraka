import type { Principal } from './directory.ts'
import type { View } from './routes.ts'

export interface Access {
  /** The `operator` role: every section. */
  readonly operator: boolean
  /** The `tenant-admin` role: its tenant's domains (read), accounts, groups and aliases. */
  readonly tenantAdmin: boolean
  readonly tenant: string | null
}

export function accessOf(p: Pick<Principal, 'roles' | 'tenant'>): Access {
  const roles = p.roles ?? []
  const operator = roles.includes('operator')
  return { operator, tenantAdmin: !operator && roles.includes('tenant-admin') && p.tenant !== null, tenant: p.tenant }
}

export interface Section {
  readonly view: View
  readonly label: string
}

const OPERATOR: readonly Section[] = [
  { view: 'dashboard', label: 'Dashboard' },
  { view: 'domains', label: 'Domains' },
  { view: 'accounts', label: 'Accounts' },
  { view: 'groups', label: 'Groups & lists' },
  { view: 'aliases', label: 'Aliases' },
  { view: 'tenants', label: 'Tenants' },
  { view: 'queue', label: 'Queue' },
  { view: 'bulk', label: 'Bulk queue' },
  { view: 'egress', label: 'Egress IPs' },
  { view: 'shaping', label: 'Shaping' },
  { view: 'bans', label: 'Bans' },
  { view: 'certificates', label: 'Certificates' },
  { view: 'retention', label: 'Retention' },
  { view: 'suppression', label: 'Suppression' },
]

const TENANT: ReadonlySet<View> = new Set(['domains', 'accounts', 'groups', 'aliases'])

const SELF: Section = { view: 'me', label: 'My account' }

/** The navigation for these roles; plain users get self-service only. */
export function sections(a: Access): Section[] {
  if (a.operator) return [...OPERATOR, SELF]
  if (a.tenantAdmin) return [...OPERATOR.filter((s) => TENANT.has(s.view)), SELF]
  return [SELF]
}

export const allowed = (view: View, a: Access): boolean => sections(a).some((s) => s.view === view)

export function home(a: Access): View {
  return (sections(a)[0] as Section).view
}

/** What a tenant admin may change: no new domains, no DKIM or certificates (docs/reference/onboard-api.md). */
export const canManageDomains = (a: Access): boolean => a.operator
