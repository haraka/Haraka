import { createHash } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import {
  type Attributes,
  type Context,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
  type Tracer,
} from '@opentelemetry/api'
import { type Sampler, SamplingDecision, type SamplingResult, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace'
import type { DecidedBy, DiagnosticChannels, Logger, SessionId, TransactionId, TraceId } from 'haraka/core'

/** Sessions, transactions and deliveries kept for their children; past this the oldest is dropped. */
const LIMIT = 10_000

const hex16 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** The W3C trace id of a session: the one it publishes (the SMTP session's), else its id as hex, else a hash of it. */
export function traceIdOf(id: string, traceId?: TraceId): string {
  if (traceId && /^[0-9a-f]{32}$/.test(traceId)) return traceId
  const hex = id.replace(/-/g, '').toLowerCase()
  return /^[0-9a-f]{32}$/.test(hex) ? hex : hex32(id)
}

const hex32 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

/**
 * The context of a trace whose parent was not recorded here: a session's root, or the inbound transaction of a
 * message another process (or an unsampled trace) delivers. No span object, so the sampler treats it as a root.
 */
const continuation = (traceId: string, parentKey: string): Context =>
  trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId: hex16(parentKey), traceFlags: TraceFlags.NONE, isRemote: true })

/**
 * A child of a span recorded in this process follows it; a span under a bare trace id (`continuation`, remote) is
 * sampled by `ratio`, like a root.
 */
export function tracesSampler(ratio: number): Sampler {
  const root = new TraceIdRatioBasedSampler(ratio)
  return {
    shouldSample: (context, traceId): SamplingResult => {
      const parent = trace.getSpanContext(context)
      return parent && !parent.isRemote
        ? { decision: SamplingDecision.RECORD_AND_SAMPLED }
        : root.shouldSample(context, traceId)
    },
    toString: () => `haraka(tracesSampler(${ratio}))`,
  }
}

/** A compact attribute value for findings (arrays join, long values cut). */
const attributeOf = (value: unknown): string | number | boolean => {
  if (typeof value === 'number' || typeof value === 'boolean') return value
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
  return text.length > 256 ? text.slice(0, 256) : text
}

export interface TracingOptions {
  readonly tracer: Tracer
  readonly log: Logger
  /** The server's name (`config/me`): an attribute of every session span. */
  readonly me?: string
  /** Sessions, transactions and deliveries kept for their children; past it the oldest is dropped (default 10 000). */
  readonly keep?: number
}

/**
 * Spans from the diagnostics channels (00 §3.2.9): a session span per connection (its trace is the session's trace id,
 * the one log lines carry), transaction spans under it, one span per hook call, command and decision event, and a
 * delivery span per queue attempt that continues the trace of the transaction the message came from. Timings that
 * the channels report are replayed on the span's start time, so a span is written once, when its end is known.
 */
