import { createKernel, createLogger, type HookTable, jsonSink, ServiceRegistry, type TraceId } from '@haraka/core'
import type { DeliveryReport, OutboundHooks, OutboundTransport } from '@haraka/queue'
import { definePluginFor } from '@haraka/core'
import {
  ConnectionPool,
  envelopeAddress,
  OutboundRunner,
  outboundHookTable,
  SmtpTransport,
  socketDialer,
  StsResolver,
  TlsReportCollector,
} from '@haraka/outbound'
import { zoneResolver } from './fake-dns.ts'
import { memoryQueue } from './memory-queue.ts'
import { testCerts } from './sink.ts'

export interface ScenarioResult {
  readonly events: string[]
  readonly reports: DeliveryReport[]
  readonly reused: number
  readonly lines: string[]
}

const MESSAGE = (subject: string) =>
  Buffer.from(
    `From: Bob <bob@example.test>\r\nTo: <carol@example.test>\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nGrüße aus Haraka v4\r\n.a dot line\r\n`,
  )

/**
 * The black-box outbound scenario: one message to two users and an unknown one (8-bit, verified STARTTLS), then a
 * second message on the same connection, and the bounce for the unknown user back to the sender. Runs against any
 * server for `example.test` on 127.0.0.1:`port` that knows `bob` and `carol` (Postfix in a container, or the sink).
 */
export async function runScenario(port: number, timeoutMs = 30_000): Promise<ScenarioResult> {
  const lines: string[] = []
  const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'info' }, { scope: 'worker:0' })
  const dns = zoneResolver({
    'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
    'mx.example.test': { A: ['127.0.0.1'] },
  })
  const store = memoryQueue()
  const events: string[] = []
  const reports: DeliveryReport[] = []
  const recorder = definePluginFor<OutboundHooks>()({
    name: 'recorder',
    hooks: {
      delivered: (_c, r) => {
        reports.push(r)
        events.push(`delivered:${r.delivered.map((d) => d.address.address)}`)
      },
      bounce: (_c, e, rcpts) => void events.push(`bounce:${rcpts.map((d) => d.address.address)}:${e.code}`),
      deferred: (_c, info) => void events.push(`deferred:${info.rcpts.map((d) => d.address.address)}:${info.error}`),
    },
  })
  const services = new ServiceRegistry()
  const kernel = createKernel<OutboundHooks>({
    hooks: outboundHookTable as HookTable<OutboundHooks>,
    plugins: [
      {
        binding: {
          plugin: 'recorder' as never,
          scope: { kind: 'server', name: '*' },
          args: {},
          position: 0,
          legacy: false,
        },
        definition: recorder,
        config: {},
      },
    ],
    services,
    log,
  })
  const pool = new ConnectionPool({ maxMessages: 10, idleMs: 5000, maxIdlePerKey: 1 })
  const smtp = new SmtpTransport({
    name: 'smtp',
    mode: 'smtp',
    helo: 'out.test',
    dns,
    pool,
    localMxOk: true,
    timeouts: { connectMs: 5000, greetingMs: 10_000, commandMs: 10_000, dataEndMs: 10_000 },
    ca: [testCerts.ca],
    dialer: (target, handler, l, signal) => socketDialer({ ...target, port }, handler, l, signal),
  })
  const runner = new OutboundRunner({
    store,
    kernel,
    transports: new Map<string, OutboundTransport>([['smtp', smtp]]),
    dns,
    sts: new StsResolver({ dns, fetch: () => Promise.reject(new Error('none')) }),
    tlsReports: new TlsReportCollector(),
    settings: () => ({
      me: 'out.test',
      maxConnections: 4,
      maxPerDestination: 1,
      classLimits: {},
      leaseMs: 60_000,
      pollMs: 200,
      retryScheduleMs: [60_000],
      maxAgeMs: 3_600_000,
      delayNoticeMs: 0,
      dsnRet: 'HDRS',
      dsnMaxFullBytes: 1 << 20,
      tls: { mode: 'verify', verifyDomains: [], noTlsDomains: [], mtaSts: false },
      relay: null,
      quarantineAfterCrashes: 3,
    }),
    log,
  })
  const enqueue = (subject: string, to: string[]) =>
    store.enqueue({
      traceId: `scenario-${subject}` as TraceId,
      tenant: null,
      mailFrom: envelopeAddress('bob@example.test'),
      mailParams: { BODY: '8BITMIME' },
      rcpts: to.map((t) => ({
        address: envelopeAddress(t),
        params: {},
        destination: { class: 'remote', domain: 'example.test', transport: 'smtp', relay: null },
      })),
      notes: {},
      origin: { session: null, txn: null, remoteIp: null, auth: null },
      dsn: {},
      body: new ReadableStream({
        start(c) {
          c.enqueue(MESSAGE(subject))
          c.close()
        },
      }),
    })
  await enqueue('first', ['bob@example.test', 'carol@example.test', 'nosuchuser@example.test'])
  await enqueue('second', ['bob@example.test'])
  runner.start()
  const end = Date.now() + timeoutMs
  while (store.size > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
  await runner.drain(1000)
  await pool.close()
  await store.close()
  return { events, reports, reused: pool.reused, lines }
}
