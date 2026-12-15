import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, type SpanExporter, TracerProvider } from '@opentelemetry/sdk-trace'
import { type Infer, schema } from '@haraka/config/schema'
import { textTraceIds } from 'haraka/core'
import type { HarakaService, ServiceFactory } from 'haraka'
import { subscribeTraces, tracesSampler } from './tracing.ts'

export const otelConfigShape = {
  main: {
    /** The share of root traces sampled, 0 to 1 (a session, a delivery of a trace that was not recorded here). A child follows its parent. */
    sample_ratio: 'number=1',
  },
} as const

export type OtelConfig = Infer<typeof otelConfigShape>

export interface OtelOptions {
  /** The OTLP endpoint; `OTEL_EXPORTER_OTLP_ENDPOINT` by default. Unset: the service runs without an exporter. */
  readonly endpoint?: string
  /** Replaces the OTLP exporter (tests). */
  readonly exporter?: SpanExporter
  /** `service.name` of the resource; `OTEL_SERVICE_NAME`, else `haraka`. */
  readonly serviceName?: string
}

/**
 * The OpenTelemetry service: listed in `config/services`, it subscribes the spans to the diagnostics channels, exports
 * them over OTLP/HTTP (the `OTEL_EXPORTER_OTLP_*` environment variables) and turns `trace_id` on in text log lines.
 * Without it nothing of the sort is built.
 */
export function otelService(opts: OtelOptions = {}): ServiceFactory {
  return async (ctx): Promise<HarakaService> => {
    const log = ctx.log.child({ origin: 'otel' })
    const handle = await ctx.config.load('otel.ini', schema(otelConfigShape))
    const endpoint = opts.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    if (!endpoint && !opts.exporter) {
      log.warn('OTEL_EXPORTER_OTLP_ENDPOINT is unset: no traces are exported')
      return {
        name: 'otel',
        health: () => [{ name: 'otel', ok: true, detail: 'off: OTEL_EXPORTER_OTLP_ENDPOINT unset' }],
      }
    }
    // `url` is the full traces URL; the environment's endpoint is a base the exporter appends `v1/traces` to
    const url = opts.endpoint && `${opts.endpoint.replace(/\/$/, '')}/v1/traces`
    const exporter = opts.exporter ?? new OTLPTraceExporter(url ? { url } : {})
    const provider = new TracerProvider({
      resource: resourceFromAttributes({
        'service.name': opts.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'haraka',
      }),
      sampler: tracesSampler(handle.current().value.main.sample_ratio),
      spanProcessors: [new BatchSpanProcessor({ exporter })],
    })
    log.info(`exporting traces to OTLP (${endpoint ? 'the configured endpoint' : 'the given exporter'})`)
    const unsubscribe = subscribeTraces({ tracer: provider.getTracer('haraka'), log, me: ctx.me })
    const traceIdsBefore = textTraceIds.enabled
    textTraceIds.enabled = true
    return {
      name: 'otel',
      health: () => [{ name: 'otel', ok: true }],
      drain: async () => {
        unsubscribe()
        textTraceIds.enabled = traceIdsBefore
        await provider.shutdown()
      },
    }
  }
}
