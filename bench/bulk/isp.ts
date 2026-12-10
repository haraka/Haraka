import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type net from 'node:net'
import { parseArgs } from 'node:util'
import type { Reply } from '@haraka/core'
import type { RData } from '@haraka/outbound'
import { type DnsServer, type ServedName, startDnsServer } from '../../conformance/outbound/dns-server.ts'
import type { Zone } from '../../conformance/outbound/fake-dns.ts'
import { type IspSink, type IspSite, startIspSink } from '../../conformance/outbound/isp-sink.ts'
import { type IspLimits, SITES } from './profile.ts'

/** One second of one site: accepted, refused (421), deferred (451), most connections open. */
export type Second = [sec: number, accepted: number, refused: number, deferred: number, open: number]

export interface SiteStats {
  readonly limits: IspLimits
  readonly accepted: number
  readonly refusedRate: number
  readonly refusedConnections: number
  readonly deferred: number
  /** Recipients accepted more than once. */
  readonly duplicates: number
  readonly connections: number
  readonly peak: number
  /** Epoch ms of the first and the last accepted recipient since the reset. */
  readonly first: number | null
  readonly last: number | null
  /** Seconds since the reset, those with traffic only. */
  readonly series: readonly Second[]
}

export interface IspStats {
  readonly reset: number
  readonly now: number
  /** Accepted recipients, over every site. */
  readonly count: number
  readonly first: number | null
  readonly last: number | null
  readonly sites: Readonly<Record<string, SiteStats>>
  /** Event export batches the webhook received, and their NDJSON lines (events). */
  readonly events: { readonly batches: number; readonly lines: number }
  /** Limit changes since the reset, with the ISP's own time: the reaction scenarios' event start and end. */
  readonly changes: readonly { readonly at: number; readonly change: Partial<IspLimits> & { site?: string } }[]
}

export interface BulkIsp {
  readonly sink: IspSink
  readonly dns: DnsServer
  readonly controlPort: number
  /** The event export webhook (HTTPS, POST any path); 0 without `events`. */
  readonly eventsPort: number
  stats(): IspStats
  reset(): void
  /** Changes the limits of one site, or of every site. */
  limit(change: Partial<IspLimits> & { readonly site?: string }): void
  close(): Promise<void>
}

const reply = (code: number, enhanced: string, text: string): Reply => ({ code, enhanced, lines: [text] }) as Reply
const RATE = reply(421, '4.7.28', 'unusual rate of mail, slow down')
const CONNECTIONS = reply(421, '4.7.0', 'too many connections from your IP')
const LATER = reply(451, '4.3.0', 'temporary failure, try again later')

/** FNV-1a: a recipient's place in the deferral share, the same on every run. */
function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}

/** The isp-sink zone as DNS answers: MX records and the MX hosts' A records. */
export function servedZone(zone: Zone): Record<string, ServedName> {
  const out: Record<string, ServedName> = {}
  for (const [name, e] of Object.entries(zone)) {
    const records: RData[] = [
      ...(e.A ?? []).map((address) => ({ type: 'A' as const, address })),
      ...(e.MX ?? []).map((m) => ({ type: 'MX' as const, priority: m.priority, exchange: m.exchange })),
    ]
    out[name] = { records }
  }
  return out
}

/**
 * The simulated ISP of the bulk comparison (bench/ec2/bulk.sh), on the load generator: the provider sites of
 * `profile.ts`, each an SMTP listener on its own address (port 25 by default, as a real MX), a DNS server for their
 * domains, and a control port. Each site enforces its `IspLimits` and records every second's outcomes, which
 * `analyse.ts` turns into the sender's rate, its connection peak and its reaction to throttling.
 */
