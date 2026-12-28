import { BOUNCE_CATEGORIES, type BounceCategory, type QueueId, type TenantId } from '#core'
import { type EgressAdmin, ShapingError } from '#outbound'
import {
  checkBounceReason,
  GROUP_BY,
  type PartitionResult,
  type QueueFilter,
  type QueueGroup,
  type QueueGroupBy,
  QueuePartitionsError,
  type QueueStore,
  type SuspendTarget,
} from '#queue'
import type { AdminRoute } from './server.ts'

/** What the queue routes need from the admin core (`AdminCore`). */
export interface QueueAdminCore {
  queue(): QueueStore | undefined
  egress(): EgressAdmin | undefined
  audit(request: Request, action: string, detail: string, items?: number): void
}

const json = (body: unknown, status = 200) =>
  new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { 'content-type': 'application/json' },
  })

class BadRequest extends Error {}

const MAX_FIELD = 255
const CONTROL = /\p{Cc}/u
/** Domain groups a site view or a site action reads at most: the sites of a queue's busiest 10 000 domains. */
export const SITE_SCAN = 10_000
const SITE_PAGE = 1000
/** A site suspension is a shaping override, which ends by itself: at most this long. */
const SITE_SUSPEND_MS = 30 * 86_400_000

/** The queue selectors of a write action or a view. `site` is outbound's MX site; the rest are destination fields. */
export interface QueueTarget {
  readonly class?: string
  readonly domain?: string
  readonly tenant?: string
  readonly campaign?: string
  readonly pool?: string
  readonly site?: string
  /** Items with a deferred recipient whose last failure is of this category. */
  readonly category?: BounceCategory
}

const TARGET_KEYS = ['class', 'domain', 'tenant', 'campaign', 'pool', 'site', 'category'] as const

function field(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || v.length > MAX_FIELD || CONTROL.test(v))
    throw new BadRequest(`${name}: expected text up to ${MAX_FIELD} characters`)
  return v
}

/** The selectors in a JSON body or a query string; each is one line of text. */
export function targetOf(source: URLSearchParams | Readonly<Record<string, unknown>>): QueueTarget {
  const get = (k: string) => (source instanceof URLSearchParams ? source.get(k) : source[k])
  const out: Record<string, string> = {}
  for (const k of TARGET_KEYS) {
    const v = field(get(k), k)
    if (v !== undefined) out[k] = k === 'domain' ? v.toLowerCase() : v
  }
  if (out.category !== undefined && !Object.hasOwn(BOUNCE_CATEGORIES, out.category))
    throw new BadRequest(`category: one of ${Object.keys(BOUNCE_CATEGORIES).join(', ')}`)
  return out
}

const filterOf = (t: QueueTarget): QueueFilter => ({
  ...(t.class && { class: t.class }),
  ...(t.domain && { domain: t.domain }),
  ...(t.tenant && { tenant: t.tenant as TenantId }),
  ...(t.campaign && { campaign: t.campaign }),
  ...(t.pool && { pool: t.pool }),
  ...(t.category && { category: t.category }),
})

const describe = (t: QueueTarget, extra: Readonly<Record<string, unknown>> = {}) => JSON.stringify({ ...t, ...extra })

const total = (g: QueueGroup) => g.ready + g.deferred + g.leased + g.quarantined

/**
 * A change some queue partitions failed to make (`QueuePartitionsError`): `count` items changed in all, and per
 * partition what the failed calls did, counts summed. A site's domains that every partition changed add to `count`.
 */
class PartlyApplied extends Error {
  readonly count: number
  readonly partitions: readonly PartitionResult[]

  constructor(count: number, failures: readonly QueuePartitionsError[]) {
    super(failures.map((f) => f.message).join('; '))
    const by = new Map<number, PartitionResult>()
    for (const p of failures.flatMap((f) => f.partitions)) {
      const had = by.get(p.partition)
      // a partition that failed for one domain is reported failed
      if (had === undefined || 'error' in p) by.set(p.partition, had && 'error' in had ? had : p)
      else if ('count' in had) by.set(p.partition, { partition: p.partition, count: had.count + p.count })
    }
    this.count = count + failures.reduce((n, f) => n + appliedBy(f), 0)
    this.partitions = [...by.values()]
  }
}

const appliedBy = (f: QueuePartitionsError) => f.partitions.reduce((n, p) => n + ('count' in p ? p.count : 0), 0)

