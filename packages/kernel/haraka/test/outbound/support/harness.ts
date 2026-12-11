import type { AnyPluginDefinition, DnsResolver, EsmtpParams, HookTable, TraceId } from '#core'
import type { Destination, OutboundHooks, OutboundTransport, QueueItem, QueueStore } from '#queue'
import { createTestKernel } from '@haraka/testing'
import { memoryQueue } from '../../../../../../conformance/outbound/memory-queue.ts'
import { testCerts } from '../../../../../../conformance/outbound/sink.ts'
import { type Zone, zoneResolver } from '../../../../../../conformance/outbound/fake-dns.ts'
import {
  ConnectionPool,
  envelopeAddress,
  OutboundRunner,
  outboundHookTable,
  compileShaping,
  MemoryShapingCoordinator,
  type RunnerSettings,
  type ShapingBackend,
  type StsFetch,
  StsResolver,
  SmtpTransport,
  socketDialer,
  type TlsHostLists,
  TlsReportCollector,
  TrafficShaper,
} from '../../../src/outbound/index.ts'

export const settings = (over: Partial<RunnerSettings> = {}): RunnerSettings => ({
  me: 'out.test',
  maxConnections: 20,
  maxPerDestination: 5,
  classLimits: { dsn: 2 },
  leaseMs: 30_000,
  pollMs: 50,
  retryScheduleMs: [40, 40, 40],
  maxAgeMs: 3_600_000,
  delayNoticeMs: 0,
  dsnRet: 'HDRS',
  dsnMaxFullBytes: 1 << 20,
  tls: { mode: 'opportunistic', verifyDomains: [], noTlsDomains: [], mtaSts: true },
  relay: null,
  quarantineAfterCrashes: 3,
  ...over,
})

export interface HarnessOptions {
  readonly zone: Zone
  readonly plugins?: readonly AnyPluginDefinition[]
  readonly settings?: Partial<RunnerSettings>
  readonly stsFetch?: StsFetch
  readonly transports?: readonly OutboundTransport[]
  /** Port to dial instead of 25, by MX name; `*` for every other host. */
  readonly ports?: Readonly<Record<string, number>>
  readonly pool?: { maxMessages?: number; idleMs?: number }
  readonly lmtp?: boolean
  readonly onLine?: (line: string) => void
  readonly dane?: DnsResolver
  readonly tlsHosts?: TlsHostLists
  readonly clientCert?: { readonly key: string; readonly cert: string }
  /** Speak implicit TLS to every MX. */
  readonly implicitTls?: boolean
  /** Dial without the source address (sources with documentation addresses, told apart by their EHLO names). */
  readonly dropLocalAddress?: boolean
  /** Traffic shaping on, with this rules document over nothing (no baseline). */
  readonly shaping?: object
  readonly shapingBackend?: ShapingBackend
  /** The shaper's clock. */
  readonly shapingNow?: () => number
  /** A queue other runners share (`nodes > 1`), or this worker's part of one; its owner closes it. */
  readonly store?: QueueStore
  /** This runner as worker `worker` of `of` (`smtp.ini nodes`), sharing the host's shaping limits. */
  readonly workers?: { readonly worker: number; readonly of: number }
}

