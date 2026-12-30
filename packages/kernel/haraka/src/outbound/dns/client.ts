import dgram from 'node:dgram'
import net from 'node:net'
import { randomInt } from 'node:crypto'
import {
  type Cancellable,
  type DnsAnswer,
  type DnsRecordMap,
  type DnsRecordType,
  type DnsResolver,
  HarakaError,
} from '#core'
import {
  decodeMessage,
  encodeQuery,
  type WireMessage,
  DNS_RCODE,
  type RData,
  DNS_TYPES,
  type TypeName,
} from './wire.ts'
import { dnsName } from '../../dns.ts'

export interface StubResolverOptions {
  /** The validating resolver (Unbound, Knot Resolver, BIND, a local systemd-resolved with DNSSEC=yes). */
  readonly host: string
  readonly port?: number
  readonly timeoutMs?: number
}

const fail = (code: string, text: string, temporary: boolean) => new HarakaError(code, text, { temporary })

/** RFC 5452 §9.1: a reply answers the query only with its id and its question. */
function answer(msg: Buffer, id: number, name: string, type: TypeName): WireMessage | null {
  let m: WireMessage
  try {
    m = decodeMessage(msg)
  } catch {
    return null
  }
  const q = m.question
  return m.id === id && q?.type === DNS_TYPES[type] && q.name === name.toLowerCase().replace(/\.$/, '') ? m : null
}

function udp(
  o: Required<StubResolverOptions>,
  query: Buffer,
  question: { id: number; name: string; type: TypeName },
  signal?: Cancellable,
): Promise<WireMessage> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(net.isIPv6(o.host) ? 'udp6' : 'udp4')
    let settled = false
    const onAbort = () => done(fail('DNS_TIMEOUT', 'aborted', true))
    const done = (err: Error | null, msg?: WireMessage) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ;(signal as AbortSignal | undefined)?.removeEventListener('abort', onAbort)
      sock.close()
      if (err) reject(err)
      else resolve(msg as WireMessage)
    }
    const timer = setTimeout(() => done(fail('DNS_TIMEOUT', `no answer from ${o.host}`, true)), o.timeoutMs)
    ;(signal as AbortSignal | undefined)?.addEventListener('abort', onAbort, { once: true })
    sock.on('error', (err) => done(fail('DNS_SERVFAIL', err.message, true)))
    sock.on('message', (msg) => {
      // a reply to another query, or a spoof attempt, is ignored; the connected socket takes datagrams from the
      // resolver's address and port only
      const m = answer(msg, question.id, question.name, question.type)
      if (m) done(null, m)
    })
    sock.connect(o.port, o.host, () => sock.send(query))
  })
}

function tcp(o: Required<StubResolverOptions>, query: Buffer, signal?: Cancellable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: o.host, port: o.port })
    let buf = Buffer.alloc(0)
    const onAbort = () => done(fail('DNS_TIMEOUT', 'aborted', true))
    const done = (err: Error | null, msg?: Buffer) => {
      clearTimeout(timer)
      ;(signal as AbortSignal | undefined)?.removeEventListener('abort', onAbort)
      sock.destroy()
      if (err) reject(err)
      else resolve(msg as Buffer)
    }
    const timer = setTimeout(() => done(fail('DNS_TIMEOUT', `no answer from ${o.host} over TCP`, true)), o.timeoutMs)
    ;(signal as AbortSignal | undefined)?.addEventListener('abort', onAbort, { once: true })
    sock.on('error', (err) => done(fail('DNS_SERVFAIL', err.message, true)))
    sock.on('connect', () => {
      const len = Buffer.alloc(2)
      len.writeUInt16BE(query.length)
      sock.write(Buffer.concat([len, query]))
    })
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) done(null, buf.subarray(2, 2 + buf.readUInt16BE(0)))
    })
  })
}

