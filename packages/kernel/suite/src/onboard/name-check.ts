import type { Cancellable, DnsResolver } from 'haraka/core'
import type { Authority, AuthorityFinder } from './authority.ts'
import type { CheckResolver } from './lookup.ts'

/** The names, among those asked about, that an ACME CA will find in DNS. */
export type NameCheck = (names: readonly string[], signal?: Cancellable) => Promise<ReadonlySet<string>>

export interface NameCheckOptions {
  /** Answers for names outside the zone, such as the target of a CNAME. */
  readonly dns: DnsResolver
  readonly authority: AuthorityFinder
  /** The resolvers of the DNS check; a name must show through one that is not a cache on this machine, if any is. */
  readonly resolvers?: readonly CheckResolver[]
  readonly timeoutMs: number
}

const MAX_HOPS = 8

const inZone = (zone: string, name: string) => name === zone || name.endsWith(`.${zone}`)

/** An address at `name`, or at the end of its CNAME chain (RFC 1034 §3.6.2); a failed lookup is no address. */
async function resolves(
  dnsFor: (name: string) => DnsResolver,
  start: string,
  timeoutMs: number,
  signal?: Cancellable,
): Promise<boolean> {
  let name = start
  const ask = async (type: 'A' | 'AAAA' | 'CNAME') => {
    const within = AbortSignal.timeout(timeoutMs)
    const abort = signal ? AbortSignal.any([signal as AbortSignal, within]) : within
    return (
      await dnsFor(name)
        .resolve(name, type, abort)
        .catch(() => ({ records: [] as string[] }))
    ).records
  }
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if ((await ask('A')).length || (await ask('AAAA')).length) return true
    const next = (await ask('CNAME'))[0]
    if (next === undefined) return false
    name = next.toLowerCase().replace(/\.$/, '')
  }
  return false
}

/**
 * Let's Encrypt allows five failed validations per name and hour: a name is ordered only once the zone's own name
 * servers answer for it and, if the DNS check has independent resolvers, one of them does too (a resolver that
 * cached "no such name" is what the CA's resolvers may have cached as well).
 */
export function nameCheck(o: NameCheckOptions): NameCheck {
  const independent = (o.resolvers ?? []).filter((r) => !r.local)
  return async (names, signal) => {
    const found: Authority[] = []
    const ready = new Set<string>()
    for (const name of names) {
      let zone = found.find((a) => inZone(a.zone, name))
      if (zone === undefined) {
        const next = await o.authority(name, signal).catch(() => null)
        if (next) found.push(next)
        zone = next ?? undefined
      }
      if (zone === undefined) continue
      const authority = zone
      const atZone = await resolves(
        (n) => (inZone(authority.zone, n) ? authority.dns : o.dns),
        name,
        o.timeoutMs,
        signal,
      )
      if (!atZone) continue
      if (independent.length === 0) ready.add(name)
      else
        for (const r of independent)
          if (await resolves(() => r.dns, name, o.timeoutMs, signal)) {
            ready.add(name)
            break
          }
    }
    return ready
  }
}
