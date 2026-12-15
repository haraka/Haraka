import diagnostics_channel from 'node:diagnostics_channel'
import type { LocalDeliveryChannels, QueueStats } from '#queue'
import type { AuthChannels } from '#sasl'
import type { BanChannels } from '#ban'
import type { DkimSignChannels, OutboundChannels } from '#outbound'
import type {
  Counter,
  DecidedBy,
  DiagnosticChannels,
  Gauge,
  Histogram,
  MaybePromise,
  MetricLabels,
  Metrics,
  Reply,
} from '#core'
import type { WireChannels } from '#wire'
import type { CertificateExpiry } from './cert-stores.ts'
import type { DnsChannels } from './dns.ts'
import { openSpoolBytes } from '#core/spool'
import { collectProcessMetrics } from './process-metrics.ts'

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]

const key = (labels: MetricLabels | undefined, names: readonly string[]) =>
  names.map((n) => labels?.[n] ?? '').join('\u0000')

/**
 * Series one family keeps. A label value a client chooses (a command verb, a method name) would otherwise add a
 * series per value, held for the life of the process and rendered at every scrape; past the cap new label sets fold
 * into one series whose every label is `other`.
 */
export const MAX_SERIES = 10_000

const seriesKey = (
  series: ReadonlyMap<string, unknown>,
  labels: MetricLabels | undefined,
  names: readonly string[],
) => {
  const k = key(labels, names)
  return series.size < MAX_SERIES || series.has(k) ? k : names.map(() => 'other').join('\u0000')
}

const escapeLabel = (v: string) => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')

const labelText = (names: readonly string[], values: readonly string[], extra = '') => {
  const parts = names.map((n, i) => `${n}="${escapeLabel(values[i] as string)}"`)
  if (extra) parts.push(extra)
  return parts.length ? `{${parts.join(',')}}` : ''
}

export type MetricFamilySnapshot =
  | {
      readonly name: string
      readonly help: string
      readonly type: 'counter' | 'gauge'
      readonly labels: readonly string[]
      readonly values: readonly [string, number][]
      /** A gauge read per process whose merged value is the largest, not the sum (the oldest queued item's age). */
      readonly merge?: 'max'
    }
  | {
      readonly name: string
      readonly help: string
      readonly type: 'histogram'
      readonly labels: readonly string[]
      readonly buckets: readonly number[]
      readonly series: readonly [
        string,
        { readonly counts: readonly number[]; readonly sum: number; readonly count: number },
      ][]
    }

export type MetricsSnapshot = readonly MetricFamilySnapshot[]

interface Family {
  readonly name: string
  readonly help: string
  readonly type: 'counter' | 'gauge' | 'histogram'
  readonly labels: readonly string[]
  snapshot(): MetricFamilySnapshot
}

/** A gauge whose series may all be cleared, for one rebuilt at every scrape. */
export interface ResettableGauge extends Gauge {
  reset(): void
}

export type GaugeOptions = { readonly merge?: 'max' }

