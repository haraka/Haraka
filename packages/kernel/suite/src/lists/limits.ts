import { banKey, formatDuration, parseAddress } from 'haraka/ban'
import type { Cancellable, KeyValueStore, Logger } from 'haraka/core'

/**
 * Bounds on the mail a list sends because a stranger asked: confirmation requests (the `/lists/subscribe` form,
 * `+subscribe`, `+unsubscribe`) and `+help` replies. Each names an address the requester chooses, so without them a
 * script makes the server mail thousands of strangers (backscatter) and gets it blocklisted. A bound of 0 is off.
 */
export interface RequestLimits {
  /** Requests from one client IP (IPv6: one /64, as bans count). */
  readonly perIp: number
  /** Requests naming one address, over every list and action. */
  readonly perAddress: number
  /** Requests from everyone. */
  readonly global: number
  readonly windowMs: number
}

export const requestLimitDefaults: RequestLimits = { perIp: 10, perAddress: 3, global: 200, windowMs: 3_600_000 }

export interface RequestLimiter {
  readonly windowMs: number
  /** Counts a request; false when it is over a bound. `log` defaults to the limiter's. */
  admit(
    who: { readonly ip: string | null; readonly address: string },
    signal?: Cancellable,
    log?: Logger,
  ): Promise<boolean>
}

/**
 * Fixed windows counted with `KeyValueStore.incr`, as the auth ban counters are, so every worker sharing the store sees
 * one count. A request is counted before anything is looked up, so an over-limit answer tells nothing about members.
 */
export function createRequestLimiter(o: {
  readonly kv: KeyValueStore
  readonly log: Logger
  readonly limits?: Partial<RequestLimits>
  /** Names a separate set of counters. */
  readonly scope?: string
}): RequestLimiter {
  const limits = { ...requestLimitDefaults, ...o.limits }
  const window = formatDuration(limits.windowMs)
  const prefix = o.scope ? `lists:limit:${o.scope}:` : 'lists:limit:'

  async function within(key: string, what: string, limit: number, log: Logger, signal?: Cancellable) {
    if (limit <= 0) return true
    const n = await o.kv.incr(`${prefix}${key}`, 1, limits.windowMs / 1000, signal)
    // the one request that crosses the bound logs, so a flood writes one line per window
    if (n === limit + 1) log.warn(`lists: more than ${limit} requests ${what} in ${window}; more are ignored`)
    return n <= limit
  }

  return {
    windowMs: limits.windowMs,
    async admit({ ip, address }, signal, log = o.log) {
      const client = ip ? parseAddress(ip) : null
      const unit = client && banKey(client)
      // in this order, so a client over its own bound uses none of the shared budget
      return (
        (unit === null || (await within(`ip:${unit}`, `from ${unit}`, limits.perIp, log, signal))) &&
        (await within(`address:${address.toLowerCase()}`, `for ${address}`, limits.perAddress, log, signal)) &&
        (await within('global', 'in all', limits.global, log, signal))
      )
    },
  }
}
