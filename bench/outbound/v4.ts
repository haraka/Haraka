import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createKernel, createLogger, type HookTable, type Logger, ServiceRegistry, type TraceId } from 'haraka/core'
import {
  createFsQueueStore,
  type EnqueueRequest,
  type OutboundHooks,
  type OutboundTransport,
  type QueueStore,
} from 'haraka/queue'
import {
  compileShaping,
  ConnectionPool,
  envelopeAddress,
  MemoryShapingCoordinator,
  OutboundRunner,
  outboundHookTable,
  SHAPING_BASELINE,
  SmtpTransport,
  socketDialer,
  TlsReportCollector,
  TrafficShaper,
} from 'haraka/outbound'
import { bulkEventsSchema, exporterSettings, fileSink, startEventExporter, webhookSink } from 'haraka/bulk-events'
import { addressList } from 'haraka/core/public-net'
import { createConfigLoader } from '@haraka/config/schema'
import { parse } from 'yaml'
import { zoneResolver } from '../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../conformance/outbound/memory-queue.ts'

export interface V4Run {
  /**
   * `fs`: the durable FS queue (fsync on); `fs-nofsync`: the same without fsync, like for like with v3's queue (which
   * never fsyncs); `memory`: the in-memory test store, to separate queue cost from delivery.
   */
  readonly queue?: 'fs' | 'fs-nofsync' | 'memory'
  readonly port: number
  readonly messages: number
  readonly size: number
  readonly concurrency: number
  /** Traffic shaping on, with the shipped rules and no limit below `concurrency`: its cost on the same drain. */
  readonly shaping?: boolean
  /** Delivery event export on (every type): its cost on the same drain, shipping included. */
  readonly events?: boolean
  /** Where export sends the events: an NDJSON file (default), or a webhook to `hookPort` on loopback. */
  readonly eventSink?: 'file' | 'webhook'
  readonly hookPort?: number
}

/** bulk-events.ini defaults: the settings an install gets. */
const eventsConfig = async () => {
  const loader = createConfigLoader(
    { kind: 'objects', objects: {}, env: false },
    createLogger({ sinks: [] }, { scope: 'config' }),
  )
  return { cfg: (await loader.load('bulk-events.ini', bulkEventsSchema)).current().value }
}

export const MESSAGE = (i: number, size: number) =>
  `From: <bench@src.test>\r\nTo: <u${i}@bench.test>\r\nSubject: outbound bench ${i}\r\nMessage-ID: <b${i}@src.test>\r\n\r\n${'x'
    .repeat(76)
    .concat('\r\n')
    .repeat(Math.ceil(size / 78))}`

/** One bench message to `u<i>@bench.test`. */
export const benchRequest = (i: number, size: number): EnqueueRequest => ({
  traceId: `b${i}` as TraceId,
  tenant: null,
  mailFrom: envelopeAddress('bench@src.test'),
  mailParams: {},
  rcpts: [
    {
      address: envelopeAddress(`u${i}@bench.test`),
      params: {},
      destination: { class: 'remote', domain: 'bench.test', transport: 'smtp', relay: null },
    },
  ],
  notes: {},
  origin: { session: null, txn: null, remoteIp: null, auth: null },
  dsn: {},
  body: new Blob([MESSAGE(i, size)]).stream(),
})

/** bench.test's MX is the sink on loopback. */
export const benchDns = () =>
  zoneResolver({
    'bench.test': { MX: [{ exchange: 'mx.bench.test', priority: 10 }] },
    'mx.bench.test': { A: ['127.0.0.1'] },
  })

