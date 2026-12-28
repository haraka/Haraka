import { ApiError, type ApiClient, seg } from './api.ts'
import { adminErrors } from './errors.i18n.ts'

/** The server core's routes under `/api/v1` (packages/kernel/haraka/src/admin.ts). */
export interface HealthReport {
  readonly live: boolean
  readonly ready: boolean
  readonly checks: readonly { readonly name: string; readonly ok: boolean; readonly detail?: string }[]
}

export type QueueState = 'ready' | 'deferred' | 'leased' | 'quarantined'

export interface QueueFilter {
  readonly class?: string
  readonly domain?: string
  readonly from?: string
  readonly rcpt?: string
  readonly state?: QueueState
  /** Epoch ms: items queued before. */
  readonly olderThan?: number
}

export interface QueueRecipient {
  readonly address: unknown
  readonly status: 'pending' | 'delivered' | 'deferred' | 'bounced'
  readonly attempts: number
  readonly lastReply?: Reply
}

export interface QueueItem {
  readonly id: string
  readonly traceId: string
  readonly tenant: string | null
  readonly destination: {
    readonly class: string
    readonly domain: string
    readonly transport: string
    readonly relay: { host: string; port: number } | null
  }
  readonly mailFrom: unknown
  readonly rcpts: readonly QueueRecipient[]
  readonly origin: { readonly session: string | null; readonly txn: string | null; readonly remoteIp: string | null }
  readonly size: number
  readonly queuedAt: number
  readonly nextAttemptAt: number
  readonly attempts: number
  readonly priority: number
  readonly quarantined?: { readonly reason: string; readonly at: number }
}

export interface QueueStats {
  readonly items: number
  readonly bytes: number
  readonly byClass: Readonly<Record<string, number>>
  readonly oldest: number | null
}

export type GroupBy = 'site' | 'domain' | 'tenant' | 'campaign' | 'pool'

/** One row of `GET /queue/summary`. */
export interface QueueGroup {
  /** The site, domain, tenant, campaign or pool; null for items with none (or a site not resolved yet). */
  readonly key: string | null
  readonly ready: number
  readonly deferred: number
  readonly leased: number
  readonly quarantined: number
  readonly oldest: number
  readonly nextAttempt: number | null
  /** By site: how many domains. */
  readonly domains?: number
  /** The deferred recipients by the category of their last failure (`haraka/core` BOUNCE_CATEGORIES). */
  readonly categories?: Readonly<Record<string, number>>
}

export interface QueueSummary {
  readonly by: GroupBy
  readonly groups: readonly QueueGroup[]
  readonly cursor: string | null
  /** By site: more domains than the server reads for one view. */
  readonly truncated?: boolean
}

/** What a bulk action selects: an MX site, or destination fields. */
export interface QueueTarget {
  readonly site?: string
  readonly domain?: string
  readonly tenant?: string
  readonly campaign?: string
  readonly pool?: string
  /** Retry, move and bounce only: items with a deferred recipient of this failure category. */
  readonly category?: string
}

export interface Reply {
  readonly code: number
  readonly enhanced?: string
  readonly lines: readonly string[]
}

/** `haraka explain` (00 §6): every decision and change for one transaction or queue item. */
export interface Explanation {
  readonly id: string
  readonly decisions: readonly {
    readonly decision: { readonly action: string; readonly [k: string]: unknown }
    readonly decidedBy: { readonly plugin: string; readonly hook: string; readonly reason: string }
    readonly reply?: Reply
  }[]
  readonly changes: readonly {
    readonly seq: number
    readonly plugin: string
    readonly hook: string
    readonly op: 'add' | 'remove' | 'replace'
    readonly path: string
    readonly before?: unknown
    readonly after?: unknown
    readonly at: number
  }[]
}

/**
 * These routes are an `operator` mount: the http.ini admin token, or an s-auth session with the operator role. Its 401
 * (no credentials) and its plain-text 403 (a signed-in person without the role) are `operator-required`, not a
 * sign-out. The s-auth problems (`csrf`, `forbidden`, ...) carry a type of their own and pass through.
 */
export const OPERATOR_REQUIRED = 'operator-required'

/** Runs a call to an operator route: the mount's refusal becomes `operator-required`. */
export async function operatorCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || (err.status === 403 && err.type === 'http-403')))
      throw new ApiError(err.status, OPERATOR_REQUIRED, err.detail)
    throw err
  }
}

