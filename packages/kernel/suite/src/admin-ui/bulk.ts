import { BOUNCE_CATEGORIES, type BounceCategory } from 'haraka/core/events'
import { adminBulk } from './bulk.i18n.ts'
import type { GroupBy, QueueGroup, QueueTarget } from './server-api.ts'

export type BulkAction = 'suspend' | 'resume' | 'retry' | 'rebind' | 'bounce'

const GROUP = {
  site: { label: 'group.site', noun: 'noun.site', of: 'of.site', none: 'none.site' },
  domain: { label: 'group.domain', noun: 'noun.domain', of: 'of.domain', none: 'none.domain' },
  tenant: { label: 'group.tenant', noun: 'noun.tenant', of: 'of.tenant', none: 'none.tenant' },
  campaign: { label: 'group.campaign', noun: 'noun.campaign', of: 'of.campaign', none: 'none.campaign' },
  pool: { label: 'group.pool', noun: 'noun.pool', of: 'of.pool', none: 'none.pool' },
} as const

/** The group kind as a column title or option. */
export const groupLabel = (by: GroupBy): string => adminBulk.t(GROUP[by].label)

/** A group's name in the table; the null group has none. */
export const groupName = (by: GroupBy, key: string | null): string => key ?? adminBulk.t(GROUP[by].none)

export const groupTotal = (g: QueueGroup): number => g.ready + g.deferred + g.leased + g.quarantined

/**
 * The items an action changes now: retry takes deferred ones; rebind and bounce leave leased and quarantined. With a
 * category only deferred items can match, and the count is of their recipients: the most items it can be.
 */
export function affected(action: BulkAction, g: QueueGroup, category?: string): number {
  if (category && action !== 'suspend' && action !== 'resume')
    return Math.min(g.deferred, g.categories?.[category] ?? 0)
  if (action === 'retry') return g.deferred
  if (action === 'rebind' || action === 'bounce') return g.ready + g.deferred
  return groupTotal(g)
}

/**
 * The actions a group row offers: none for the null group; a tenant cannot be suspended as a whole, nor can a
 * category (a filter on retry, move and bounce only).
 */
export function actionsFor(by: GroupBy, key: string | null, category?: string): BulkAction[] {
  if (key === null) return []
  const all: BulkAction[] = ['suspend', 'resume', 'retry', 'rebind', 'bounce']
  return by === 'tenant' || category ? all.filter((a) => a !== 'suspend' && a !== 'resume') : all
}

/** The failure categories, for the filter. */
export const CATEGORIES = Object.keys(BOUNCE_CATEGORIES) as BounceCategory[]

/** `rate_limit 120, dns 3`, largest first; `—` for none. */
export const categoriesText = (c: Readonly<Record<string, number>> | undefined): string =>
  Object.entries(c ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(', ') || '—'

/** The filter form's fields (strings) → the selectors; blank ones are left out. */
export function targetFromForm(form: Readonly<Record<string, string>>): QueueTarget {
  const out: Record<string, string> = {}
  for (const k of ['domain', 'tenant', 'campaign', 'pool', 'category'] as const) {
    const v = form[k]?.trim()
    if (v) out[k] = k === 'domain' ? v.toLowerCase() : v
  }
  return out
}

/** A row's selectors: the filter, narrowed to the row's group. */
export const rowTarget = (by: GroupBy, key: string, filter: QueueTarget): QueueTarget => ({ ...filter, [by]: key })

const ACTION = {
  suspend: 'action.suspend',
  resume: 'action.resume',
  retry: 'action.retry',
  rebind: 'action.rebind',
  bounce: 'action.bounce',
} as const

/** The confirmation question: `Bounce 1,234 items of campaign promo?` */
export function confirmText(
  action: BulkAction,
  by: GroupBy,
  key: string,
  n: number,
  to?: string | null,
  category?: string,
): string {
  const t = adminBulk.t
  const group = GROUP[by]
  if (action === 'suspend' || action === 'resume')
    return t(action === 'suspend' ? 'confirm.suspend' : 'confirm.resume', { noun: t(group.noun), key, count: n })
  const values = { count: n, scope: t(group.of), key }
  const counted = category ? t('confirm.itemsUpTo', values) : t('confirm.items', values)
  const items = category ? t('confirm.failing', { items: counted, category }) : counted
  if (action === 'rebind') {
    if (to === undefined) return t('confirm.moveOther', { items })
    return to ? t('confirm.movePool', { items, pool: to }) : t('confirm.moveDefault', { items })
  }
  return t(action === 'retry' ? 'confirm.retry' : 'confirm.bounce', { items })
}

export const actionLabel = (a: BulkAction): string => adminBulk.t(ACTION[a])

/** The notice after an action: `Suspend: 2 items of promo`. */
export const doneText = (a: BulkAction, n: number, group: string): string =>
  adminBulk.t('done', { action: actionLabel(a), count: n, group })