/** A runner on the real kernel, a memory queue, a zone resolver and the SMTP transport dialling `port` on every MX. */
export function harness(opts: HarnessOptions) {
  const dns = zoneResolver(opts.zone)
  const store = opts.store ?? memoryQueue()
  const kit = createTestKernel<OutboundHooks>({
    hooks: outboundHookTable as HookTable<OutboundHooks>,
    plugins: opts.plugins ?? [],
    ...(opts.onLine && { onLine: opts.onLine }),
  })
  const backend = opts.shapingBackend ?? new MemoryShapingCoordinator()
  const shaper = opts.shaping
    ? new TrafficShaper({
        dns,
        shaping: compileShaping([{ version: 1, ...opts.shaping }]),
        backend,
        log: kit.log,
        ...(opts.shapingNow && { now: opts.shapingNow }),
        ...(opts.workers && { worker: opts.workers.worker, workers: opts.workers.of }),
      })
    : null
  const pool = new ConnectionPool({
    maxMessages: opts.pool?.maxMessages ?? 100,
    idleMs: opts.pool?.idleMs ?? 2000,
    maxIdlePerKey: 5,
  })
  const transport = (name: string, mode: 'smtp' | 'lmtp') =>
    new SmtpTransport({
      name,
      mode,
      helo: 'out.test',
      dns,
      pool,
      localMxOk: true,
      timeouts: { connectMs: 2000, greetingMs: 2000, commandMs: 2000, dataEndMs: 2000 },
      ca: [testCerts.ca],
      ...(opts.dane && { dane: opts.dane }),
      ...(opts.clientCert && { clientCert: opts.clientCert }),
      ...(opts.implicitTls && { implicitTls: () => true }),
      ...(opts.tlsHosts && { tlsHosts: () => opts.tlsHosts as TlsHostLists }),
      ...(shaper && { egress: () => shaper }),
      dialer: ({ localAddress, ...target }, handler, log, signal) =>
        socketDialer(
          {
            ...target,
            ...(localAddress && !opts.dropLocalAddress && { localAddress }),
            port: opts.ports?.[target.servername] ?? opts.ports?.['*'] ?? target.port,
          },
          handler,
          log,
          signal,
        ),
    })
  const transports = new Map<string, OutboundTransport>([
    ['smtp', transport('smtp', 'smtp')],
    ['lmtp', transport('lmtp', 'lmtp')],
  ])
  for (const t of opts.transports ?? []) transports.set(t.name, t)
  const reports = new TlsReportCollector()
  const sts = new StsResolver({
    dns,
    fetch: opts.stsFetch ?? (() => Promise.reject(new Error('no MTA-STS server'))),
  })
  const s = settings(opts.settings)
  const runner = new OutboundRunner({
    store,
    kernel: kit.kernel,
    transports,
    dns,
    sts,
    tlsReports: reports,
    settings: () => s,
    log: kit.log,
    random: () => 0.5,
    ...(shaper && { shaper: () => shaper }),
  })
  return {
    dns,
    // a test that passes its own store keeps its own handle on it
    store: store as ReturnType<typeof memoryQueue>,
    kit,
    pool,
    runner,
    reports,
    shaper,
    backend,
    async close() {
      await runner.drain(100)
      await pool.close()
      if (!opts.store) await store.close()
      shaper?.close()
      backend.close()
    },
  }
}

export interface Mail {
  readonly from?: string
  readonly to: readonly string[]
  readonly body?: string
  readonly mailParams?: EsmtpParams
  readonly rcptParams?: EsmtpParams
  readonly dsn?: QueueItem['dsn']
  readonly destination?: Partial<Destination>
  readonly txn?: string
  readonly tenant?: string
  readonly campaign?: string
  readonly pool?: string
  readonly notes?: QueueItem['notes']
  /** Set for mail received over SMTP; null (the default) for mail made here. */
  readonly remoteIp?: string
  /** The sender authenticated (SMTP AUTH). */
  readonly auth?: boolean
}

export const message = (subject = 'hello') =>
  `From: <a@src.test>\r\nTo: <b@example.test>\r\nSubject: ${subject}\r\nMessage-ID: <m1@src.test>\r\n\r\nbody line\r\n.leading dot\r\n`

export async function enqueue(store: QueueStore, mail: Mail) {
  const body = Buffer.from(mail.body ?? message())
  return store.enqueue({
    traceId: 'trace-1' as TraceId,
    tenant: (mail.tenant ?? null) as QueueItem['tenant'],
    ...(mail.campaign && { campaign: mail.campaign }),
    ...(mail.pool && { pool: mail.pool }),
    mailFrom: envelopeAddress(mail.from ?? 'a@src.test'),
    mailParams: mail.mailParams ?? {},
    rcpts: mail.to.map((to) => {
      const address = envelopeAddress(to)
      return {
        address,
        params: mail.rcptParams ?? {},
        destination: {
          class: 'remote',
          domain: address.host as string,
          transport: 'smtp',
          relay: null,
          ...mail.destination,
        },
      }
    }),
    notes: mail.notes ?? {},
    origin: {
      session: null,
      txn: (mail.txn ?? null) as QueueItem['origin']['txn'],
      remoteIp: mail.remoteIp ?? null,
      auth: mail.auth ? ({ user: 'sender', mechanism: 'PLAIN' } as unknown as QueueItem['origin']['auth']) : null,
    },
    dsn: mail.dsn ?? {},
    body: new ReadableStream({
      start(c) {
        c.enqueue(body)
        c.close()
      },
    }),
  })
}