export function subscribeTraces(options: TracingOptions): () => void {
  const { tracer } = options
  const limit = options.keep ?? LIMIT
  const sessions = new Map<SessionId, Span>()
  const txns = new Map<TransactionId, Span>()
  const deliveries = new Map<string, Span>()
  const common: Attributes = { ...(options.me && { 'haraka.server': options.me }) }

  /** The context under the transaction's span, else the session's, else a new trace. */
  const parentOf = (session: SessionId | null, txn: TransactionId | null): Context => {
    const span = txnSpanOf(txn, session)
    return span ? trace.setSpan(ROOT_CONTEXT, span) : ROOT_CONTEXT
  }
  /** A span written in one go: `durationMs` back from now, under `parent`. */
  const record = (
    name: string,
    attributes: Attributes,
    parent: Context,
    durationMs = 0,
    kind = SpanKind.INTERNAL,
    status: SpanStatusCode = SpanStatusCode.UNSET,
  ): Span => {
    const end = Date.now()
    const span = tracer.startSpan(name, { startTime: end - durationMs, attributes, kind }, parent)
    if (status !== SpanStatusCode.UNSET) span.setStatus({ code: status })
    span.end(end)
    return span
  }
  const txnSpanOf = (txn: TransactionId | null, session: SessionId | null): Span | undefined =>
    (txn && txns.get(txn)) || (session && sessions.get(session)) || undefined
  const event = (session: SessionId | null, txn: TransactionId | null, name: string, attributes: Attributes) => {
    txnSpanOf(txn, session)?.addEvent(name, attributes)
  }
  const keep = <K, V>(map: Map<K, V>, key: K, value: V) => {
    map.set(key, value)
    if (map.size > limit) map.delete(map.keys().next().value as K)
  }

  const handlers: [string, (m: unknown) => void][] = [
    [
      'haraka:session:start',
      (m) => {
        const { session, protocol, traceId } = m as DiagnosticChannels['haraka:session:start']
        const span = tracer.startSpan(
          `${protocol} session`,
          {
            startTime: Date.now(),
            attributes: { ...common, 'haraka.session.id': session, 'network.protocol.name': protocol },
            kind: SpanKind.SERVER,
          },
          continuation(traceIdOf(session, traceId), `session:${session}`),
        )
        keep(sessions, session, span)
      },
    ],
    [
      'haraka:session:end',
      (m) => {
        const { session, durationMs } = m as DiagnosticChannels['haraka:session:end']
        const span = sessions.get(session)
        sessions.delete(session)
        if (span) span.end(Date.now())
        else record('session', { 'haraka.session.id': session }, ROOT_CONTEXT, durationMs, SpanKind.SERVER)
      },
    ],
    [
      'haraka:transaction:start',
      (m) => {
        const { session, txn } = m as DiagnosticChannels['haraka:transaction:start']
        keep(
          txns,
          txn,
          tracer.startSpan(
            'transaction',
            { startTime: Date.now(), attributes: { 'haraka.txn.id': txn } },
            parentOf(session, null),
          ),
        )
      },
    ],
    [
      'haraka:transaction:end',
      (m) => {
        const { txn, outcome } = m as DiagnosticChannels['haraka:transaction:end']
        const span = txns.get(txn)
        if (!span) return
        span.setAttribute('haraka.txn.outcome', outcome)
        if (outcome === 'tempfailed' || outcome === 'aborted')
          span.setStatus({ code: SpanStatusCode.ERROR, message: outcome })
        span.end(Date.now())
        // kept after its end, as its context only: a queued message's delivery span continues this one
        txns.set(txn, trace.wrapSpanContext(span.spanContext()))
      },
    ],
    [
      'haraka:hook',
      (m) => {
        const { hook, plugin, durationMs, async, session, txn } = m as DiagnosticChannels['haraka:hook']
        record(
          hook,
          { 'haraka.hook.name': hook, 'haraka.plugin': plugin, 'haraka.hook.async': async },
          parentOf(session, txn),
          durationMs,
        )
      },
    ],
    [
      'haraka:decision',
      (m) => {
        const { decidedBy, reply, session, txn } = m as DiagnosticChannels['haraka:decision']
        const d: DecidedBy = decidedBy
        event(session, txn, 'decision', {
          'haraka.plugin': d.plugin,
          'haraka.hook.name': d.hook,
          'haraka.decision.reason': d.reason,
          ...(reply && { 'haraka.reply.code': reply.code, 'haraka.reply': reply.lines.join(' | ').slice(0, 256) }),
        })
      },
    ],
    [
      'haraka:plugin:error',
      (m) => {
        const { hook, plugin, error, session, txn } = m as DiagnosticChannels['haraka:plugin:error']
        event(session, txn, 'plugin error', {
          'haraka.plugin': plugin,
          'haraka.hook.name': hook,
          'exception.message': error instanceof Error ? error.message : String(error),
        })
      },
    ],
    [
      'haraka:command',
      (m) => {
        const { protocol, command, status, durationMs, session, txn } = m as DiagnosticChannels['haraka:command']
        record(
          command,
          { 'network.protocol.name': protocol, 'haraka.command.status': status },
          parentOf(session, txn),
          durationMs,
          SpanKind.SERVER,
        )
      },
    ],
    [
      'haraka:auth',
      (m) => {
        const { session, protocol, mechanism, result } = m as {
          session: SessionId | null
          protocol: string
          mechanism: string
          result: string
        }
        event(session, null, 'auth', {
          'network.protocol.name': protocol,
          'haraka.auth.mechanism': mechanism,
          'haraka.auth.result': result,
        })
      },
    ],
    [
      'haraka:check',
      (m) => {
        const { plugin, hook, findings, skip, session, txn } = m as DiagnosticChannels['haraka:check']
        const attributes: Attributes = { 'haraka.plugin': plugin, 'haraka.hook.name': hook }
        if (skip !== undefined) attributes['haraka.check.skip'] = skip
        else
          for (const [key, value] of Object.entries(findings ?? {}))
            attributes[`haraka.finding.${key}`] = attributeOf(value)
        event(session, txn, 'check', attributes)
      },
    ],
    [
      'haraka:delivery:start',
      (m) => {
        const { queue, attempt, destination, traceId, txn } = m as {
          queue: string
          attempt?: number
          destination?: { domain: string; class: string }
          traceId: TraceId
          txn?: TransactionId | null
        }
        const parent =
          txn && txns.has(txn) ? parentOf(null, txn) : continuation(traceIdOf(queue, traceId), `txn:${txn ?? queue}`)
        keep(
          deliveries,
          queue,
          tracer.startSpan(
            destination ? 'delivery attempt' : 'local delivery',
            {
              startTime: Date.now(),
              attributes: {
                'haraka.queue.id': queue,
                ...(attempt !== undefined && { 'haraka.delivery.attempt': attempt }),
                ...(destination && {
                  'haraka.destination.domain': destination.domain,
                  'haraka.destination.class': destination.class,
                }),
              },
              kind: SpanKind.CLIENT,
            },
            parent,
          ),
        )
      },
    ],
    [
      'haraka:delivery:end',
      (m) => {
        const message = m as {
          queue: string
          results?: Record<string, number>
          outcomes?: Map<string, { outcome: string }>
          provider?: string
          durationMs: number
          queuedMs: number
        }
        const span = deliveries.get(message.queue)
        deliveries.delete(message.queue)
        if (!span) return
        const counts: Record<string, number> = {}
        if (message.outcomes)
          for (const o of message.outcomes.values()) counts[o.outcome] = (counts[o.outcome] ?? 0) + 1
        else Object.assign(counts, message.results)
        for (const [outcome, n] of Object.entries(counts)) if (n) span.setAttribute(`haraka.recipients.${outcome}`, n)
        if (message.provider) span.setAttribute('haraka.destination.provider', message.provider)
        span.setAttribute('haraka.delivery.queued_ms', message.queuedMs)
        if ((counts.bounced ?? 0) + (counts.rejected ?? 0) > 0)
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'bounced' })
        span.end(Date.now())
      },
    ],
  ]
  for (const [name, handler] of handlers) diagnostics_channel.subscribe(name, handler)
  return () => {
    for (const [name, handler] of handlers) diagnostics_channel.unsubscribe(name, handler)
    for (const span of sessions.values()) span.end()
    for (const span of txns.values()) span.end()
    for (const span of deliveries.values()) span.end()
    sessions.clear()
    txns.clear()
    deliveries.clear()
  }
}
