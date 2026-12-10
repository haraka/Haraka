import type net from 'node:net'
import { type Cancellable, createServiceRef, type DnsRecordType, type DnsResolver, HarakaError } from '@haraka/core'
import { isPublicAddress } from '@haraka/core/public-net'
import { stubResolver } from '@haraka/outbound'
import { detectDnsHost } from './dns-host.ts'

/** The name servers that hold a domain's zone, asked directly. */
export interface Authority {
  readonly zone: string
  /**
   * How long resolvers may cache "no such record" for names in the zone, in seconds: the SOA record's TTL or its
   * MINIMUM field, whichever is lower (RFC 2308 §5).
   */
  readonly negativeTtl: number
  /** Queries the zone's name servers over UDP (TCP when truncated), each query sent afresh: no cache anywhere. */
  readonly dns: DnsResolver
}

/** The authority for `domain`'s zone; null when there is no zone or none of its name servers answers. */
export type AuthorityFinder = (domain: string, signal?: Cancellable) => Promise<Authority | null>

/** Replaces the default `findAuthority` over the server's DNS service (tests). */
export const dnsAuthorityRef = createServiceRef<AuthorityFinder>('onboard.dnsAuthority')

export interface AuthorityOptions {
  /** Default 53. */
  readonly port?: number
  /** Per query and name server; default 2 s, so that one dead server leaves time to ask the next. */
  readonly timeoutMs?: number
  /** Non-public addresses a name server may have (tests on loopback). */
  readonly allow?: net.BlockList
}

/** Each query goes to the zone's name servers in turn until one answers. */
function nameServers(addresses: readonly string[], o: AuthorityOptions): DnsResolver {
  const servers = addresses.map((host) => stubResolver({ host, port: o.port ?? 53, timeoutMs: o.timeoutMs ?? 2000 }))
  return {
    async resolve<K extends DnsRecordType>(name: string, type: K, signal?: Cancellable) {
      let last: unknown
      for (const server of servers) {
        try {
          return await server.resolve(name, type, signal)
        } catch (err) {
          last = err
          if ((signal as AbortSignal | undefined)?.aborted) break
        }
      }
      throw last
    },
  }
}

/**
 * Finds the zone and its name servers through `dns` (the recursive path), then asks those servers directly. A name
 * server at a non-public address is never asked: the NS records are whatever the domain's owner sets.
 */
export function findAuthority(dns: DnsResolver, o: AuthorityOptions = {}): AuthorityFinder {
  return async (domain, signal) => {
    const host = await detectDnsHost(domain, dns, signal)
    if (host.zone === null) return null
    const addresses: string[] = []
    // IPv4 first: a server without an IPv6 route would wait out a timeout on each IPv6 address
    for (const type of ['A', 'AAAA'] as const)
      for (const ns of new Set([...host.nameservers, host.primary as string])) {
        const found = await dns.resolve(ns, type, signal).catch(() => ({ records: [] as string[] }))
        addresses.push(...found.records.filter((ip) => isPublicAddress(ip, o.allow)))
      }
    if (addresses.length === 0) return null
    const servers = nameServers(addresses, o)
    const soa = await servers.resolve(host.zone, 'SOA', signal).catch(() => null)
    const record = soa?.records[0]
    if (!record) return null
    return { zone: host.zone, negativeTtl: Math.min((soa as { ttl: number }).ttl, record.minttl), dns: servers }
  }
}

/**
 * Names inside the zone, answered by its name servers; any other name is refused. A check before the records are
 * published goes through this: asked through the server's resolver, it would leave "no record" answers in that cache,
 * hiding the records for up to the zone's negative TTL once they are published.
 */
export function authoritativeOnly(authority: Authority): DnsResolver {
  const inZone = (name: string) => {
    const n = name.toLowerCase().replace(/\.$/, '')
    return n === authority.zone || n.endsWith(`.${authority.zone}`)
  }
  return {
    async resolve<K extends DnsRecordType>(name: string, type: K, signal?: Cancellable) {
      if (!inZone(name))
        throw new HarakaError(
          'DNS_REFUSED',
          `${name} is outside the ${authority.zone} zone: not checked before publishing`,
          {
            temporary: false,
          },
        )
      return authority.dns.resolve(name, type, signal)
    },
  }
}