/** The outbound runner of a bench process, delivering `store` to the sink at `o.port`. */
export function benchRunner(
  store: QueueStore,
  o: { readonly port: number; readonly concurrency: number },
  log: Logger,
  dns = benchDns(),
  shaper: TrafficShaper | null = null,
): { runner: OutboundRunner; pool: ConnectionPool } {
  const pool = new ConnectionPool({ maxMessages: 1000, idleMs: 5000, maxIdlePerKey: o.concurrency })
  const smtp = new SmtpTransport({
    name: 'smtp',
    mode: 'smtp',
    helo: 'bench.v4',
    dns,
    pool,
    localMxOk: true,
    timeouts: { connectMs: 5000, greetingMs: 30_000, commandMs: 30_000, dataEndMs: 30_000 },
    dialer: (target, handler, l, signal) => socketDialer({ ...target, port: o.port }, handler, l, signal),
    ...(shaper && { egress: () => shaper }),
  })
  const runner = new OutboundRunner({
    store,
    kernel: createKernel<OutboundHooks>({
      hooks: outboundHookTable as HookTable<OutboundHooks>,
      plugins: [],
      services: new ServiceRegistry(),
      log,
    }),
    transports: new Map<string, OutboundTransport>([['smtp', smtp]]),
    dns,
    sts: null,
    tlsReports: new TlsReportCollector(),
    settings: () => ({
      me: 'bench.v4',
      maxConnections: o.concurrency,
      maxPerDestination: o.concurrency,
      classLimits: {},
      leaseMs: 600_000,
      pollMs: 1000,
      retryScheduleMs: [60_000],
      maxAgeMs: 86_400_000,
      delayNoticeMs: 0,
      dsnRet: 'HDRS',
      dsnMaxFullBytes: 1 << 20,
      tls: { mode: 'none', verifyDomains: [], noTlsDomains: [], mtaSts: false },
      relay: null,
      quarantineAfterCrashes: 3,
    }),
    log,
    ...(shaper && { shaper: () => shaper }),
  })
  return { runner, pool }
}

/**
 * v4 outbound in this process: a durable FS queue (fsync on) filled first, then drained by the runner to the sink.
 * Reports wall time and this process's CPU for the drain only.
 */
export async function runV4(o: V4Run): Promise<{ ms: number; cpuMs: number; rssMb: number; reused: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-outbound-v4-'))
  try {
    const log = createLogger({ sinks: [], level: 'warn' }, { scope: 'worker:0' })
    const exporter = o.events
      ? await startEventExporter({
          ...exporterSettings((await eventsConfig()).cfg, dir, 0),
          sinks: [
            o.eventSink === 'webhook'
              ? webhookSink({
                  name: 'webhook',
                  url: `http://127.0.0.1:${o.hookPort}/events`,
                  secret: 'bench',
                  timeoutMs: 30_000,
                  allow: addressList(['127.0.0.0/8']),
                })
              : fileSink({ name: 'file', path: path.join(dir, 'events.ndjson'), rotateBytes: 0 }),
          ],
          log,
        })
      : null
    const store =
      o.queue === 'memory'
        ? memoryQueue()
        : createFsQueueStore({ dir, log, exclusive: true, watch: false, fsync: o.queue !== 'fs-nofsync' })
    for (let i = 0; i < o.messages; i++) await store.enqueue(benchRequest(i, o.size))
    const dns = benchDns()
    const backend = new MemoryShapingCoordinator()
    const shaper = o.shaping
      ? new TrafficShaper({
          dns,
          shaping: compileShaping([
            parse(fs.readFileSync(SHAPING_BASELINE, 'utf8')),
            { version: 1, default: { max_connections: o.concurrency, max_deliveries_per_connection: 1000 } },
          ]),
          backend,
          log,
        })
      : null
    const { runner, pool } = benchRunner(store, o, log, dns, shaper)
    const cpu0 = process.cpuUsage()
    const t0 = performance.now()
    runner.start()
    while (runner.counts.delivered + runner.counts.deferred + runner.counts.bounced < o.messages) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const ms = performance.now() - t0
    // shipping is part of export's cost: CPU counts until the sink has every event (the wait for a batch is idle)
    const sink = exporter && (o.eventSink === 'webhook' ? 'webhook' : 'file')
    while (exporter && exporter.backlog(sink as string) > 0) await new Promise((r) => setTimeout(r, 20))
    const cpu = process.cpuUsage(cpu0)
    await runner.drain(1000)
    await exporter?.close(5000)
    await pool.close()
    await store.close()
    shaper?.close()
    backend.close()
    if (runner.counts.delivered !== o.messages)
      throw new Error(`v4 delivered ${runner.counts.delivered} of ${o.messages}`)
    return {
      ms,
      cpuMs: (cpu.user + cpu.system) / 1000,
      rssMb: process.memoryUsage().rss / 2 ** 20,
      reused: pool.reused,
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const o = JSON.parse(process.argv[2] as string) as V4Run
  process.send?.(await runV4(o))
}
