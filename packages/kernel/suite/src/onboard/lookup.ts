import { setTimeout as sleep } from 'node:timers/promises'
import type { Cancellable, DnsAnswer, DnsRecordMap, DnsRecordType, DnsResolver } from 'haraka/core'

/** A recursive resolver the DNS check asks; `local` is a cache on this machine (loopback), not an independent witness. */
export interface CheckResolver {
  /** The address as shown to the operator; empty for the server's own system resolvers. */
  readonly name: string
  readonly dns: DnsResolver
  readonly local: boolean
}

/** What one source saw for a record. `unknown`: its lookup failed, so it saw nothing. */
export type Sight = 'seen' | 'missing' | 'wrong' | 'unknown'

export interface LookupFailure {
  /** `TYPE name`. */
  readonly lookup: string
  /** The `HarakaError` code (`DNS_TIMEOUT`, `DNS_SERVFAIL`, `DNS_REFUSED`, …). */
  readonly code: string
  readonly message: string
}

/** One source's view of a record, for the admin page: the zone's name servers or one resolver. */
export interface SourceView {
  readonly kind: 'authority' | 'resolver'
  /** The zone (authority) or the resolver's address; empty for the server's system resolvers. */
  readonly name: string
  readonly local: boolean
  readonly sight: Sight
  readonly found: readonly string[]
  /** `seen` without a lookup showing it now: an independent resolver showed it earlier, within the memory window. */
  readonly memory?: { readonly by: string; readonly at: string }
  /** `missing` at a resolver: seconds it may still answer "no such record" from its cache; absent when it cannot tell. */
  readonly cachedFor?: number
  readonly failure?: LookupFailure
}

export class LookupError extends Error {
  readonly failure: LookupFailure
  constructor(failure: LookupFailure) {
    super(`${failure.lookup}: ${failure.message}`)
    this.name = 'LookupError'
    this.failure = failure
  }
}

/** At most `n` calls run at once; the next starts when one ends. */
export function gate(n: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async (work) => {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve))
    else active++
    try {
      return await work()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

export interface ProbeOptions {
  readonly timeoutMs: number
  readonly pauseMs: number
  readonly gate: ReturnType<typeof gate>
  readonly signal?: Cancellable
}

const codeOf = (err: unknown, aborted: boolean): string => {
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string') return code
  return aborted ? 'DNS_ABORTED' : (err as Error).name === 'TimeoutError' ? 'DNS_TIMEOUT' : 'DNS_FAILED'
}

const retryable = (err: unknown): boolean =>
  (err as { temporary?: unknown }).temporary === true || (err as Error).name === 'TimeoutError'

/**
 * Lookups through `dns`, each with its own deadline and one retry after a short pause when it timed out or the
 * resolver answered SERVFAIL. A failure is a `LookupError`; `negative()` is the longest "no such record" cache time any
 * empty answer reported.
 */
export function prober(dns: DnsResolver, o: ProbeOptions) {
  let negative = 0
  const q = async <K extends DnsRecordType>(name: string, type: K): Promise<DnsAnswer<DnsRecordMap[K]>> => {
    const lookup = `${type} ${name}`
    for (let attempt = 0; ; attempt++) {
      try {
        const signal = AbortSignal.timeout(o.timeoutMs)
        const answer = await o.gate(() =>
          dns.resolve(name, type, o.signal ? AbortSignal.any([o.signal as AbortSignal, signal]) : signal),
        )
        if (answer.records.length === 0) negative = Math.max(negative, answer.ttl)
        return answer
      } catch (err) {
        const aborted = (o.signal as AbortSignal | undefined)?.aborted === true
        if (attempt === 0 && !aborted && retryable(err)) {
          if (o.pauseMs > 0) await sleep(o.pauseMs)
          continue
        }
        const failure = { lookup, code: codeOf(err, aborted), message: (err as Error).message }
        throw Object.assign(new LookupError(failure), { cause: err })
      }
    }
  }
  return { q, negative: () => negative }
}
