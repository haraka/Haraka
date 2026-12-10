import { type DnsAnswer, type DnsRecordMap, type DnsRecordType, type DnsResolver, HarakaError } from '@haraka/core'

export type ZoneRecords = { readonly [K in DnsRecordType]?: readonly DnsRecordMap[K][] }

/** A name's records, or a failure the resolver reports for it (for one type or every type). */
export interface ZoneEntry extends ZoneRecords {
  readonly fail?: {
    readonly code: 'DNS_SERVFAIL' | 'DNS_TIMEOUT' | 'DNS_REFUSED'
    readonly types?: readonly DnsRecordType[]
  }
}

/** Names absent from the zone are NXDOMAIN; a present name without the asked type is an empty NOERROR answer. */
export type Zone = Readonly<Record<string, ZoneEntry>>

export interface ZoneResolver extends DnsResolver {
  /** Every query, as `TYPE name`, in order. */
  readonly queries: string[]
  /** Replace the zone (tests that change DNS between attempts). */
  set(zone: Zone): void
}

/**
 * The core DNS service seam (`dnsServiceRef`) over a static zone, for MX scenarios without a network. Failures are
 * `HarakaError` `DNS_*`: SERVFAIL and timeouts are temporary, as the `DnsResolver` contract says.
 */
export function zoneResolver(initial: Zone): ZoneResolver {
  let zone = initial
  const queries: string[] = []
  return {
    queries,
    set(next) {
      zone = next
    },
    async resolve<K extends DnsRecordType>(name: string, type: K): Promise<DnsAnswer<DnsRecordMap[K]>> {
      const key = name.toLowerCase().replace(/\.$/, '')
      queries.push(`${type} ${key}`)
      const entry = zone[key]
      if (entry?.fail && (!entry.fail.types || entry.fail.types.includes(type))) {
        throw new HarakaError(entry.fail.code, `${entry.fail.code} for ${type} ${key}`, {
          temporary: entry.fail.code !== 'DNS_REFUSED',
        })
      }
      const records = (entry?.[type] ?? []) as readonly DnsRecordMap[K][]
      return { records, authenticated: false, ttl: 300, nxdomain: entry === undefined }
    },
  }
}