function addCategories(
  a: NonNullable<QueueGroup['categories']>,
  b: NonNullable<QueueGroup['categories']>,
): NonNullable<QueueGroup['categories']> {
  const out: Partial<Record<BounceCategory, number>> = { ...a }
  for (const [k, n] of Object.entries(b) as [BounceCategory, number][]) out[k] = (out[k] ?? 0) + n
  return out
}

interface SiteGroup extends QueueGroup {
  readonly domains: readonly string[]
}

/** MX lookups one site view runs at once: a cold cache over thousands of domains must not flood the resolver. */
export const SITE_LOOKUPS = 16

/** `fn` over `items`, at most `limit` at a time, the results in order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * The remote domain groups of `filter` folded into MX sites. A domain outbound has not resolved yet is looked up
 * through its site cache (SITE_LOOKUPS at a time), so the view does not depend on which worker answers, and a site
 * action takes exactly the domains the view shows. Reads at most SITE_SCAN domain groups; `truncated` says there
 * were more.
 */
export async function siteGroups(
  q: QueueStore,
  egress: EgressAdmin,
  t: QueueTarget,
  categories = false,
): Promise<{ groups: SiteGroup[]; truncated: boolean }> {
  const { category: _, ...filter } = { ...filterOf(t), class: 'remote' }
  const sites = new Map<string | null, { -readonly [K in keyof SiteGroup]: SiteGroup[K] } & { domains: string[] }>()
  let cursor: string | undefined
  let read = 0
  for (;;) {
    const page = await q.summary('domain', filter, {
      limit: Math.min(SITE_PAGE, SITE_SCAN - read),
      categories,
      ...(cursor && { cursor }),
    })
    const keys = await mapLimit(page.groups, SITE_LOOKUPS, (g) =>
      egress.siteOf({ class: 'remote', domain: g.key as string, transport: 'smtp', relay: null }),
    )
    for (const [i, g] of page.groups.entries()) {
      const key = keys[i] as string | null
      const s = sites.get(key) ?? { ...g, key, domains: [] }
      if (sites.has(key)) {
        s.ready += g.ready
        s.deferred += g.deferred
        s.leased += g.leased
        s.quarantined += g.quarantined
        s.oldest = Math.min(s.oldest, g.oldest)
        if (g.nextAttempt !== null) s.nextAttempt = Math.min(s.nextAttempt ?? g.nextAttempt, g.nextAttempt)
        if (g.categories) s.categories = addCategories(s.categories ?? {}, g.categories)
      }
      s.domains.push(g.key as string)
      sites.set(key, s)
    }
    read += page.groups.length
    if (page.cursor === null) return { groups: [...sites.values()], truncated: false }
    if (read >= SITE_SCAN) return { groups: [...sites.values()], truncated: true }
    cursor = page.cursor
  }
}

/**
 * The bulk queue routes under /api/v1/queue: a summary by MX site, domain, tenant, campaign or egress pool, and
 * suspend, resume, retry now, rebind and bounce by those selectors. Each change is audited with the number of items it
 * matched. A site action works on the domains the site view shows (`siteGroups`); suspending a site is a
 * `suspend_site` shaping override, so it reaches every worker and host.
 */
