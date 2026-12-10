import { type ApiClient, seg } from './api.ts'
import { operatorCall } from './server-api.ts'

/** `/api/v1/outbound/...` of the server core (packages/kernel/haraka/src/admin.ts, @haraka/outbound README). */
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

export const ACTION_LABEL: Readonly<Record<ShapingAction, string>> = {
  throttle: 'Throttle path',
  suspend: 'Suspend path',
  suspend_site: 'Suspend site',
  suspend_source: 'Quarantine source',
}

/** What an override covers: `ip1 → google`, `every source → google`, `ip1 → every site`. */
export const overrideScope = (o: Pick<ShapingOverride, 'source' | 'site'>): string =>
  `${o.source ?? 'every source'} → ${o.site ?? 'every site'}`

const LIMIT_LABEL: Readonly<Record<string, string>> = {
  maxConnections: 'connections',
  maxSiteConnections: 'site connections',
  maxConnectionRate: 'connection rate',
  maxMessageRate: 'message rate',
  maxDeliveriesPerConnection: 'messages per connection',
}

/** `connections 2, message rate 10/min`; `—` for none. */
export const limitsText = (set: Readonly<Record<string, string | number>>): string =>
  Object.entries(set)
    .map(([k, v]) => `${LIMIT_LABEL[k] ?? k} ${v}`)
    .join(', ') || '—'

/** `day 3 of 30: 500/h, 5000/day`; `done` once the schedule is over. */
export function warmupText(w: WarmupStage | null): string {
  if (w === null) return 'Done'
  const caps = [w.perHour === null ? null : `${w.perHour}/h`, w.perDay === null ? null : `${w.perDay}/day`]
  return `Day ${w.day} of ${w.lastDay}: ${caps.filter(Boolean).join(', ') || 'no cap'}`
}

/** `120 left of 500 today`, or `No cap`. */
export function allowanceText(s: Pick<EgressSource, 'warmup' | 'allowance' | 'sent'>): string {
  if (s.warmup?.perDay == null) return 'No cap'
  return `${s.allowance?.day ?? 0} left of ${s.warmup.perDay} today`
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