class CounterFamily implements Family, Counter, Gauge {
  readonly type: 'counter' | 'gauge'
  readonly values = new Map<string, number>()
  readonly name: string
  readonly help: string
  readonly labels: readonly string[]
  readonly #merge: GaugeOptions['merge']
  constructor(
    name: string,
    help: string,
    labels: readonly string[],
    type: 'counter' | 'gauge',
    merge: GaugeOptions['merge'] = undefined,
  ) {
    this.name = name
    this.help = help
    this.labels = labels
    this.type = type
    this.#merge = merge
  }
  inc(labels?: MetricLabels, by = 1): void {
    const k = seriesKey(this.values, labels, this.labels)
    this.values.set(k, (this.values.get(k) ?? 0) + by)
  }
  dec(labels?: MetricLabels, by = 1): void {
    this.inc(labels, -by)
  }
  set(value: number, labels?: MetricLabels): void {
    this.values.set(seriesKey(this.values, labels, this.labels), value)
  }
  reset(): void {
    this.values.clear()
  }
  snapshot(): MetricFamilySnapshot {
    return {
      name: this.name,
      help: this.help,
      type: this.type,
      labels: this.labels,
      values: [...this.values.entries()],
      ...(this.#merge === undefined ? {} : { merge: this.#merge }),
    }
  }
}

class HistogramFamily implements Family, Histogram {
  readonly type = 'histogram' as const
  readonly series = new Map<string, { counts: number[]; sum: number; count: number }>()
  readonly name: string
  readonly help: string
  readonly labels: readonly string[]
  readonly buckets: readonly number[]
  constructor(name: string, help: string, buckets: readonly number[], labels: readonly string[]) {
    this.name = name
    this.help = help
    this.buckets = buckets
    this.labels = labels
  }
  observe(value: number, labels?: MetricLabels): void {
    const k = seriesKey(this.series, labels, this.labels)
    let s = this.series.get(k)
    if (s === undefined) {
      s = { counts: this.buckets.map(() => 0), sum: 0, count: 0 }
      this.series.set(k, s)
    }
    for (let i = 0; i < this.buckets.length; i++) if (value <= (this.buckets[i] as number)) (s.counts[i] as number)++
    s.sum += value
    s.count++
  }
  snapshot(): MetricFamilySnapshot {
    return {
      name: this.name,
      help: this.help,
      type: 'histogram',
      labels: this.labels,
      buckets: this.buckets,
      series: [...this.series.entries()].map(([k, s]) => [k, { counts: [...s.counts], sum: s.sum, count: s.count }]),
    }
  }
}

/** Merges metric snapshots from multiple worker processes: counters, gauges and histogram buckets sum by label key. */
export function mergeSnapshots(snapshots: readonly MetricsSnapshot[]): MetricsSnapshot {
  const byName = new Map<string, MetricFamilySnapshot>()
  for (const snap of snapshots) {
    for (const f of snap) {
      const existing = byName.get(f.name)
      if (!existing) {
        if (f.type === 'histogram') {
          byName.set(f.name, {
            ...f,
            series: f.series.map(([k, s]) => [k, { counts: [...s.counts], sum: s.sum, count: s.count }]),
          })
        } else {
          byName.set(f.name, { ...f, values: f.values.map(([k, v]) => [k, v]) })
        }
        continue
      }
      if (existing.type === 'histogram' && f.type === 'histogram') {
        const merged = new Map(
          existing.series.map(([k, s]) => [k, { counts: [...s.counts], sum: s.sum, count: s.count }]),
        )
        for (const [k, s] of f.series) {
          const cur = merged.get(k)
          if (!cur) {
            merged.set(k, { counts: [...s.counts], sum: s.sum, count: s.count })
          } else {
            for (let i = 0; i < cur.counts.length; i++) (cur.counts[i] as number) += s.counts[i] ?? 0
            cur.sum += s.sum
            cur.count += s.count
          }
        }
        byName.set(f.name, { ...existing, series: [...merged.entries()] })
      } else if (existing.type !== 'histogram' && f.type !== 'histogram') {
        const merged = new Map(existing.values)
        for (const [k, v] of f.values)
          merged.set(k, existing.merge === 'max' ? Math.max(merged.get(k) ?? 0, v) : (merged.get(k) ?? 0) + v)
        byName.set(f.name, { ...existing, values: [...merged.entries()] })
      }
    }
  }
  return [...byName.values()]
}

/** Renders a metrics snapshot in Prometheus text exposition format 0.0.4. */
export function renderSnapshot(snapshot: MetricsSnapshot): string {
  let out = ''
  for (const f of snapshot) {
    out += `# HELP ${f.name} ${f.help}\n# TYPE ${f.name} ${f.type}\n`
    if (f.type === 'histogram') {
      for (const [k, s] of f.series) {
        const values = k.split('\u0000')
        for (let i = 0; i < f.buckets.length; i++)
          out += `${f.name}_bucket${labelText(f.labels, values, `le="${f.buckets[i]}"`)} ${s.counts[i]}\n`
        out += `${f.name}_bucket${labelText(f.labels, values, 'le="+Inf"')} ${s.count}\n`
        out += `${f.name}_sum${labelText(f.labels, values)} ${s.sum}\n`
        out += `${f.name}_count${labelText(f.labels, values)} ${s.count}\n`
      }
    } else {
      for (const [k, v] of f.values) out += `${f.name}${labelText(f.labels, k.split('\u0000'))} ${v}\n`
      if (f.values.length === 0 && f.labels.length === 0) out += `${f.name} 0\n`
    }
  }
  return out
}

/** The `Metrics` service and its Prometheus text exposition (00 §3.2.9). Names get the `haraka_` prefix here. */
export class Registry implements Metrics {
  readonly #families = new Map<string, Family>()
  readonly #collectors: (() => MaybePromise<void>)[] = []

