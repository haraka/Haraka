import type { QueueId } from '#core'
import { type EgressAdmin, ShapingError } from '#outbound'
import type { QueueFilter, QueueStore } from '#queue'
import { queueBulkRoutes, queueFilter } from './admin-queue.ts'
import type { AdminRoute, Explanation, HealthReport } from './server.ts'
import type { HttpMount } from './service.ts'

export interface AdminCore {
  health(): HealthReport
  metrics(): string | Promise<string>
  explain(id: string): Promise<Explanation | null>
  queue(): QueueStore | undefined
  egress(): EgressAdmin | undefined
  /** An operator's change: one audit log line (who, what, how many) and the `admin_actions_total` metric. */
  audit(request: Request, action: string, detail: string, items?: number): void
  /** The request carried operator credentials (probes are answered without them). */
  operator(request: Request): boolean
}

const json = (body: unknown, status = 200) =>
  new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { 'content-type': 'application/json' },
  })

const notFound = () => json({ error: 'not found' }, 404)

/** The request's JSON body; a body that is not JSON is a 400. */
async function body(req: Request): Promise<unknown> {
  try {
    return await req.json()
  } catch {
    throw new ShapingError([], 'expected a JSON body')
  }
}

/** Compiles `/queue/:id` into a matcher of path params. */
function compile(path: string): (p: string) => Record<string, string> | null {
  const names: string[] = []
  const pattern = path
    .replace(/\/+$/, '')
    .split(/:(\w+)/)
    .map((part, i) => {
      if (i % 2 === 0) return part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
      names.push(part)
      return '([^/]+)'
    })
    .join('')
  const re = new RegExp(`^${pattern}/?$`)
  return (p) => {
    const m = re.exec(p)
    if (m === null) return null
    try {
      return Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1] as string)]))
    } catch {
      return null
    }
  }
}

/**
 * The admin API core under /api/v1 (00 §3.2.9, §7): health, Prometheus metrics, queue operations and `explain`.
 * Plugins and services add routes through `adminRoutesExtensionPoint`; livez/readyz and metrics skip the operator
 * check so probes and scrapers need no token, and readyz names its checks only to an operator.
 */
