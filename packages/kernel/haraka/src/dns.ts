import { Resolver } from 'node:dns/promises'
import diagnostics_channel from 'node:diagnostics_channel'
import { domainToASCII } from 'node:url'
import { type DnsAnswer, type DnsRecordMap, type DnsRecordType, type DnsResolver, HarakaError } from '#core'

const TEMPORARY = new Set(['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EREFUSED', 'ECANCELLED'])
const NXDOMAIN = new Set(['ENOTFOUND'])
const EMPTY = new Set(['ENODATA'])

/** `node:diagnostics_channel` names and messages of the system resolver (core `DiagnosticChannels` style). */
export interface DnsChannels {
  /** One lookup: `ok`, `nxdomain`, `nodata`, or `error` with its code. A lookup its caller aborted publishes nothing. */
  'haraka:dns:lookup': {
    readonly type: DnsRecordType
    readonly result: 'ok' | 'nxdomain' | 'nodata' | 'error'
    readonly error?: string
    readonly durationMs: number
  }
}

const lookupChannel = diagnostics_channel.channel('haraka:dns:lookup')

const lookedUp = (
  type: DnsRecordType,
  result: DnsChannels['haraka:dns:lookup']['result'],
  started: number,
  error?: string,
) => {
  if (lookupChannel.hasSubscribers)
    lookupChannel.publish({ type, result, durationMs: performance.now() - started, ...(error && { error }) })
}

/** RFC 5891 §5.3, RFC 6055: DNS carries A-labels. A name the IDNA mapping refuses is left as it is. */
export const dnsName = (name: string): string => domainToASCII(name) || name

const resolversOf = new WeakMap<DnsResolver, Resolver>()

/** The name servers a `systemResolver` asks, in order; null for any other `DnsResolver`. */
export const systemServers = (dns: DnsResolver): string[] | null => resolversOf.get(dns)?.getServers() ?? null

/** The default DNS service: node:dns with the system resolvers. No DNSSEC AD bit, so `authenticated` is false. */
export function systemResolver(resolver = new Resolver()): DnsResolver {
  const answer = <T>(records: readonly T[], nxdomain = false): DnsAnswer<T> => ({
    records,
    authenticated: false,
    ttl: 0,
    nxdomain,
  })
  const lookup = async (name: string, type: DnsRecordType): Promise<unknown[]> => {
    switch (type) {
      case 'A':
        return resolver.resolve4(name)
      case 'AAAA':
        return resolver.resolve6(name)
      case 'MX':
        return resolver.resolveMx(name)
      case 'TXT':
        return (await resolver.resolveTxt(name)).map((parts) => parts.join(''))
      case 'PTR':
        return resolver.resolvePtr(name)
      case 'CNAME':
        return resolver.resolveCname(name)
      case 'NS':
        return resolver.resolveNs(name)
      case 'SRV':
        return resolver.resolveSrv(name)
      case 'SOA':
        return [await resolver.resolveSoa(name)]
      case 'TLSA':
        throw new HarakaError('DNS_UNSUPPORTED', 'TLSA lookups need a DNSSEC-aware resolver', { temporary: false })
    }
  }
  const service: DnsResolver = {
    async resolve<K extends DnsRecordType>(typed: string, type: K, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const name = dnsName(typed)
      const started = lookupChannel.hasSubscribers ? performance.now() : 0
      // an abort stops waiting for this query only: `resolver.cancel()` cancels every query of the shared resolver,
      // so one client hanging up failed the DNS checks of every other session
      const query = lookup(name, type)
      let onAbort = () => {}
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          query.catch(() => {})
          reject(signal?.reason)
        }
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const records = (await (signal ? Promise.race([query, aborted]) : query)) as DnsRecordMap[K][]
        lookedUp(type, 'ok', started)
        return answer(records)
      } catch (err) {
        if (signal?.aborted) throw err
        const code = (err as { code?: string }).code ?? ''
        if (NXDOMAIN.has(code)) {
          lookedUp(type, 'nxdomain', started)
          return answer([], true)
        }
        if (EMPTY.has(code)) {
          lookedUp(type, 'nodata', started)
          return answer([])
        }
        if (err instanceof HarakaError) {
          lookedUp(type, 'error', started, err.code)
          throw err
        }
        const error = `DNS_${code || 'FAILED'}`
        lookedUp(type, 'error', started, error)
        throw new HarakaError(error, `${type} ${name}: ${(err as Error).message}`, {
          temporary: TEMPORARY.has(code),
          cause: err,
        })
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  }
  resolversOf.set(service, resolver)
  return service
}