  #get<F extends Family>(name: string, make: () => F): F {
    const full = `haraka_${name}`
    let f = this.#families.get(full)
    if (f === undefined) {
      f = make()
      this.#families.set(full, f)
    }
    return f as F
  }

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.#get(name, () => new CounterFamily(`haraka_${name}`, help, labelNames, 'counter'))
  }

  gauge(name: string, help: string, labelNames: readonly string[] = [], options: GaugeOptions = {}): ResettableGauge {
    return this.#get(name, () => new CounterFamily(`haraka_${name}`, help, labelNames, 'gauge', options.merge))
  }

  histogram(name: string, help: string, buckets = DEFAULT_BUCKETS, labelNames: readonly string[] = []): Histogram {
    return this.#get(name, () => new HistogramFamily(`haraka_${name}`, help, buckets, labelNames))
  }

  /** Runs before every `collect()`: a gauge read at scrape time (queue depth, process memory) is set here. */
  collector(fn: () => MaybePromise<void>): () => void {
    this.#collectors.push(fn)
    return () => {
      const i = this.#collectors.indexOf(fn)
      if (i >= 0) this.#collectors.splice(i, 1)
    }
  }

  snapshot(): MetricsSnapshot {
    return [...this.#families.values()].map((f) => f.snapshot())
  }

  async collect(): Promise<MetricsSnapshot> {
    for (const c of this.#collectors) await c()
    return this.snapshot()
  }

  async render(): Promise<string> {
    return renderSnapshot(await this.collect())
  }
}

export interface MetricsOptions {
  /** The queue store's stats at scrape time (depth, age, bytes); absent without a queue. */
  readonly queue?: () => MaybePromise<QueueStats | null>
  /** The server's certificates at scrape time (`layeredCertStore().list`); absent without TLS. */
  readonly certificates?: () => MaybePromise<readonly CertificateExpiry[]>
}

/** The finding of each mail authentication check that holds its result (`src/mailauth`). */
const AUTH_CHECK_RESULT: Readonly<Record<string, string>> = {
  spf: 'mfrom',
  dkim: 'result',
  arc: 'result',
  dmarc: 'result',
}

const HOOK_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
const SIZE_BUCKETS = [1e3, 1e4, 1e5, 1e6, 5e6, 1e7, 25e6, 5e7, 1e8]
const DNS_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
const COMMAND_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]
const DELIVERY_BUCKETS = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 21_600, 86_400, 604_800]

/**
 * Subscribes the server metrics to the diagnostics channels (00 §3.2.9); nothing is built when nobody subscribes.
 * Returns the unsubscribe. Every metric here is listed in METRICS.md.
 */
