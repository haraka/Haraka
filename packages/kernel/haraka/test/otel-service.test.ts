import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'
import { textSink, textTraceIds, type LogSink } from '@haraka/core'
import { Client, type Started, start } from './support.ts'

const OTLP = 'OTEL_EXPORTER_OTLP_ENDPOINT'
const saved = process.env[OTLP]

describe('the otel service, listed in config/services', () => {
  let s: Started
  let lines: string[]
  const sink = (): LogSink & { lines: string[] } => {
    const text = textSink((line) => void lines.push(line))
    return Object.assign(text, { lines })
  }
  after(async () => {
    if (saved === undefined) delete process.env[OTLP]
    else process.env[OTLP] = saved
    textTraceIds.enabled = false
  })

  it('with an endpoint: text log lines carry the session trace id while the service runs, spans go out over OTLP', async () => {
    // an OTLP collector: one POST per export batch
    const exports: { url: string; bytes: number }[] = []
    const collector = createServer((req, res) => {
      let bytes = 0
      req.on('data', (c: Buffer) => {
        bytes += c.length
      })
      req.on('end', () => {
        exports.push({ url: req.url ?? '', bytes })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      })
    })
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r))
    process.env[OTLP] = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`
    lines = []
    s = await start({ services: ['smtp', '@haraka/otel'], plugins: [] }, { log: { sinks: [sink()], level: 'info' } })
    try {
      assert.equal(textTraceIds.enabled, true)
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('QUIT')
      await c.closed
      const disconnect = lines.find((l) => l.includes('disconnect ip=')) as string
      assert.match(disconnect, /\[NOTICE\] \[[0-9A-F-]{36}\] \[smtp\] disconnect ip=/)
      assert.match(disconnect, / trace_id=[0-9a-f]{32}$/)
      const id = /\[NOTICE\] \[([0-9A-F-]{36})\]/.exec(disconnect)?.[1] as string
      // the trace id is the session's, as the queue item and the OTel span carry it
      assert.ok(disconnect.includes(`trace_id=${id.replace(/-/g, '').toLowerCase()}`))
      // the driver's own line, written before the session existed, has none
      assert.doesNotMatch(lines.find((l) => l.includes('connect ip=')) as string, /trace_id=/)
      assert.ok(lines.some((l) => l.includes('[otel] exporting traces to OTLP')))
    } finally {
      await s.stop()
    }
    assert.equal(textTraceIds.enabled, false)
    // the drain flushed the session span to the collector
    assert.ok(
      exports.some((e) => e.url.endsWith('/v1/traces') && e.bytes > 0),
      JSON.stringify(exports),
    )
    await new Promise((r) => collector.close(() => r(null)))
  })

  it('without an endpoint the service is off and text lines stay in the v3 format', async () => {
    delete process.env[OTLP]
    lines = []
    s = await start({ services: ['smtp', '@haraka/otel'], plugins: [] }, { log: { sinks: [sink()], level: 'info' } })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('QUIT')
      await c.closed
      const disconnect = lines.find((l) => l.includes('disconnect ip=')) as string
      assert.match(disconnect, /\[NOTICE\] \[[0-9A-F-]{36}\] \[smtp\] disconnect ip=/)
      assert.doesNotMatch(disconnect, /trace_id=/)
      assert.ok(lines.some((l) => l.includes('OTEL_EXPORTER_OTLP_ENDPOINT is unset')))
    } finally {
      await s.stop()
    }
  })
})
