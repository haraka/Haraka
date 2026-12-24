import type { Principal } from './directory.ts'
import { adminNav } from './nav.i18n.ts'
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

const OPERATOR_VIEWS: readonly View[] = [
  'dashboard',
  'domains',
  'accounts',
  'groups',
  'aliases',
  'tenants',
  'queue',
  'bulk',
  'egress',
  'shaping',
  'bans',
  'certificates',
  'retention',
  'suppression',
]

const LABELS = {
  dashboard: 'section.dashboard',
  domains: 'section.domains',
  accounts: 'section.accounts',
  groups: 'section.groups',
  aliases: 'section.aliases',
  tenants: 'section.tenants',
  queue: 'section.queue',
  bulk: 'section.bulk',
  egress: 'section.egress',
  shaping: 'section.shaping',
  bans: 'section.bans',
  certificates: 'section.certificates',
  retention: 'section.retention',
  suppression: 'section.suppression',
  me: 'section.me',
} as const satisfies Readonly<Record<View, keyof typeof adminNav.en>>

const section = (view: View): Section => ({ view, label: adminNav.t(LABELS[view]) })

const TENANT: ReadonlySet<View> = new Set(['domains', 'accounts', 'groups', 'aliases'])

/** The navigation for these roles; plain users get self-service only. */
export function sections(a: Access): Section[] {
  const views = a.operator ? OPERATOR_VIEWS : a.tenantAdmin ? OPERATOR_VIEWS.filter((v) => TENANT.has(v)) : []
  return [...views, 'me' as const].map(section)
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
export const heldPostsLabel = (count: number): string => adminNav.t('badge.held', { count })

const PENDING_LABEL: Readonly<Record<PendingArea, (n: number) => string>> = {
  lists: heldPostsLabel,
  dns: (count) => adminNav.t('badge.dns', { count }),
  certificates: (count) => adminNav.t('badge.certificates', { count }),
  blocklists: (count) => adminNav.t('badge.blocklists', { count }),
  password: () => adminNav.t('badge.password'),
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
    label: adminNav.t('attention.held', { address: l.address, count: l.held }),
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
            label: adminNav.t('attention.video', { count: video.length }),
            href: null,
            detail: video.map((p) => `${p.slug} (${p.owner})`).join(', '),
          },
        ]
  const failing =
    (todo.storage ?? 0) > 0
      ? [{ label: adminNav.t('attention.storage'), href: null, detail: adminNav.t('attention.storage.detail') }]
      : []
  return [...lists, ...others, ...failing, ...asking]
}