export function subscribeMetrics(registry: Registry, options: MetricsOptions = {}): () => void {
  const sessions = registry.counter('sessions_total', 'Sessions opened, by protocol', ['protocol'])
  const active = registry.gauge('sessions_active', 'Sessions open now, by protocol', ['protocol'])
  const duration = registry.histogram('session_duration_seconds', 'Session length, by protocol', DEFAULT_BUCKETS, [
    'protocol',
  ])
  const txns = registry.counter('transactions_total', 'Transactions by outcome', ['outcome'])
  const decisions = registry.counter('decisions_total', 'Decisions by plugin, hook and reason', [
    'plugin',
    'hook',
    'reason',
    'code',
  ])
  const hooks = registry.histogram('hook_duration_seconds', 'Hook call time', HOOK_BUCKETS, ['plugin', 'hook'])
  const messages = registry.histogram(
    'message_size_bytes',
    'Message size at the end of DATA, by outcome',
    SIZE_BUCKETS,
    ['outcome'],
  )
  const spoolPauses = registry.counter(
    'spool_pauses_total',
    'Times a session stopped reading while its spool caught up',
  )
  const spoolBytes = registry.gauge('spool_bytes', 'Plaintext bytes the open spool files hold on disk')
  const depth = registry.gauge('queue_depth', 'Queued items by traffic class and state', ['class', 'state'])
  const queueBytes = registry.gauge('queue_bytes', 'Bytes of the queued messages')
  const oldest = registry.gauge('queue_oldest_queued_seconds', 'Age of the oldest queued item', [], { merge: 'max' })
  const expiry = registry.gauge(
    'certificate_expiry_days',
    'Days until a TLS certificate expires, by the store serving it and its first name',
    ['store', 'name'],
    { merge: 'max' },
  )
  const handshakes = registry.counter(
    'tls_handshakes_total',
    'TLS handshakes completed, by side, protocol version and key-exchange group',
    ['side', 'version', 'group'],
  )
  const handshakeFailures = registry.counter(
    'tls_handshake_failures_total',
    'TLS handshakes that failed: the error code, timeout, or closed (the peer left first)',
    ['side', 'error'],
  )
  const handshakeTime = registry.histogram(
    'tls_handshake_duration_seconds',
    'TLS handshake time, by side',
    DEFAULT_BUCKETS,
    ['side'],
  )
  const refused = registry.counter(
    'listener_refused_total',
    'Connections a listener cap refused before the protocol greeting',
    ['protocol', 'reason'],
  )
  const pauses = registry.counter(
    'connection_pauses_total',
    'Times the wire driver paused a socket under backpressure',
    ['side', 'reason'],
  )
  const authAttempts = registry.counter(
    'auth_attempts_total',
    'Credential checks over every protocol (SMTP, IMAP, POP3, web), by result',
    ['protocol', 'mechanism', 'result'],
  )
  const impersonations = registry.counter(
    'auth_impersonations_total',
    'Logins as another user (auth.ini impersonation), also counted as ok attempts',
    ['protocol'],
  )
  const bans = registry.counter('bans_total', 'Address bans and account locks placed', ['scope', 'origin'])
  const lifts = registry.counter('bans_lifted_total', 'Address bans and account locks lifted', ['scope'])
  const hits = registry.counter('ban_hits_total', 'Connections and logins refused by an active ban or lock', ['scope'])
  const mailAuth = registry.counter(
    'mail_auth_results_total',
    'SPF, DKIM, ARC and DMARC verifications by result; skipped when the session relayed or authenticated',
    ['check', 'result'],
  )
  const signatures = registry.counter('dkim_signatures_verified_total', 'DKIM signatures checked, by result', [
    'result',
  ])
  const dkimSign = registry.counter(
    'dkim_signing_total',
    'Messages leaving through queue_outbound by DKIM signing outcome',
    ['result'],
  )
  const dkimAdded = registry.counter('dkim_signatures_added_total', 'DKIM signatures written, by algorithm', [
    'algorithm',
  ])
  const attempts = registry.counter(
    'delivery_attempts_total',
    'Outbound attempts and local deliveries by outcome and provider group',
    ['step', 'result', 'provider'],
  )
  const recipients = registry.counter(
    'delivery_recipients_total',
    'Recipients by the final outcome of their attempt or delivery',
    ['step', 'result', 'provider'],
  )
  const failures = registry.counter(
    'delivery_failures_total',
    'Deferred and bounced outbound recipients by bounce category and provider group',
    ['result', 'category', 'provider'],
  )
  const activeDeliveries = registry.gauge('delivery_active', 'Outbound attempts and local deliveries in flight', [
    'step',
  ])
  const attemptTime = registry.histogram(
    'delivery_attempt_duration_seconds',
    'Time of one outbound attempt or local delivery',
    DEFAULT_BUCKETS,
    ['step'],
  )
  const commands = registry.counter('commands_total', 'Commands answered, by protocol, command and status', [
    'protocol',
    'command',
    'status',
  ])
  const commandTime = registry.histogram(
    'command_duration_seconds',
    'Time of one command (an IMAP command, a POP3 command, a JMAP method call, a DAV request)',
    COMMAND_BUCKETS,
    ['protocol', 'command'],
  )
  const httpRequests = registry.counter(
    'http_requests_total',
    'HTTP requests of the shared listener by mount, method and status',
    ['mount', 'method', 'status'],
  )
  const httpTime = registry.histogram('http_request_duration_seconds', 'HTTP request time, by mount', DEFAULT_BUCKETS, [
    'mount',
  ])
  const storeCalls = registry.counter('store_rpc_total', 'Store process requests by method and result', [
    'method',
    'result',
  ])
  const storeTime = registry.histogram(
    'store_rpc_duration_seconds',
    'Store process request time, by method',
    HOOK_BUCKETS,
    ['method'],
  )
  const dnsLookups = registry.counter('dns_lookups_total', 'DNS lookups by record type and result', ['type', 'result'])
  const dnsTime = registry.histogram('dns_lookup_duration_seconds', 'DNS lookup time, by record type', DNS_BUCKETS, [
    'type',
  ])
  const latency = registry.histogram(
    'delivery_latency_seconds',
    "Queued to delivered: the item's age when a recipient was delivered (queue time and every retry)",
    DELIVERY_BUCKETS,
    ['provider'],
  )

  // the SMTP session publishes a decision again once it has the reply (00 §3.2.14): counted once, with the code
  const replied = new WeakSet<DecidedBy>()
  const count = (by: DecidedBy, reply: Reply | undefined) =>
    decisions.inc({
      plugin: by.plugin,
      hook: by.hook,
      reason: by.reason,
      code: String(reply?.code ?? ''),
    })
  const handlers: [string, (m: unknown) => void][] = [
    [
      'haraka:http:request',
      (m) => {
        const { mount, method, status, durationMs } = m as DiagnosticChannels['haraka:http:request']
        httpRequests.inc({ mount, method, status })
        httpTime.observe(durationMs / 1000, { mount })
      },
    ],
    [
      'haraka:store:rpc',
      (m) => {
        const { method, result, durationMs } = m as { method: string; result: string; durationMs: number }
        storeCalls.inc({ method, result })
        storeTime.observe(durationMs / 1000, { method })
      },
    ],
    [
      'haraka:command',
      (m) => {
        const { protocol, command, status, durationMs } = m as DiagnosticChannels['haraka:command']
        commands.inc({ protocol, command, status })
        commandTime.observe(durationMs / 1000, { protocol, command })
      },
    ],
    [
      'haraka:dns:lookup',
      (m) => {
        const { type, result, durationMs } = m as DnsChannels['haraka:dns:lookup']
        dnsLookups.inc({ type, result })
        dnsTime.observe(durationMs / 1000, { type })
      },
    ],
    [
      'haraka:session:start',
      (m) => {
        const protocol = (m as { protocol: string }).protocol
        sessions.inc({ protocol })
        active.inc({ protocol })
      },
    ],
    [
      'haraka:session:end',
      (m) => {
        const { protocol, durationMs } = m as { protocol: string; durationMs: number }
        active.dec({ protocol })
        duration.observe(durationMs / 1000, { protocol })
      },
    ],
    ['haraka:transaction:end', (m) => txns.inc({ outcome: (m as { outcome: string }).outcome })],
    [
      'haraka:decision',
      (m) => {
        const { decidedBy, reply } = m as { decidedBy: DecidedBy; reply?: Reply }
        if (reply !== undefined) {
          replied.add(decidedBy)
          return count(decidedBy, reply)
        }
        // no session maps this one: the reply, if any, comes within the same turn
        setImmediate(() => {
          if (!replied.has(decidedBy)) count(decidedBy, undefined)
        })
      },
    ],
    [
      'haraka:hook',
      (m) => {
        const { hook, plugin, durationMs } = m as { hook: string; plugin: string; durationMs: number }
        hooks.observe(durationMs / 1000, { plugin, hook })
      },
    ],
    [
      'haraka:message',
      (m) => messages.observe((m as { bytes: number }).bytes, { outcome: (m as { outcome: string }).outcome }),
    ],
    ['haraka:spool:pause', () => spoolPauses.inc()],
    [
      'haraka:tls:handshake',
      (m) => {
        const { side, version, group, durationMs } = m as WireChannels['haraka:tls:handshake']
        handshakes.inc({ side, version, group })
        handshakeTime.observe(durationMs / 1000, { side })
      },
    ],
    [
      'haraka:tls:handshake:failed',
      (m) => {
        const { side, error } = m as WireChannels['haraka:tls:handshake:failed']
        handshakeFailures.inc({ side, error })
      },
    ],
    [
      'haraka:listener:refused',
      (m) => {
        const { protocol, reason } = m as DiagnosticChannels['haraka:listener:refused']
        refused.inc({ protocol, reason })
      },
    ],
    [
      'haraka:connection:pause',
      (m) => {
        const { side, reason } = m as WireChannels['haraka:connection:pause']
        pauses.inc({ side, reason })
      },
    ],
    [
      'haraka:auth',
      (m) => {
        const { protocol, mechanism, result } = m as AuthChannels['haraka:auth']
        authAttempts.inc({ protocol, mechanism, result })
      },
    ],
    [
      'haraka:auth:impersonation',
      (m) => impersonations.inc({ protocol: (m as AuthChannels['haraka:auth:impersonation']).protocol }),
    ],
    [
      'haraka:check',
      (m) => {
        const { plugin, findings, skip } = m as DiagnosticChannels['haraka:check']
        const key = AUTH_CHECK_RESULT[plugin]
        if (key === undefined) return
        if (skip !== undefined) return mailAuth.inc({ check: plugin, result: 'skipped' })
        const f = (findings ?? {}) as Record<string, unknown>
        mailAuth.inc({ check: plugin, result: String(f[key] ?? 'none') })
        if (plugin === 'dkim') {
          const pass = Array.isArray(f.pass) ? f.pass.length : 0
          const fail = Array.isArray(f.fail) ? f.fail.length : 0
          signatures.inc({ result: 'pass' }, pass)
          signatures.inc({ result: 'fail' }, fail)
        }
      },
    ],
    ['haraka:delivery:start', (m) => activeDeliveries.inc({ step: 'attempt' in (m as object) ? 'outbound' : 'local' })],
    [
      'haraka:delivery:end',
      (m) => {
        const message = m as OutboundChannels['haraka:delivery:end'] | LocalDeliveryChannels['haraka:delivery:end']
        const step = 'outcomes' in message ? 'local' : 'outbound'
        activeDeliveries.dec({ step })
        const counts: Record<string, number> = {}
        if ('outcomes' in message)
          for (const o of message.outcomes.values()) counts[o.outcome] = (counts[o.outcome] ?? 0) + 1
        else for (const [outcome, n] of Object.entries(message.results)) if (n > 0) counts[outcome] = n
        const provider = 'outcomes' in message ? 'local' : message.provider
        let any = false
        for (const [result, n] of Object.entries(counts)) {
          if (n === 0) continue
          any = true
          attempts.inc({ step, result, provider })
          recipients.inc({ step, result, provider }, n)
          if (result === 'delivered' || result === 'stored')
            latency.observe(Math.max(0, message.queuedMs) / 1000, { provider })
        }
        if (any) attemptTime.observe(Math.max(0, message.durationMs) / 1000, { step })
        if ('outcomes' in message) return
        for (const [result, byCategory] of Object.entries(message.failures))
          for (const [category, n] of Object.entries(byCategory)) failures.inc({ result, category, provider }, n)
      },
    ],
    [
      'haraka:dkim:sign',
      (m) => {
        const { result, algorithms } = m as DkimSignChannels['haraka:dkim:sign']
        dkimSign.inc({ result })
        for (const algorithm of algorithms) dkimAdded.inc({ algorithm })
      },
    ],
    [
      'haraka:ban',
      (m) => {
        const message = m as BanChannels['haraka:ban']
        if (message.event === 'banned') bans.inc({ scope: message.scope, origin: message.origin })
        else if (message.event === 'lifted') lifts.inc({ scope: message.scope })
        else hits.inc({ scope: message.scope })
      },
    ],
  ]
  const uncollect = [
    registry.collector(() => void spoolBytes.set(openSpoolBytes())),
    ...(options.certificates
      ? [
          registry.collector(async () => {
            expiry.reset()
            for (const c of (await options.certificates?.()) ?? [])
              expiry.set((c.notAfter - Date.now()) / 86_400_000, { store: c.store, name: c.names[0] ?? '' })
          }),
        ]
      : []),
    ...(options.queue
      ? [
          registry.collector(async () => {
            depth.reset()
            queueBytes.reset()
            oldest.reset()
            const s = await options.queue?.()
            if (s === null || s === undefined) return
            for (const row of s.byClassState) depth.set(row.count, { class: row.class, state: row.state })
            queueBytes.set(s.bytes)
            if (s.oldest !== null) oldest.set(Math.max(0, (Date.now() - s.oldest) / 1000))
          }),
        ]
      : []),
  ]
  for (const [name, fn] of handlers) diagnostics_channel.subscribe(name, fn)
  const unprocess = collectProcessMetrics(registry)
  return () => {
    for (const [name, fn] of handlers) diagnostics_channel.unsubscribe(name, fn)
    for (const off of uncollect) off()
    unprocess()
  }
}
