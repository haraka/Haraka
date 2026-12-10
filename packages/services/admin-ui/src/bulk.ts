import { BOUNCE_CATEGORIES, type BounceCategory } from '@haraka/core/events'
import type { GroupBy, QueueGroup, QueueTarget } from './server-api.ts'

export type BulkAction = 'suspend' | 'resume' | 'retry' | 'rebind' | 'bounce'

export const GROUP_LABEL: Readonly<Record<GroupBy, string>> = {
  site: 'MX site',
  domain: 'Domain',
  tenant: 'Tenant',
  campaign: 'Campaign',
  pool: 'Egress pool',
}

/** The group kind inside a sentence. */
const NOUN: Readonly<Record<GroupBy, string>> = {
  site: 'MX site',
  domain: 'domain',
  tenant: 'tenant',
  campaign: 'campaign',
  pool: 'egress pool',
}

/** A group's name in the table; the null group has none. */
export const groupName = (by: GroupBy, key: string | null): string => key ?? `(no ${NOUN[by]})`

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

const VERB: Readonly<Record<BulkAction, string>> = {
  suspend: 'Suspend',
  resume: 'Resume',
  retry: 'Retry now',
  rebind: 'Move',
  bounce: 'Bounce',
}

/** The confirmation question: `Bounce 1,234 items of campaign promo?` */
export function confirmText(
  action: BulkAction,
  by: GroupBy,
  key: string,
  n: number,
  to?: string | null,
  category?: string,
): string {
  const items = `${category ? 'up to ' : ''}${n.toLocaleString('en')} item${n === 1 ? '' : 's'}`
  const what = `${items} of ${NOUN[by]} ${key}${category ? ` failing with ${category}` : ''}`
  if (action === 'rebind')
    return `Move ${what} to ${to === undefined ? 'another pool' : to ? `pool ${to}` : 'the default pool selection'}?`
  if (action === 'suspend' || action === 'resume')
    return `${VERB[action]} ${NOUN[by]} ${key} (${n.toLocaleString('en')} queued)?`
  return `${VERB[action]} ${what}?`
}

export const actionLabel = (a: BulkAction): string => VERB[a]