export async function startBulkIsp(o: {
  readonly addresses: Readonly<Record<string, string>>
  readonly smtpPort?: number
  readonly dnsHost: string
  readonly dnsPort?: number
  readonly controlHost: string
  readonly controlPort?: number
  /** More A records, e.g. the webhook's name: its certificate names a host, not an address. */
  readonly hosts?: Readonly<Record<string, string>>
  /** A webhook receiver for v4's event export, which only sends over https. */
  readonly events?: { readonly host: string; readonly port: number; readonly cert: string; readonly key: string }
  readonly now?: () => number
}): Promise<BulkIsp> {
  const now = o.now ?? Date.now
  const sink = await startIspSink(
    SITES.map((s) => ({ ...s, address: o.addresses[s.name] ?? '127.0.0.1', port: o.smtpPort ?? 0 })),
  )
  const hosts = Object.fromEntries(Object.entries(o.hosts ?? {}).map(([name, address]) => [name, { A: [address] }]))
  const dns = await startDnsServer(servedZone({ ...sink.zone, ...hosts }), { host: o.dnsHost, port: o.dnsPort ?? 0 })
  let reset = now()
  let changes: IspStats['changes'] = []
  let events = { batches: 0, lines: 0 }
  interface State {
    site: IspSite
    limits: IspLimits
    tokens: number
    refilled: number
    accepted: number
    refusedRate: number
    refusedConnections: number
    deferred: number
    duplicates: number
    connections0: number
    first: number | null
    last: number | null
    seconds: Map<number, Second>
    seen: Set<string>
    delivered: Set<string>
  }
  const states = new Map<string, State>()
  const fresh = (site: IspSite, limits: IspLimits): State => ({
    site,
    limits,
    tokens: limits.rate,
    refilled: now(),
    accepted: 0,
    refusedRate: 0,
    refusedConnections: 0,
    deferred: 0,
    duplicates: 0,
    connections0: site.stats.connections,
    first: null,
    last: null,
    seconds: new Map(),
    seen: new Set(),
    delivered: new Set(),
  })
  const off: IspLimits = { rate: 0, connections: 0, deferPct: 0, deferAll: false }
  for (const [name, site] of sink.sites) {
    states.set(name, fresh(site, off))
    const pending = new WeakMap<object, string[]>()
    const second = (s: State): Second => {
      const sec = Math.floor((now() - reset) / 1000)
      let b = s.seconds.get(sec)
      if (!b) {
        b = [sec, 0, 0, 0, 0]
        s.seconds.set(sec, b)
      }
      b[4] = Math.max(b[4], site.stats.open)
      return b
    }
    site.behaviour = (cmd, session, arg) => {
      const s = states.get(name) as State
      const b = second(s)
      const { limits } = s
      if (cmd === 'MAIL') {
        pending.set(session, [])
        if (limits.connections && site.stats.open > limits.connections) {
          s.refusedConnections++
          b[2]++
          return CONNECTIONS
        }
        return undefined
      }
      if (cmd === 'RCPT') {
        const rcpt = arg.replace(/^<|>.*$/g, '').toLowerCase()
        if (limits.deferAll || (!s.seen.has(rcpt) && hash(rcpt) % 10_000 < limits.deferPct * 100)) {
          s.seen.add(rcpt)
          s.deferred++
          b[3]++
          return LATER
        }
        if (limits.rate) {
          const t = now()
          s.tokens = Math.min(limits.rate, s.tokens + ((t - s.refilled) * limits.rate) / 1000)
          s.refilled = t
          if (s.tokens < 1) {
            s.refusedRate++
            b[2]++
            return RATE
          }
          s.tokens--
        }
        // the sink answers RCPT before MAIL itself
        ;(pending.get(session) as string[]).push(rcpt)
        return undefined
      }
      for (const rcpt of pending.get(session) as string[]) {
        if (s.delivered.has(rcpt)) s.duplicates++
        else s.delivered.add(rcpt)
        s.accepted++
        b[1]++
      }
      s.first ??= now()
      s.last = now()
      return undefined
    }
  }

  const doReset = () => {
    reset = now()
    changes = []
    events = { batches: 0, lines: 0 }
    for (const [name, s] of states) {
      s.site.stats.peak = s.site.stats.open
      states.set(name, fresh(s.site, s.limits))
    }
  }
  const stats = (): IspStats => {
    const sites: Record<string, SiteStats> = {}
    let count = 0
    let first: number | null = null
    let last: number | null = null
    for (const [name, s] of states) {
      count += s.accepted
      if (s.first !== null) first = Math.min(first ?? s.first, s.first)
      if (s.last !== null) last = Math.max(last ?? s.last, s.last)
      sites[name] = {
        limits: s.limits,
        accepted: s.accepted,
        refusedRate: s.refusedRate,
        refusedConnections: s.refusedConnections,
        deferred: s.deferred,
        duplicates: s.duplicates,
        connections: s.site.stats.connections - s.connections0,
        peak: s.site.stats.peak,
        first: s.first,
        last: s.last,
        series: [...s.seconds.values()].sort((a, b) => a[0] - b[0]),
      }
    }
    return { reset, now: now(), count, first, last, sites, events, changes }
  }
  const limit = (change: Partial<IspLimits> & { readonly site?: string }) => {
    const { site, ...l } = change
    changes = [...changes, { at: now(), change }]
    for (const [name, s] of states) {
      if (site && site !== name) continue
      s.limits = { ...s.limits, ...l }
      s.tokens = s.limits.rate
      s.refilled = now()
    }
  }

  const control = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    try {
      if (req.method === 'POST' && req.url === '/reset') doReset()
      else if (req.method === 'POST' && req.url === '/limits') limit(JSON.parse(body))
      else if (req.method !== 'GET') {
        res.writeHead(405).end()
        return
      }
    } catch (err) {
      res.writeHead(400).end((err as Error).message)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(stats()))
  })
  await new Promise<void>((resolve) => control.listen(o.controlPort ?? 0, o.controlHost, resolve))
  const ev = o.events
  const webhook = ev
    ? https.createServer({ cert: fs.readFileSync(ev.cert), key: fs.readFileSync(ev.key) }, async (req, res) => {
        let lines = 0
        for await (const chunk of req) for (const b of chunk as Buffer) if (b === 10) lines++
        events = { batches: events.batches + 1, lines: events.lines + lines }
        res.writeHead(204).end()
      })
    : null
  if (webhook && ev) await new Promise<void>((resolve) => webhook.listen(ev.port, ev.host, resolve))
  return {
    sink,
    dns,
    controlPort: (control.address() as net.AddressInfo).port,
    eventsPort: webhook ? (webhook.address() as net.AddressInfo).port : 0,
    stats,
    reset: doReset,
    limit,
    close: async () => {
      await new Promise((r) => control.close(r))
      if (webhook) await new Promise((r) => webhook.close(r))
      await Promise.all([sink.close(), dns.close()])
    },
  }
}

