import { type Cancellable, createServiceRef } from '@haraka/core'
import type { Destination } from '@haraka/queue'
import { ShapingError } from './shaping.ts'
import type { TrafficShaper } from './traffic.ts'
import {
  MANUAL_RULE,
  MAX_MANUAL_MS,
  manualOverride,
  parseOverrideRequest,
  type ShapingBackend,
  type ShapingOverride,
} from './tsa.ts'

/** Live operator overrides at once; more is a script gone wrong, and each one is checked on every pick. */
export const MAX_MANUAL_OVERRIDES = 1000

export type ShapingView = ReturnType<TrafficShaper['snapshot']>

/**
 * Egress pools and live shaping for the admin API (`/api/v1/outbound/...`). Overrides go to the shaping backend, so
 * they reach every worker and, with a cluster backend, every host.
 */
export interface EgressAdmin {
  /** Null while traffic shaping is off (`outbound.ini [shaping] enabled`). */
  view(): ShapingView | null
  /**
   * The MX site of a remote destination, looked up through outbound's site cache when this process has not resolved it
   * yet (as delivery would), so every worker answers the same; null while traffic shaping is off.
   */
  siteOf(destination: Destination, signal?: Cancellable): Promise<string | null>
  /** An override from the request body (`parseOverrideRequest`); throws `ShapingError` on a bad one. */
  setOverride(body: unknown): Promise<ShapingOverride>
  clearOverride(id: string): Promise<boolean>
  /**
   * Takes a source out of every pool (a `suspend_source` override) until `restore` or `duration` ends (ms or a span
   * such as `7d`; default and most 30 days).
   */
  quarantine(
    source: string,
    request: { readonly reason?: unknown; readonly duration?: unknown },
  ): Promise<ShapingOverride>
  /** Ends every quarantine of the source, the operator's and the automation's; the number ended. */
  restore(source: string): Promise<number>
}

export const egressAdminRef = createServiceRef<EgressAdmin>('outbound.egressAdmin')

export function egressAdmin(o: {
  readonly shaper: () => TrafficShaper | null
  readonly backend: ShapingBackend
  readonly relay: (d: Destination) => Destination
  readonly now: () => number
}): EgressAdmin {
  const known = (source: string | null) => {
    const shaper = o.shaper()
    if (shaper === null) throw new ShapingError([], 'traffic shaping is off')
    if (source !== null && !shaper.shaping.sources.has(source))
      throw new ShapingError(['source'], `no source '${source}'`)
  }
  const publish = async (override: ShapingOverride) => {
    const manual = o.backend.overrides().filter((x) => x.rule === MANUAL_RULE && x.id !== override.id)
    if (manual.length >= MAX_MANUAL_OVERRIDES)
      throw new ShapingError([], `at most ${MAX_MANUAL_OVERRIDES} operator overrides at once`)
    await o.backend.set(override)
    return override
  }
  return {
    view: () => o.shaper()?.snapshot() ?? null,
    async siteOf(d, signal) {
      const shaper = o.shaper()
      return shaper ? (await shaper.sites.resolve(o.relay(d), signal)).id : null
    },
    async setOverride(body) {
      const r = parseOverrideRequest(body)
      known(r.source)
      return publish(manualOverride(r, o.now()))
    },
    clearOverride: (id) => o.backend.clear(id),
    async quarantine(source, { reason, duration = MAX_MANUAL_MS }) {
      const r = parseOverrideRequest({ action: 'suspend_source', source, reason, duration })
      known(source)
      return publish(manualOverride(r, o.now()))
    },
    async restore(source) {
      known(source)
      const ids = o.backend
        .overrides()
        .filter((x) => x.action === 'suspend_source' && x.source === source)
        .map((x) => x.id)
      for (const id of ids) await o.backend.clear(id)
      return ids.length
    },
  }
}