/** A probe without a verified session answers `{ ready }` alone; only an operator's answer lists the checks. */
function healthReport(body: unknown): HealthReport {
  const report = body as Partial<HealthReport> | null
  if (!Array.isArray(report?.checks)) throw new ApiError(403, OPERATOR_REQUIRED)
  return report as HealthReport
}

export class ServerApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  #call = operatorCall

  /** 503 still carries the report (not ready); it is returned, not thrown. */
  readyz = (): Promise<HealthReport> =>
    this.#call(async () => {
      try {
        return healthReport(await this.#api.get('/readyz'))
      } catch (err) {
        if (err instanceof ApiError && err.status === 503 && err.type === 'http-503') {
          if (err.body !== undefined) return healthReport(err.body)
          return {
            live: true,
            ready: false,
            checks: [{ name: 'server', ok: false, detail: err.detail ?? adminErrors.t('health.notReady') }],
          }
        }
        throw err
      }
    })
  metrics = (): Promise<string> => this.#call(() => this.#api.text('/metrics'))
  queue = (filter: QueueFilter = {}, page: { cursor?: string; limit?: number } = {}) =>
    this.#call(() =>
      this.#api.get<{ items: readonly QueueItem[]; cursor: string | null }>(
        `/queue${queueQuery(filter, page.limit === undefined ? {} : { limit: String(page.limit) }, page.cursor)}`,
      ),
    )
  stats = (): Promise<QueueStats> => this.#call(() => this.#api.get('/queue/stats'))
  item = (id: string): Promise<QueueItem> => this.#call(() => this.#api.get(`/queue/${seg(id)}`))
  /** Makes matching deferred items ready now; the number retried. */
  retry = async (filter: QueueFilter = {}): Promise<number> =>
    (await this.#call(() => this.#api.post<{ retried: number }>(`/queue/retry${queueQuery(filter)}`))).retried
  /** Takes a quarantined item out of quarantine and retries it now. */
  release = (id: string): Promise<void> =>
    this.#call(async () => void (await this.#api.post(`/queue/${seg(id)}/release`)))
  /** `'pending'`: the item is under delivery, and goes when that attempt ends. */
  remove = (id: string): Promise<'removed' | 'pending'> =>
    this.#call(async () =>
      (await this.#api.json<{ pending?: boolean }>('DELETE', `/queue/${seg(id)}`)).pending ? 'pending' : 'removed',
    )
  explain = (id: string): Promise<Explanation> => this.#call(() => this.#api.get(`/explain/${seg(id)}`))
  /** With each group's failure categories; `target.category` is not a summary filter and is left out. */
  summary = (by: GroupBy, { category: _, ...target }: QueueTarget = {}, cursor?: string): Promise<QueueSummary> =>
    this.#call(() =>
      this.#api.get(`/queue/summary${targetQuery({ by, ...target, categories: '1', ...(cursor && { cursor }) })}`),
    )
  /** Each answers the number of items it matched. */
  retryTarget = async (target: QueueTarget): Promise<number> =>
    (await this.#call(() => this.#api.post<{ retried: number }>(`/queue/retry${targetQuery(target)}`))).retried
  suspend = async (target: QueueTarget, until: number | null): Promise<number> =>
    (await this.#call(() => this.#api.post<{ items: number }>('/queue/suspend', { ...target, until }))).items
  resume = async (target: QueueTarget): Promise<number> =>
    (await this.#call(() => this.#api.post<{ items: number }>('/queue/resume', target))).items
  rebind = async (target: QueueTarget, to: string | null): Promise<number> =>
    (await this.#call(() => this.#api.post<{ rebound: number }>('/queue/rebind', { ...target, to }))).rebound
  bounce = async (target: QueueTarget, reason: string): Promise<number> =>
    (await this.#call(() => this.#api.post<{ bounced: number }>('/queue/bounce', { ...target, reason }))).bounced
}

const targetQuery = (
  params: QueueTarget & { readonly by?: string; readonly cursor?: string; readonly categories?: string },
): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v)
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** The query string the core's `queueFilter()` reads; empty fields are left out. */
export function queueQuery(filter: QueueFilter, extra: Readonly<Record<string, string>> = {}, cursor?: string): string {
  const p = new URLSearchParams()
  for (const k of ['class', 'domain', 'from', 'rcpt', 'state'] as const) {
    const v = filter[k]
    if (v) p.set(k, v)
  }
  if (filter.olderThan !== undefined) p.set('older_than', String(filter.olderThan))
  for (const [k, v] of Object.entries(extra)) p.set(k, v)
  if (cursor) p.set('cursor', cursor)
  const s = p.toString()
  return s ? `?${s}` : ''
}