/**
 * `node bench/bulk/isp.ts --sites gmail=10.0.0.6,outlook=10.0.0.7,yahoo=10.0.0.8 --dns-host 10.0.0.5 [--dns-port 53]
 * [--smtp-port 25] [--control-port 2601] [--events-port 2602 --tls-cert <pem> --tls-key <pem>]
 * [--host-record bench.test=10.0.0.5]...`: prints a ready line, runs until killed. Sites without an address listen
 * on 127.0.0.1.
 */
export async function main(argv: string[], out: { write(t: string): unknown } = process.stdout): Promise<BulkIsp> {
  const { values } = parseArgs({
    args: argv,
    options: {
      sites: { type: 'string', default: '' },
      'dns-host': { type: 'string', default: '127.0.0.1' },
      'dns-port': { type: 'string', default: '53' },
      'smtp-port': { type: 'string', default: '25' },
      'control-host': { type: 'string', default: '0.0.0.0' },
      'control-port': { type: 'string', default: '2601' },
      'events-port': { type: 'string' },
      'tls-cert': { type: 'string', default: '' },
      'tls-key': { type: 'string', default: '' },
      'host-record': { type: 'string', multiple: true, default: [] },
    },
  })
  const pairs = (list: readonly string[]) => Object.fromEntries(list.map((pair) => pair.split('=') as [string, string]))
  const addresses = pairs(values.sites.split(',').filter(Boolean))
  const isp = await startBulkIsp({
    addresses,
    smtpPort: Number(values['smtp-port']),
    dnsHost: values['dns-host'],
    dnsPort: Number(values['dns-port']),
    controlHost: values['control-host'],
    controlPort: Number(values['control-port']),
    hosts: pairs(values['host-record']),
    ...(values['events-port'] && {
      events: {
        host: values['control-host'],
        port: Number(values['events-port']),
        cert: values['tls-cert'],
        key: values['tls-key'],
      },
    }),
  })
  const ports = Object.fromEntries([...isp.sink.sites].map(([n, s]) => [n, s.port]))
  out.write(
    `${JSON.stringify({ ready: true, dns: isp.dns.port, control: isp.controlPort, events: isp.eventsPort, ports })}\n`,
  )
  return isp
}

if (import.meta.main) await main(process.argv.slice(2))