function value(type: DnsRecordType, d: RData): unknown {
  switch (d.type) {
    case 'A':
    case 'AAAA':
      return d.address
    case 'NS':
    case 'CNAME':
    case 'PTR':
      return d.name
    case 'MX':
      return { exchange: d.exchange, priority: d.priority }
    case 'TXT':
      return d.text
    case 'SRV':
      return { name: d.name, port: d.port, priority: d.priority, weight: d.weight }
    case 'SOA':
      return { nsname: d.nsname, hostmaster: d.hostmaster, serial: d.serial, minttl: d.minttl }
    case 'TLSA':
      return { usage: d.usage, selector: d.selector, matchingType: d.matchingType, data: d.data }
    default:
      throw new Error(`unexpected ${type}`)
  }
}

/** The records of `type` for `name`, following the CNAME chain inside the answer section. */
function extract<K extends DnsRecordType>(m: WireMessage, name: string, type: K): DnsRecordMap[K][] {
  let target = name.toLowerCase().replace(/\.$/, '')
  for (let hops = 0; hops < 16; hops++) {
    const cname = m.answers.find((a) => a.name === target && a.data.type === 'CNAME')
    if (type === 'CNAME' || !cname) break
    target = (cname.data as { name: string }).name
  }
  return m.answers
    .filter((a) => a.name === target && a.data.type === type)
    .map((a) => value(type, a.data) as DnsRecordMap[K])
}

/**
 * How long a resolver may still answer "no such record" from its cache: the SOA of the authority section, whose TTL a
 * caching resolver counts down (RFC 2308 §3, §5); 0 without one.
 */
function negativeTtl(m: WireMessage): number {
  const soa = m.authority.find((a) => a.data.type === 'SOA')
  return soa?.data.type === 'SOA' ? Math.min(soa.ttl, soa.data.minttl) : 0
}

/**
 * A stub resolver over UDP (TCP when truncated) that reports the AD bit of a validating resolver as
 * `authenticated` (RFC 4035 §3.2.3, RFC 6840 §5.7): the DNS service DANE needs, since node:dns cannot tell. Use it
 * only with a resolver on a trusted path (localhost), as RFC 7672 §1.3 requires.
 */
export function stubResolver(opts: StubResolverOptions): DnsResolver {
  const o: Required<StubResolverOptions> = { port: 53, timeoutMs: 5000, ...opts }
  return {
    async resolve<K extends DnsRecordType>(
      typed: string,
      type: K,
      signal?: Cancellable,
    ): Promise<DnsAnswer<DnsRecordMap[K]>> {
      const name = dnsName(typed)
      if (!(type in DNS_TYPES)) throw fail('DNS_UNSUPPORTED', `type ${type}`, false)
      const id = randomInt(0, 0x10000)
      const query = encodeQuery(id, name, type as TypeName)
      const question = { id, name, type: type as TypeName }
      let m = await udp(o, query, question, signal)
      if (m.flags.tc) {
        const viaTcp = answer(await tcp(o, query, signal), id, name, question.type)
        if (viaTcp === null) throw fail('DNS_SERVFAIL', `${type} ${name}: the TCP answer is to another question`, true)
        m = viaTcp
      }
      if (m.flags.rcode === DNS_RCODE.NXDOMAIN)
        return { records: [], authenticated: m.flags.ad, ttl: negativeTtl(m), nxdomain: true }
      if (m.flags.rcode !== DNS_RCODE.NOERROR) {
        // a validating resolver answers SERVFAIL for bogus data (RFC 4035 §5.5)
        throw fail(
          m.flags.rcode === DNS_RCODE.REFUSED ? 'DNS_REFUSED' : 'DNS_SERVFAIL',
          `${type} ${name}: rcode ${m.flags.rcode}`,
          m.flags.rcode !== DNS_RCODE.REFUSED,
        )
      }
      const records = extract(m, name, type)
      const ttl = Math.min(...m.answers.map((a) => a.ttl), 2 ** 31 - 1)
      return { records, authenticated: m.flags.ad, ttl: records.length ? ttl : negativeTtl(m), nxdomain: false }
    },
  }
}