export function queueBulkRoutes(core: QueueAdminCore): AdminRoute[] {
  const run =
    (fn: (q: QueueStore, req: Request) => Promise<Response>) =>
    async (req: Request): Promise<Response> => {
      const q = core.queue()
      if (q === undefined) return json({ error: 'no queue store' }, 503)
      try {
        return await fn(q, req)
      } catch (err) {
        // RangeError: a store refused a bounce reason or a summary cursor
        if (err instanceof BadRequest || err instanceof ShapingError || err instanceof RangeError)
          return json({ error: err.message }, 400)
        throw err
      }
    }
  const shaping = () => {
    const e = core.egress()
    if (e?.view() == null) throw new BadRequest('site needs traffic shaping (outbound.ini [shaping] enabled)')
    return e
  }
  const body = async (req: Request): Promise<Readonly<Record<string, unknown>>> => {
    let b: unknown
    try {
      b = await req.json()
    } catch {
      throw new BadRequest('expected a JSON body')
    }
    if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new BadRequest('expected a JSON object')
    return b as Record<string, unknown>
  }
  /**
   * Runs `fn` with the filter once, or per domain of the site. A domain some partitions failed does not stop the
   * others: the PartlyApplied thrown at the end counts them all.
   */
  const each = async (q: QueueStore, t: QueueTarget, fn: (f: QueueFilter) => Promise<number>) => {
    if (t.site === undefined) return fn(filterOf(t))
    const site = (await siteGroups(q, shaping(), t)).groups.find((g) => g.key === t.site)
    let n = 0
    const failures: QueuePartitionsError[] = []
    for (const domain of site?.domains ?? []) {
      try {
        n += await fn({ ...filterOf(t), class: 'remote', domain })
      } catch (err) {
        if (!(err instanceof QueuePartitionsError)) throw err
        failures.push(err)
      }
    }
    if (failures.length === 0) return n
    throw new PartlyApplied(n, failures)
  }
  /**
   * Answers a change `fn` makes, audited with the items it changed. Some partitions failing is no 500: the others made
   * their share, so 207 says what each did, and the audit names the failed ones.
   */
  const changed = async (
    req: Request,
    action: string,
    t: QueueTarget,
    extra: Readonly<Record<string, unknown>>,
    key: string,
    fn: () => Promise<number>,
  ): Promise<Response> => {
    try {
      const n = await fn()
      core.audit(req, action, describe(t, extra), n)
      return json({ [key]: n })
    } catch (err) {
      const partly = err instanceof QueuePartitionsError ? new PartlyApplied(0, [err]) : err
      if (!(partly instanceof PartlyApplied)) throw err
      const failed = partly.partitions.flatMap((p) => ('error' in p ? [p.partition] : []))
      core.audit(req, action, describe(t, { ...extra, failed }), partly.count)
      return json({ [key]: partly.count, partitions: partly.partitions }, 207)
    }
  }
  const selective = (t: QueueTarget) => {
    if (!t.domain && !t.tenant && !t.campaign && !t.pool && !t.site && !t.category)
      throw new BadRequest(
        'name a site, domain, tenant, campaign, pool or category: this action never takes the whole queue',
      )
  }
  /** What a suspension holds (a site, or the store's targets), and how many items that is now. */
  const suspension = async (
    q: QueueStore,
    t: QueueTarget,
  ): Promise<{ site: string; items: number } | { targets: SuspendTarget[]; items: number }> => {
    const kinds = [t.site, t.domain, t.campaign, t.pool].filter((v) => v !== undefined).length
    if (kinds !== 1 || (t.tenant !== undefined && t.campaign === undefined) || t.category !== undefined)
      throw new BadRequest('suspend takes one of site, domain, campaign (and its tenant) or pool')
    if (t.site !== undefined) {
      const site = (await siteGroups(q, shaping(), t)).groups.find((g) => g.key === t.site)
      return { site: t.site, items: site ? total(site) : 0 }
    }
    // a campaign without a tenant: the campaign of every tenant that has queued items in it
    const by: QueueGroupBy = t.campaign !== undefined ? 'tenant' : t.pool !== undefined ? 'pool' : 'domain'
    const filter = t.domain !== undefined ? { class: t.class ?? 'remote', domain: t.domain } : filterOf(t)
    const groups: QueueGroup[] = []
    let cursor: string | undefined
    do {
      const page = await q.summary(by, filter, { limit: 500, ...(cursor && { cursor }) })
      groups.push(...page.groups)
      cursor = page.cursor ?? undefined
    } while (cursor)
    const items = groups.reduce((n, g) => n + total(g), 0)
    if (t.campaign === undefined)
      return { targets: [t.pool !== undefined ? { pool: t.pool } : (filter as SuspendTarget)], items }
    const tenants = t.tenant !== undefined ? [t.tenant] : groups.map((g) => g.key)
    return {
      targets: tenants.map((tenant) => ({ tenant: tenant as TenantId | null, campaign: t.campaign as string })),
      items,
    }
  }
  return [
    {
      method: 'GET',
      path: '/queue/summary',
      scope: 'operator',
      handle: run(async (q, req) => {
        const url = new URL(req.url)
        const by = url.searchParams.get('by') ?? 'domain'
        const t = targetOf(url.searchParams)
        if (t.category !== undefined) throw new BadRequest('category: the summary shows categories with categories=1')
        const categories = url.searchParams.get('categories') === '1'
        if (by === 'site') {
          const { groups, truncated } = await siteGroups(q, shaping(), t, categories)
          return json({
            by,
            groups: groups
              .map(({ domains, ...g }) => ({ ...g, domains: domains.length }))
              .sort((a, b) => total(b) - total(a)),
            cursor: null,
            truncated,
          })
        }
        if (!GROUP_BY.includes(by as QueueGroupBy)) throw new BadRequest(`by: one of site, ${GROUP_BY.join(', ')}`)
        const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500)
        const cursor = url.searchParams.get('cursor')
        const page = await q.summary(by as QueueGroupBy, filterOf(t), {
          limit,
          categories,
          ...(cursor !== null && { cursor }),
        })
        return json({ by, ...page })
      }),
    },
    {
      method: 'POST',
      path: '/queue/retry',
      scope: 'operator',
      handle: run(async (q, req) => {
        const url = new URL(req.url)
        const t = targetOf(url.searchParams)
        const filter = queueFilter(url)
        return changed(req, 'queue.retry', t, {}, 'retried', () => each(q, t, (f) => q.retryNow({ ...filter, ...f })))
      }),
    },
    {
      method: 'POST',
      path: '/queue/:id/release',
      scope: 'operator',
      handle: (req, p) =>
        run(async (q) => {
          const id = p.id as QueueId
          const item = await q.get(id)
          if (item === null) return json({ error: 'not found' }, 404)
          if (!item.quarantined) return json({ error: 'the item is not quarantined' }, 409)
          const released = await q.retryNow({ id, state: 'quarantined' })
          core.audit(req, 'queue.release', JSON.stringify({ id, reason: item.quarantined.reason }), released)
          return json({ released })
        })(req),
    },
    {
      method: 'POST',
      path: '/queue/suspend',
      scope: 'operator',
      handle: run(async (q, req) => {
        const b = await body(req)
        const t = targetOf(b)
        const until = b.until ?? null
        if (until !== null && (typeof until !== 'number' || !Number.isSafeInteger(until)))
          throw new BadRequest('until: epoch milliseconds, or null until resumed')
        const s = await suspension(q, t)
        if ('site' in s) {
          const ms = (until ?? Date.now() + SITE_SUSPEND_MS) - Date.now()
          if (ms <= 0 || ms > SITE_SUSPEND_MS) throw new BadRequest('a site is suspended for up to 30 days')
          await shaping().setOverride({
            action: 'suspend_site',
            site: s.site,
            duration: ms,
            reason: 'suspended by an operator',
          })
        } else for (const target of s.targets) await q.suspend(target, until)
        core.audit(req, 'queue.suspend', describe(t, { until }), s.items)
        return json({ suspended: true, items: s.items })
      }),
    },
    {
      method: 'POST',
      path: '/queue/resume',
      scope: 'operator',
      handle: run(async (q, req) => {
        const t = targetOf(await body(req))
        const s = await suspension(q, t)
        if ('site' in s) await shaping().clearOverride(`admin:suspend_site|*|${s.site}`)
        else for (const target of s.targets) await q.suspend(target, 0)
        core.audit(req, 'queue.resume', describe(t), s.items)
        return json({ resumed: true, items: s.items })
      }),
    },
    {
      method: 'POST',
      path: '/queue/rebind',
      scope: 'operator',
      handle: run(async (q, req) => {
        const b = await body(req)
        const t = targetOf(b)
        selective(t)
        const to = b.to === null ? null : field(b.to, 'to')
        if (to === undefined) throw new BadRequest('to: the egress pool, or null to unbind')
        if (to !== null && shaping().view()?.pools[to] === undefined) throw new BadRequest(`to: no pool '${to}'`)
        return changed(req, 'queue.rebind', t, { to }, 'rebound', () => each(q, t, (f) => q.rebind(f, to)))
      }),
    },
    {
      method: 'POST',
      path: '/queue/bounce',
      scope: 'operator',
      handle: run(async (q, req) => {
        const b = await body(req)
        const t = targetOf(b)
        selective(t)
        if (typeof b.reason !== 'string') throw new BadRequest('reason: the text the DSN gives')
        checkBounceReason(b.reason)
        return changed(req, 'queue.bounce', t, { reason: b.reason }, 'bounced', () =>
          each(q, t, (f) => q.bounceMatching(f, b.reason as string)),
        )
      }),
    },
  ]
}

const QUEUE_STATES = new Set(['ready', 'deferred', 'leased', 'quarantined'])

/** The `GET /queue` filter from the query string. */
export function queueFilter(url: URL): QueueFilter {
  const q = url.searchParams
  const state = q.get('state')
  const olderThan = q.get('older_than')
  return {
    ...filterOf(targetOf(q)),
    ...(q.get('from') && { from: q.get('from') as string }),
    ...(q.get('rcpt') && { rcpt: q.get('rcpt') as string }),
    ...(state !== null && QUEUE_STATES.has(state) && { state: state as QueueFilter['state'] }),
    ...(olderThan !== null && { olderThan: Number(olderThan) }),
  }
}