export function adminCoreRoutes(core: AdminCore): AdminRoute[] {
  const queue = () => core.queue()
  const withQueue = (fn: (q: QueueStore) => Promise<Response>) => async () => {
    const q = queue()
    return q === undefined ? json({ error: 'no queue store' }, 503) : fn(q)
  }
  const withShaping = (fn: (e: EgressAdmin) => Promise<Response>) => async () => {
    const e = core.egress()
    if (e?.view() == null) return json({ error: 'traffic shaping is off' }, 409)
    try {
      return await fn(e)
    } catch (err) {
      if (err instanceof ShapingError) return json({ error: err.message }, 400)
      throw err
    }
  }
  return [
    {
      method: 'GET',
      path: '/livez',
      scope: 'operator',
      handle: () => json({ live: core.health().live }, core.health().live ? 200 : 503),
    },
    {
      method: 'GET',
      path: '/readyz',
      scope: 'operator',
      handle: (req) => {
        const h = core.health()
        // a probe needs no credentials, so only an operator sees which service failed and why
        return json(core.operator(req) ? h : { ready: h.ready }, h.ready ? 200 : 503)
      },
    },
    {
      method: 'GET',
      path: '/metrics',
      scope: 'operator',
      handle: async () =>
        new Response(await core.metrics(), { headers: { 'content-type': 'text/plain; version=0.0.4' } }),
    },
    {
      method: 'GET',
      path: '/explain/:id',
      scope: 'operator',
      handle: async (_req, p) => {
        const e = await core.explain(p.id as string)
        return e === null ? notFound() : json(e)
      },
    },
    {
      method: 'GET',
      path: '/queue',
      scope: 'operator',
      handle: (req) =>
        withQueue(async (q) => {
          const url = new URL(req.url)
          const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 1000)
          const cursor = url.searchParams.get('cursor')
          let filter: QueueFilter
          try {
            filter = queueFilter(url)
          } catch (err) {
            return json({ error: (err as Error).message }, 400)
          }
          try {
            return json(await q.list(filter, cursor === null ? { limit } : { limit, cursor }))
          } catch (err) {
            // a cursor the store did not make
            if (err instanceof RangeError) return json({ error: err.message }, 400)
            throw err
          }
        })(),
    },
    {
      method: 'GET',
      path: '/queue/stats',
      scope: 'operator',
      handle: withQueue(async (q) => {
        const s = await q.stats()
        return json({ ...s, byClass: Object.fromEntries(s.byClass) })
      }),
    },
    // before `/queue/:id`, which would take `/queue/summary`
    ...queueBulkRoutes(core),
    {
      method: 'GET',
      path: '/queue/:id',
      scope: 'operator',
      handle: (_req, p) =>
        withQueue(async (q) => {
          const item = await q.get(p.id as QueueId)
          return item === null ? notFound() : json(item)
        })(),
    },
    {
      method: 'DELETE',
      path: '/queue/:id',
      scope: 'operator',
      handle: (_req, p) =>
        withQueue(async (q) => {
          const removed = await q.remove(p.id as QueueId)
          // under delivery: it goes when the attempt ends, after its outcome is recorded
          if (removed === 'pending') return json({ pending: true }, 202)
          return removed ? json({ removed: true }) : notFound()
        })(),
    },
    {
      method: 'GET',
      path: '/outbound/shaping',
      scope: 'operator',
      handle: () => {
        const view = core.egress()?.view()
        return json(view ? { enabled: true, ...view } : { enabled: false })
      },
    },
    {
      method: 'GET',
      path: '/outbound/shaping/overrides',
      scope: 'operator',
      handle: withShaping(async (e) => json({ overrides: e.view()?.overrides })),
    },
    {
      method: 'POST',
      path: '/outbound/shaping/overrides',
      scope: 'operator',
      handle: (req) =>
        withShaping(async (e) => {
          const o = await e.setOverride(await body(req))
          core.audit(req, 'shaping.override', `${o.id} until ${new Date(o.expiresAt).toISOString()}`, 1)
          return json(o, 201)
        })(),
    },
    {
      method: 'DELETE',
      path: '/outbound/shaping/overrides/:id',
      scope: 'operator',
      handle: (req, p) =>
        withShaping(async (e) => {
          const cleared = await e.clearOverride(p.id as string)
          core.audit(req, 'shaping.clear', p.id as string, cleared ? 1 : 0)
          return cleared ? json({ cleared: true }) : notFound()
        })(),
    },
    {
      method: 'POST',
      path: '/outbound/sources/:name/quarantine',
      scope: 'operator',
      handle: (req, p) =>
        withShaping(async (e) => {
          const o = await e.quarantine(p.name as string, ((await body(req)) ?? {}) as { reason?: unknown })
          core.audit(req, 'source.quarantine', `${p.name} (${o.reason})`, 1)
          return json(o, 201)
        })(),
    },
    {
      method: 'DELETE',
      path: '/outbound/sources/:name/quarantine',
      scope: 'operator',
      handle: (req, p) =>
        withShaping(async (e) => {
          const restored = await e.restore(p.name as string)
          core.audit(req, 'source.restore', p.name as string, restored)
          return json({ restored })
        })(),
    },
  ]
}

/** Routes → the one `/api/v1` HttpMount. */
export function adminMount(routes: () => readonly AdminRoute[]): HttpMount {
  const compiled = new WeakMap<AdminRoute, (p: string) => Record<string, string> | null>()
  const dispatch = async (request: Request) => {
    const url = new URL(request.url)
    const path = url.pathname.replace(/^\/api\/v1/, '') || '/'
    let methodMismatch = false
    for (const route of routes()) {
      let match = compiled.get(route)
      if (match === undefined) {
        match = compile(route.path)
        compiled.set(route, match)
      }
      const params = match(path)
      if (params === null) continue
      if (route.method !== request.method) {
        methodMismatch = true
        continue
      }
      return route.handle(request, params)
    }
    return methodMismatch ? json({ error: 'method not allowed' }, 405) : notFound()
  }
  return { prefix: '/api/v1', auth: 'operator', handle: dispatch }
}

/** Probes and the scrape need no operator credentials. */
export const PROBES = new Set(['/api/v1/livez', '/api/v1/readyz', '/api/v1/metrics'])
