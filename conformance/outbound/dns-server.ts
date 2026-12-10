import dgram from 'node:dgram'
import net from 'node:net'
import {
  DNS_RCODE,
  DNS_TYPES,
  decodeMessage,
  encodeResponse,
  type RData,
  typeName,
  type WireRecord,
} from '@haraka/outbound'

/** A name's records by type; `secure` sets the AD bit on its answers, `bogus` answers SERVFAIL (as a validator does). */
export interface ServedName {
  readonly records?: readonly RData[]
  readonly cname?: string
  readonly secure?: boolean
  readonly bogus?: boolean
  readonly refused?: boolean
  /** The TTL of its records; default 300. */
  readonly ttl?: number
}

export interface DnsServer {
  readonly port: number
  /** Queries seen, as `TYPE name`. */
  readonly queries: string[]
  close(): Promise<void>
}

/**
 * A tiny validating-resolver stand-in on 127.0.0.1 (UDP and TCP, one OS-chosen port): it answers from `zone`, sets AD
 * for secure names, SERVFAIL for bogus ones, and with `truncateUdp` sends TC over UDP so clients retry over TCP.
 */
export async function startDnsServer(
  zone: Readonly<Record<string, ServedName>>,
  opts: {
    readonly truncateUdp?: boolean
    readonly silent?: boolean
    readonly wrongId?: boolean
    /** Default 0: the OS picks one; read it back from `port`. */
    readonly port?: number
    /** Default 127.0.0.1. */
    readonly host?: string
  } = {},
): Promise<DnsServer> {
  const queries: string[] = []
  const host = opts.host ?? '127.0.0.1'
  /** The SOA of the zone holding `name`: a negative answer carries it, as a real server's does (RFC 2308 §3). */
  const soaAbove = (name: string): WireRecord[] => {
    for (let n = name; n; n = n.includes('.') ? n.slice(n.indexOf('.') + 1) : '') {
      const soa = zone[n]?.records?.find((d) => d.type === 'SOA')
      if (soa) return [{ name: n, ttl: zone[n]?.ttl ?? 300, data: soa }]
    }
    return []
  }
  const answer = (query: Buffer, overUdp: boolean): Buffer => {
    const q = decodeMessage(query)
    const qname = q.question?.name ?? ''
    const qtype = q.question?.type ?? 0
    queries.push(`${typeName(qtype) ?? qtype} ${qname}`)
    const base = { id: opts.wrongId ? (q.id + 1) & 0xffff : q.id, question: q.question }
    if (overUdp && opts.truncateUdp)
      return encodeResponse({ ...base, flags: { tc: true, rd: true, ra: true }, answers: [] })
    const answers: WireRecord[] = []
    let name = qname
    let entry = zone[name]
    let secure = entry?.secure ?? false
    for (let hops = 0; entry?.cname && qtype !== DNS_TYPES.CNAME && hops < 8; hops++) {
      answers.push({ name, ttl: 60, data: { type: 'CNAME', name: entry.cname } })
      name = entry.cname
      entry = zone[name]
      secure &&= entry?.secure ?? false
    }
    if (entry?.bogus)
      return encodeResponse({ ...base, flags: { rd: true, ra: true, rcode: DNS_RCODE.SERVFAIL }, answers: [] })
    if (entry?.refused)
      return encodeResponse({ ...base, flags: { rd: true, ra: true, rcode: DNS_RCODE.REFUSED }, answers: [] })
    if (!entry) {
      const flags = { rd: true, ra: true, ad: secure, rcode: DNS_RCODE.NXDOMAIN }
      return encodeResponse({ ...base, flags, answers, authority: soaAbove(name) })
    }
    if (entry.cname && qtype === DNS_TYPES.CNAME)
      answers.push({ name, ttl: 60, data: { type: 'CNAME', name: entry.cname } })
    for (const d of entry.records ?? []) {
      if (d.type !== 'OTHER' && DNS_TYPES[d.type] === qtype) answers.push({ name, ttl: entry.ttl ?? 300, data: d })
    }
    const authority = answers.some((a) => a.name === name) ? [] : soaAbove(name)
    return encodeResponse({ ...base, flags: { rd: true, ra: true, ad: secure }, answers, authority })
  }
  const onTcp = (s: net.Socket) => {
    let buf = Buffer.alloc(0)
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      if (buf.length < 2 || buf.length < 2 + buf.readUInt16BE(0)) return
      const reply = answer(buf.subarray(2, 2 + buf.readUInt16BE(0)), false)
      const len = Buffer.alloc(2)
      len.writeUInt16BE(reply.length)
      s.end(Buffer.concat([len, reply]))
    })
    s.on('error', () => undefined)
  }
  const bound = (s: net.Server | dgram.Socket, start: (ready: () => void) => void) =>
    new Promise<void>((resolve, reject) => {
      s.once('error', reject)
      start(() => {
        s.off('error', reject)
        resolve()
      })
    })
  // the same number for UDP: a client falls back from UDP to TCP on one server address
  const open = async (want: number) => {
    const tcp = net.createServer(onTcp)
    await bound(tcp, (ready) => tcp.listen(want, host, ready))
    const port = (tcp.address() as net.AddressInfo).port
    const udp = dgram.createSocket('udp4')
    udp.on('message', (msg, rinfo) => {
      if (!opts.silent) udp.send(answer(msg, true), rinfo.port, rinfo.address)
    })
    try {
      await bound(udp, (ready) => udp.bind(port, host, ready))
    } catch (err) {
      udp.close()
      await new Promise((resolve) => tcp.close(resolve))
      throw err
    }
    return { tcp, udp, port }
  }
  let server: Awaited<ReturnType<typeof open>> | undefined
  while (!server) {
    try {
      server = await open(opts.port ?? 0)
    } catch (err) {
      // An OS-chosen TCP port's UDP twin can be held by another process (a resolver client's ephemeral port in a
      // parallel test run): choose again.
      if (opts.port || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
    }
  }
  const { tcp, udp, port } = server
  return {
    port,
    queries,
    close: () =>
      new Promise<void>((resolve) => {
        udp.close()
        tcp.close(() => resolve())
      }),
  }
}
