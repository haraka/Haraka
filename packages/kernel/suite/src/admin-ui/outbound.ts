import { type ApiClient, seg } from './api.ts'
import { formatTime } from './format.ts'
import { adminEgress } from './outbound.i18n.ts'
import { operatorCall } from './server-api.ts'

/** `/api/v1/outbound/...` of the server core (packages/kernel/haraka/src/admin.ts, haraka/outbound README). */
export type ShapingAction = 'throttle' | 'suspend' | 'suspend_site' | 'suspend_source'

export interface WarmupStage {
  readonly day: number
  readonly lastDay: number
  readonly perHour: number | null
  readonly perDay: number | null
}

export interface EgressSource {
  readonly name: string
  readonly address: string | null
  readonly ehlo: string | null
  readonly enabled: boolean
  /** Why it sends nothing now: `disabled`, `suspended`, `warmup`; null when it may send. */
  readonly blocked: string | null
  readonly quarantined: {
    readonly id: string
    readonly rule: string
    readonly reason: string
    readonly until: number
  } | null
  readonly warmup: WarmupStage | null
  /** Counted over every worker (and host, with a shared backend), as of the answering worker's last grant. */
  readonly sent: { readonly hour: number; readonly day: number }
  readonly allowance: { readonly hour: number | null; readonly day: number | null } | null
}

export interface ShapingOverride {
  readonly id: string
  /** The automation rule that fired it (`site:google/0`), or `admin`. */
  readonly rule: string
  readonly action: ShapingAction
  readonly source: string | null
  readonly site: string | null
  readonly set: Readonly<Record<string, string | number>>
  readonly reason: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly triggers: number
}

export interface ShapingView {
  readonly enabled: true
  readonly workers: number
  readonly sources: readonly EgressSource[]
  readonly pools: Readonly<Record<string, readonly { readonly source: string; readonly weight: number }[]>>
  readonly sites: readonly {
    readonly site: string
    readonly active: number
    readonly domains: readonly string[]
    readonly paths: readonly { readonly source: string; readonly active: number; readonly limits: object }[]
  }[]
  readonly overrides: readonly ShapingOverride[]
}

export class OutboundApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  #call = operatorCall

  /** Null while traffic shaping is off. */
  view = async (): Promise<ShapingView | null> => {
    const v = await this.#call(() => this.#api.get<ShapingView | { enabled: false }>('/outbound/shaping'))
    return v.enabled ? v : null
  }
  addOverride = (request: Readonly<Record<string, string | number>>): Promise<ShapingOverride> =>
    this.#call(() => this.#api.post('/outbound/shaping/overrides', request))
  clearOverride = (id: string): Promise<void> =>
    this.#call(async () => {
      await this.#api.json('DELETE', `/outbound/shaping/overrides/${seg(id)}`)
    })
  quarantine = (source: string, request: { reason: string; duration?: string }): Promise<ShapingOverride> =>
    this.#call(() => this.#api.post(`/outbound/sources/${seg(source)}/quarantine`, request))
  /** The number of quarantines ended. */
  restore = async (source: string): Promise<number> =>
    (
      await this.#call(() =>
        this.#api.json<{ restored: number }>('DELETE', `/outbound/sources/${seg(source)}/quarantine`),
      )
    ).restored
}

const ACTION_KEY = {
  throttle: 'action.throttle',
  suspend: 'action.suspend',
  suspend_site: 'action.suspend_site',
  suspend_source: 'action.suspend_source',
} as const

const CLEARED_KEY = {
  throttle: 'cleared.throttle',
  suspend: 'cleared.suspend',
  suspend_site: 'cleared.suspend_site',
  suspend_source: 'cleared.suspend_source',
} as const

export const SHAPING_ACTIONS = Object.keys(ACTION_KEY) as ShapingAction[]

export const actionLabel = (a: ShapingAction): string => adminEgress.t(ACTION_KEY[a])

/** What an override covers: `ip1 → google`, `every source → google`, `ip1 → every site`. */
export const overrideScope = (o: Pick<ShapingOverride, 'source' | 'site'>): string => {
  const source = o.source ?? adminEgress.t('scope.everySource')
  const site = o.site ?? adminEgress.t('scope.everySite')
  return `${source} → ${site}`
}

/** The notice after an override is added. */
export const addedText = (o: ShapingOverride): string =>
  adminEgress.t('added', { action: actionLabel(o.action), scope: overrideScope(o), time: formatTime(o.expiresAt) })

/** The notice after an override is cleared. */
export const clearedText = (o: ShapingOverride): string =>
  adminEgress.t(CLEARED_KEY[o.action], { scope: overrideScope(o) })

const LIMIT_KEY = {
  maxConnections: 'limit.maxConnections',
  maxSiteConnections: 'limit.maxSiteConnections',
  maxConnectionRate: 'limit.maxConnectionRate',
  maxMessageRate: 'limit.maxMessageRate',
  maxDeliveriesPerConnection: 'limit.maxDeliveriesPerConnection',
} as const

/** `connections 2, message rate 10/min`; `—` for none. */
export const limitsText = (set: Readonly<Record<string, string | number>>): string =>
  Object.entries(set)
    .map(([k, v]) => `${Object.hasOwn(LIMIT_KEY, k) ? adminEgress.t(LIMIT_KEY[k as keyof typeof LIMIT_KEY]) : k} ${v}`)
    .join(', ') || '—'

/** `Day 3 of 30: 500/h, 5,000/day`; `Done` once the schedule is over. */
export function warmupText(w: WarmupStage | null): string {
  if (w === null) return adminEgress.t('warmup.done')
  // positions in a schedule, not quantities: no digit grouping
  const base = { day: String(w.day), last: String(w.lastDay) }
  if (w.perHour !== null && w.perDay !== null)
    return adminEgress.t('warmup.both', { ...base, hour: w.perHour, perDay: w.perDay })
  if (w.perHour !== null) return adminEgress.t('warmup.hour', { ...base, hour: w.perHour })
  if (w.perDay !== null) return adminEgress.t('warmup.day', { ...base, perDay: w.perDay })
  return adminEgress.t('warmup.noCap', base)
}

/** `120 left of 500 today`, or `No cap`. */
export function allowanceText(s: Pick<EgressSource, 'warmup' | 'allowance' | 'sent'>): string {
  if (s.warmup?.perDay == null) return adminEgress.t('allowance.none')
  return adminEgress.t('allowance.left', { left: s.allowance?.day ?? 0, cap: s.warmup.perDay })
}

const LIMIT_FIELDS = [
  ['maxConnections', 'max_connections'],
  ['maxMessageRate', 'max_message_rate'],
  ['maxConnectionRate', 'max_connection_rate'],
] as const

/** The add-override form's fields (all strings) → the request; blank fields are left out. */
export function overrideFromForm(form: Readonly<Record<string, string>>): Record<string, string | number> {
  const pick = (k: string) => form[k]?.trim() || undefined
  const action = (pick('action') ?? 'throttle') as ShapingAction
  const out: Record<string, string | number> = { action, duration: pick('duration') ?? '1h' }
  if (action !== 'suspend_site' && pick('source')) out.source = pick('source') as string
  if (action !== 'suspend_source' && pick('site')) out.site = pick('site') as string
  if (pick('reason')) out.reason = pick('reason') as string
  if (action === 'throttle')
    for (const [field, key] of LIMIT_FIELDS) {
      const v = pick(field)
      if (v) out[key] = /^\d+$/.test(v) ? Number(v) : v
    }
  return out
}
