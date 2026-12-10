import { type DnsAnswer, type DnsRecordMap, type DnsRecordType, type DnsResolver, HarakaError } from '@haraka/core'

/**
 * A DNS zone in memory, injected as the server's `dnsServiceRef` (the test kit's seam): the onboard doctor reads the
 * records a test publishes, and names under `defer.test` fail temporarily so outbound defers mail to them. `hold`
 * plays a resolver's cache of "no record" answers: held names answer empty until `release`, while `nameServers`, the
 * zone's own servers, answer as published.
 */
export class Zone implements DnsResolver {
  readonly #records = new Map<string, string[]>()
  readonly #held = new Set<string>()

  static readonly DEFER = 'defer.test'

  #key = (name: string, type: string) => `${type.toUpperCase()} ${name.toLowerCase().replace(/\.$/, '')}`

  publish(name: string, type: string, value: string): void {
    const k = this.#key(name, type)
    this.#records.set(k, [...(this.#records.get(k) ?? []).filter((v) => v !== value), value])
  }

  unpublish(name: string, type?: string): void {
    for (const k of [...this.#records.keys()]) {
      const [t, n] = k.split(' ')
      if (n === name.toLowerCase() && (type === undefined || t === type.toUpperCase())) this.#records.delete(k)
    }
  }

  clear(): void {
    this.#records.clear()
    this.#held.clear()
  }

  hold(names: readonly string[]): void {
    for (const n of names) this.#held.add(n.toLowerCase().replace(/\.$/, ''))
  }

  release(): void {
    this.#held.clear()
  }

  readonly nameServers: DnsResolver = { resolve: (name, type) => this.#answer(name, type) }

  async resolve<K extends DnsRecordType>(name: string, type: K): Promise<DnsAnswer<DnsRecordMap[K]>> {
    const n = name.toLowerCase().replace(/\.$/, '')
    // SOA and NS were in the zone before the publish: only the published records' "no record" answers are cached
    if (this.#held.has(n) && type !== 'SOA' && type !== 'NS')
      return { records: [], authenticated: false, ttl: 300, nxdomain: false }
    return this.#answer(n, type)
  }

  async #answer<K extends DnsRecordType>(name: string, type: K): Promise<DnsAnswer<DnsRecordMap[K]>> {
    const n = name.toLowerCase().replace(/\.$/, '')
    if (n === Zone.DEFER || n.endsWith(`.${Zone.DEFER}`))
      throw new HarakaError('DNS_ESERVFAIL', `${type} ${name}: SERVFAIL (test zone)`, { temporary: true })
    const values = this.#records.get(this.#key(n, type))
    const exists = values !== undefined || [...this.#records.keys()].some((k) => k.endsWith(` ${n}`))
    return {
      records: (values ?? []).map((v) => parse(type, v)) as DnsRecordMap[K][],
      authenticated: false,
      ttl: 300,
      nxdomain: !exists,
    }
  }
}

function parse(type: DnsRecordType, value: string): unknown {
  const parts = value.split(/\s+/)
  if (type === 'SOA')
    return { nsname: parts[0] ?? '', hostmaster: parts[1] ?? '', serial: Number(parts[2]), minttl: Number(parts[3]) }
  if (type === 'MX') return { priority: Number(parts[0]), exchange: parts[1] ?? '' }
  if (type === 'SRV')
    return { priority: Number(parts[0]), weight: Number(parts[1]), port: Number(parts[2]), name: parts[3] ?? '' }
  return value
}
