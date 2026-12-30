import { type DnsAnswer, type DnsRecordMap, type DnsRecordType, type DnsResolver, HarakaError } from 'haraka/core'

/**
 * A DNS zone in memory, injected as the server's `dnsServiceRef` (the test kit's seam): the onboard doctor reads the
 * records a test publishes, and names under `defer.test` fail temporarily so outbound defers mail to them. `hold`
 * plays a resolver's cache of "no record" answers: held names answer empty until `release`, while `nameServers`, the
 * zone's own servers, answer as published.
 */
export class Zone implements DnsResolver {
  readonly #records = new Map<string, string[]>()
  readonly #standing: [string, string, string][] = []
  readonly #held = new Set<string>()
  readonly #others = new Map<string, OtherResolver>()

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

  /** Like `publish`, and a record `clear` keeps: the server's own host, which tests do not publish. */
  stand(name: string, type: string, value: string): void {
    this.#standing.push([name, type, value])
    this.publish(name, type, value)
  }

  clear(): void {
    this.#records.clear()
    for (const [name, type, value] of this.#standing) this.publish(name, type, value)
    this.release()
  }

  hold(names: readonly string[]): void {
    for (const n of names) this.#held.add(n.toLowerCase().replace(/\.$/, ''))
  }

  release(): void {
    this.forget()
    this.#others.clear()
  }

  /** The server's own resolver is flushed: it asks the name servers again. */
  forget(): void {
    this.#held.clear()
  }

  /** Another recursive resolver, named `label`: it answers as published, except what `holdAt` and `failAt` say. */
  resolver(label: string): DnsResolver {
    return {
      resolve: async (name, type) => {
        const other = this.#others.get(label)
        const n = name.toLowerCase().replace(/\.$/, '')
        if (other?.fail)
          throw new HarakaError(other.fail, `${type} ${n}: ${other.fail} (test resolver ${label})`, {
            temporary: other.fail !== 'DNS_REFUSED',
          })
        if (other?.held.has(n) && type !== 'SOA' && type !== 'NS')
          return { records: [], authenticated: false, ttl: other.ttl, nxdomain: false }
        return this.#answer(n, type)
      },
    }
  }

  /** The cache of resolver `label` holds "no record" for `names`, for `ttl` more seconds. */
  holdAt(label: string, names: readonly string[], ttl: number): void {
    const other = this.#other(label)
    other.ttl = ttl
    for (const n of names) other.held.add(n.toLowerCase().replace(/\.$/, ''))
  }

  /** Resolver `label` answers every query with this failure; null: answers again. `local` is the server's own (this zone). */
  failAt(label: string, fail: OtherResolver['fail'] | null): void {
    this.#other(label).fail = fail ?? undefined
  }

  #other(label: string): OtherResolver {
    const other = this.#others.get(label) ?? { held: new Set<string>(), ttl: 300 }
    this.#others.set(label, other)
    return other
  }

  readonly nameServers: DnsResolver = { resolve: (name, type) => this.#answer(name, type) }

  async resolve<K extends DnsRecordType>(name: string, type: K): Promise<DnsAnswer<DnsRecordMap[K]>> {
    const n = name.toLowerCase().replace(/\.$/, '')
    const failing = this.#others.get('local')?.fail
    if (failing)
      throw new HarakaError(failing, `${type} ${n}: ${failing} (test zone)`, { temporary: failing !== 'DNS_REFUSED' })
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

interface OtherResolver {
  readonly held: Set<string>
  ttl: number
  fail?: 'DNS_SERVFAIL' | 'DNS_TIMEOUT' | 'DNS_REFUSED' | undefined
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
