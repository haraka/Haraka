import type { BounceCategory, TenantId } from '#core'
import type { Destination, QueueRecipient } from './item.ts'
import type { QueueGroup, QueueGroupBy, QueueGroupFilter, QueueState } from './store.ts'

export const GROUP_BY: readonly QueueGroupBy[] = ['domain', 'tenant', 'campaign', 'pool']

function decodeCursor(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString())
  } catch {
    return undefined
  }
}

/** The `summary` cursor after the group `key`. */
export const groupCursor = (key: string | null): string => Buffer.from(JSON.stringify([key])).toString('base64url')

/** The key a `summary` cursor points after; a cursor this module did not make is a RangeError. */
export function afterGroup(cursor: string | undefined): { readonly key: string | null } | null {
  if (cursor === undefined) return null
  const v = decodeCursor(cursor)
  if (!Array.isArray(v) || v.length !== 1 || (v[0] !== null && typeof v[0] !== 'string'))
    throw new RangeError('bad summary cursor')
  return { key: v[0] }
}

/** The `list` cursor after `item`: the list's order is queue time, then id. */
export const itemCursor = (item: { readonly queuedAt: number; readonly id: string }): string =>
  Buffer.from(JSON.stringify([item.queuedAt, item.id])).toString('base64url')

/** The item a `list` cursor points after; a cursor this module did not make is a RangeError. */
export function afterItem(cursor: string | undefined): { readonly queuedAt: number; readonly id: string } | null {
  if (cursor === undefined) return null
  const v = decodeCursor(cursor)
  if (!Array.isArray(v) || v.length !== 2 || !Number.isFinite(v[0]) || typeof v[1] !== 'string')
    throw new RangeError('bad list cursor')
  return { queuedAt: v[0], id: v[1] }
}

/** Null first, then by code unit; the SQL stores order the same way. */
export const compareKeys = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1

/** The group of an item by its destination and tenant. */
export function groupKey(d: Destination, tenant: TenantId | null, by: QueueGroupBy): string | null {
  if (by === 'domain') return d.domain.toLowerCase()
  return (by === 'tenant' ? tenant : by === 'campaign' ? d.campaign : d.pool) ?? null
}

export function groupMatches(d: Destination, tenant: TenantId | null, f: QueueGroupFilter): boolean {
  return (
    (f.class === undefined || d.class === f.class) &&
    (f.domain === undefined || d.domain.toLowerCase() === f.domain.toLowerCase()) &&
    (f.tenant === undefined || tenant === f.tenant) &&
    (f.campaign === undefined || d.campaign === f.campaign) &&
    (f.pool === undefined || d.pool === f.pool)
  )
}

/** The categories of the deferred recipients of an item. */
export const deferredCategories = (rcpts: readonly QueueRecipient[]): BounceCategory[] =>
  rcpts.flatMap((r) => (r.status === 'deferred' && r.category ? [r.category] : []))

/**
 * `summary` over items in memory: each row is one item's group key, state, age, next attempt and its recipients
 * (for `page.categories`).
 */
export function summarize(
  rows: Iterable<{
    readonly key: string | null
    readonly state: QueueState
    readonly queuedAt: number
    readonly next: number
    readonly rcpts: readonly QueueRecipient[]
  }>,
  page: { readonly cursor?: string; readonly limit: number; readonly categories?: boolean },
): { readonly groups: readonly QueueGroup[]; readonly cursor: string | null } {
  const after = afterGroup(page.cursor)
  const groups = new Map<string | null, { -readonly [K in keyof QueueGroup]: QueueGroup[K] }>()
  for (const r of rows) {
    if (after && compareKeys(r.key, after.key) <= 0) continue
    let g = groups.get(r.key)
    if (!g) {
      g = { key: r.key, ready: 0, deferred: 0, leased: 0, quarantined: 0, oldest: r.queuedAt, nextAttempt: null }
      groups.set(r.key, g)
    }
    g[r.state]++
    g.oldest = Math.min(g.oldest, r.queuedAt)
    if (r.state === 'deferred') g.nextAttempt = Math.min(g.nextAttempt ?? r.next, r.next)
    if (page.categories) {
      const c = (g.categories ?? {}) as Partial<Record<BounceCategory, number>>
      if (r.state === 'deferred') for (const k of deferredCategories(r.rcpts)) c[k] = (c[k] ?? 0) + 1
      g.categories = c
    }
  }
  const sorted = [...groups.values()].sort((a, b) => compareKeys(a.key, b.key))
  const out = sorted.slice(0, page.limit)
  return { groups: out, cursor: sorted.length > page.limit ? groupCursor((out.at(-1) as QueueGroup).key) : null }
}
