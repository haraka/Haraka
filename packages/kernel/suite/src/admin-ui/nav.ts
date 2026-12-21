import type { Principal } from './directory.ts'
import { formatRoute, type View } from './routes.ts'
import type { TodoCounts } from './todo.ts'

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

type PendingArea = 'lists' | 'dns' | 'certificates' | 'blocklists' | 'password'

/** Which counts of `GET /api/v1/todo` a section's link shows, summed, as a red badge. */
const PENDING: Readonly<Partial<Record<View, readonly PendingArea[]>>> = {
  groups: ['lists'],
  domains: ['dns', 'blocklists'],
  certificates: ['certificates'],
  me: ['password'],
}

/** What the held-post count says, on the navigation's badge and on a list's row. */
export const heldPostsLabel = (n: number): string => `${n} held post${n === 1 ? '' : 's'} to decide`

const PENDING_LABEL: Readonly<Record<PendingArea, (n: number) => string>> = {
  lists: heldPostsLabel,
  dns: (n) => `${n} ${n === 1 ? 'domain' : 'domains'} with DNS problems`,
  certificates: (n) => `${n} failed certificate order${n === 1 ? '' : 's'}`,
  blocklists: (n) =>
    n === 1
      ? '1 listing of a sending address on a DNS blocklist'
      : `${n} listings of sending addresses on DNS blocklists`,
  password: () => 'Change the generated admin password',
}

/** What waits in a section: its count, and what it counts for screen readers and the tooltip; null for none. */
export function pendingBadge(view: View, todo: TodoCounts): { readonly count: number; readonly label: string } | null {
  const areas = (PENDING[view] ?? []).filter((a) => todo[a] > 0)
  if (areas.length === 0) return null
  return {
    count: areas.reduce((n, a) => n + todo[a], 0),
    label: areas.map((a) => PENDING_LABEL[a](todo[a])).join(', '),
  }
}

/** Where each to-do count other than the held posts is dealt with. */
const PLACE: Readonly<Record<Exclude<PendingArea, 'lists'>, View>> = {
  dns: 'domains',
  blocklists: 'domains',
  certificates: 'certificates',
  password: 'me',
}

/** A row of the dashboard's banner; `href` is null where no section deals with it (an install step, not a setting). */
export interface AttentionRow {
  readonly label: string
  readonly href: string | null
  /** What the count is about, under the label. */
  readonly detail?: string
}

/**
 * The dashboard's banner, from the counts the navigation's badges show: a row for each list with held posts, opening
 * its moderation queue, then one for each other count, then the pages that ask for video calls no provider serves.
 */
export function attention(todo: TodoCounts): AttentionRow[] {
  const lists = todo.heldLists.map((l) => ({
    label: `${l.address}: ${l.held} held for moderation`,
    href: formatRoute({ view: 'groups', id: l.list, sub: 'held' }),
  }))
  const others = (Object.keys(PLACE) as (keyof typeof PLACE)[])
    .filter((a) => todo[a] > 0)
    .map((a) => ({ label: PENDING_LABEL[a](todo[a]), href: formatRoute({ view: PLACE[a] }) }))
  const video = todo.videoPages ?? []
  const asking =
    video.length === 0
      ? []
      : [
          {
            label:
              video.length === 1
                ? '1 booking page asks for video calls but no video provider is loaded'
                : `${video.length} booking pages ask for video calls but no video provider is loaded`,
            href: null,
            detail: video.map((p) => `${p.slug} (${p.owner})`).join(', '),
          },
        ]
  const failing =
    (todo.storage ?? 0) > 0 ? [{ label: 'Storage cleanup is failing', href: null, detail: 'See Storage below.' }] : []
  return [...lists, ...others, ...failing, ...asking]
}
