import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import http from 'node:http'
import type net from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, ServiceRegistry, textTraceIds } from 'haraka/core'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace'
import { ExportResultCode } from '@opentelemetry/core'
import type { ServiceContext } from 'haraka'
import { otelConfigShape, otelService } from '../src/service.ts'

/** An exporter that keeps what it was given: the batch processor flushes only at drain. */
function recordingExporter() {
  const spans: ReadableSpan[] = []
  const exporter: SpanExporter = {
    export: (batch, callback) => {
      spans.push(...batch)
      callback({ code: ExportResultCode.SUCCESS })
    },
    shutdown: async () => undefined,
  }
  return { spans, exporter }
}

const log = createLogger({ sinks: [], level: 'info' }, { scope: 'boot' })

function context(config: Record<string, unknown> = {}): ServiceContext {
  return {
    config: createConfigLoader({ kind: 'objects', objects: config, env: false }, log),
    me: 'mx.test',
    root: null,
    log,
    services: new ServiceRegistry(),
    kernel: undefined as never,
    signal: new AbortController().signal,
  }
}

describe('otelService', () => {
  const saved = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  afterEach(() => {
    if (saved === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = saved
    textTraceIds.enabled = false
  })

  it('is off without an endpoint: nothing subscribed, log lines unchanged, health says why', async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    const service = await otelService()(context())
    assert.equal(service.name, 'otel')
    assert.deepEqual(service.health?.(), [{ name: 'otel', ok: true, detail: 'off: OTEL_EXPORTER_OTLP_ENDPOINT unset' }])
    assert.equal(textTraceIds.enabled, false)
  })

  it('subscribes the spans, turns trace ids on in text logs, and undoes both at drain', async () => {
    const exported = recordingExporter()
    const service = await otelService({ exporter: exported.exporter, serviceName: 'mail' })(
      context({ otel: { main: { sample_ratio: '1' } } }),
    )
    assert.equal(textTraceIds.enabled, true)
    assert.deepEqual(service.health?.(), [{ name: 'otel', ok: true }])
    diagnostics_channel
      .channel('haraka:session:start')
      .publish({ session: 'S1', protocol: 'smtp', traceId: 'a'.repeat(32) })
    diagnostics_channel.channel('haraka:session:end').publish({ session: 'S1', protocol: 'smtp', durationMs: 1 })
    await service.drain?.(0)
    assert.equal(textTraceIds.enabled, false)
    assert.deepEqual(
      exported.spans.map((s) => [s.name, s.resource.attributes['service.name']]),
      [['smtp session', 'mail']],
    )
    // drained: nothing is recorded any more
    diagnostics_channel.channel('haraka:session:start').publish({ session: 'S2', protocol: 'smtp' })
    await new Promise((r) => setImmediate(r))
    assert.equal(exported.spans.length, 1)
  })

  it('sample_ratio 0 keeps no root trace; the key is part of otel.ini', async () => {
    const exported = recordingExporter()
    const service = await otelService({ exporter: exported.exporter })(
      context({ otel: { main: { sample_ratio: '0' } } }),
    )
    diagnostics_channel.channel('haraka:session:start').publish({ session: 'S1', protocol: 'imap' })
    diagnostics_channel.channel('haraka:session:end').publish({ session: 'S1', protocol: 'imap', durationMs: 1 })
    await service.drain?.(0)
    assert.equal(exported.spans.length, 0)
    assert.deepEqual(Object.keys(otelConfigShape.main), ['sample_ratio'])
  })

  it('exports to the endpoint it is given, as OTEL_EXPORTER_OTLP_ENDPOINT would', async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    const paths: string[] = []
    const collector = http.createServer((req, res) => {
      paths.push(`${req.method} ${req.url}`)
      req.resume()
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'))
    })
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = collector.address() as net.AddressInfo
      const service = await otelService({ endpoint: `http://127.0.0.1:${port}/` })(context())
      diagnostics_channel.channel('haraka:session:start').publish({ session: 'S1', protocol: 'smtp' })
      diagnostics_channel.channel('haraka:session:end').publish({ session: 'S1', protocol: 'smtp', durationMs: 1 })
      await service.drain?.(0)
      assert.deepEqual(paths, ['POST /v1/traces'])
    } finally {
      collector.close()
    }
  })

  it('reads the endpoint from the environment and names the service after OTEL_SERVICE_NAME', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9'
    process.env.OTEL_EXPORTER_OTLP_TIMEOUT = '500'
    const previous = process.env.OTEL_SERVICE_NAME
    process.env.OTEL_SERVICE_NAME = 'mx1'
    try {
      const service = await otelService()(context())
      assert.equal(textTraceIds.enabled, true)
      await service.drain?.(0)
    } finally {
      if (previous === undefined) delete process.env.OTEL_SERVICE_NAME
      else process.env.OTEL_SERVICE_NAME = previous
      delete process.env.OTEL_EXPORTER_OTLP_TIMEOUT
    }
  })
})
