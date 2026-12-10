import type { Attributes, SpanStatusCode, Tracer } from '@opentelemetry/api'
import { createLogger, type LogRecord, type Logger } from '@haraka/core'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { subscribeTraces, tracesSampler } from '../src/tracing.ts'

export interface Finished {
  readonly name: string
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string
  readonly attributes: Attributes
  readonly status: SpanStatusCode
  readonly events: readonly { name: string; attributes: Attributes | undefined }[]
}

/** A tracer over an in-memory exporter: `spans()` reads what ended, in the order it ended. */
export function harness(opts: { keep?: number } = {}) {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'haraka-test' }),
    sampler: tracesSampler(1),
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  })
  const records: LogRecord[] = []
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => void records.push(r) }], level: 'info' },
    { scope: 'worker:0' },
  )
  const stop = subscribeTraces({ tracer: provider.getTracer('test'), log, me: 'mx.test', ...opts })
  return {
    log,
    records,
    tracer: provider.getTracer('test') as Tracer,
    spans: (): Finished[] =>
      exporter.getFinishedSpans().map((s) => ({
        name: s.name,
        traceId: s.spanContext().traceId,
        spanId: s.spanContext().spanId,
        parentSpanId: s.parentSpanContext?.spanId ?? '',
        attributes: s.attributes,
        status: s.status.code,
        events: s.events.map((e) => ({ name: e.name, attributes: e.attributes })),
      })),
    /** Unsubscribes and ends what is still open; the exporter keeps what ended. */
    stop: () => stop(),
    close: () => {
      stop()
      return provider.shutdown()
    },
  }
}

export type { Logger }
