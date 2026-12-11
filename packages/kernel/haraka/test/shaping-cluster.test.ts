import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createPostgresShapingBackend } from '@haraka/postgres'
import { createRedisShapingBackend } from '@haraka/shaping-cluster'
import { waitFor } from '@haraka/testing'
import { createServer as createMta, metricsServiceRef } from 'haraka'
import { lazyValkey } from '../../../../conformance/lib/valkey.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { createLogger, textSink } from '@haraka/core'
import type { Registry } from '../src/metrics.ts'
import { supervise } from '../src/supervisor.ts'
import { recordSink } from './support.ts'

const db = lazyPostgres()
const valkey = lazyValkey('haraka-v4-t2s-valkey-mta')
after(() => Promise.all([db.stop(), valkey.stop()]))

describe('outbound.ini [shaping] backend = postgres', () => {
  it('needs url', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-shaping-cluster-'))
    try {
      fs.writeFileSync(path.join(dir, 'services'), 'outbound\n')
      fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
      fs.writeFileSync(path.join(dir, 'outbound.ini'), '[shaping]\nenabled=true\nbackend=postgres\n')
      await assert.rejects(createMta({ config: { dir }, log: { sinks: [recordSink()] } }), {
        code: 'CONFIG_INVALID',
        message: /needs url/,
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("applies another host's backoff", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-shaping-cluster-'))
    const url = await db.url()
    const schema = freshSchema()
    const other = createPostgresShapingBackend({ url, schema })
    let server: Awaited<ReturnType<typeof createMta>> | undefined
    try {
      fs.writeFileSync(path.join(dir, 'services'), 'outbound\n')
      fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
      fs.writeFileSync(
        path.join(dir, 'outbound.ini'),
        `[shaping]\nenabled=true\nbackend=postgres\nurl=${url}\nschema=${schema}\npoll=30ms\n`,
      )
      server = await createMta({ config: { dir }, log: { sinks: [recordSink()] } })
      await server.listen()
      await other.ready
      other.report({
        rule: 'site:google/0',
        action: 'suspend_site',
        source: 'default',
        site: 'google',
        threshold: 1,
        windowMs: 60_000,
        durationMs: 600_000,
        set: {},
        text: '421 4.7.28 slow down',
        startedAt: Date.now(),
      })
      const metrics = server.services.find(metricsServiceRef) as Registry
      await waitFor(
        async () =>
          (await metrics.render()).includes('outbound_shaping_overrides{action="suspend_site"} 1') ? true : undefined,
        'the override in this host',
      )
    } finally {
      await server?.close()
      other.close()
      await other.ended
      await dropSchema(url, schema)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("a supervisor on the cluster backend hands another host's backoff to its workers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-shaping-cluster-sup-'))
    const url = await db.url()
    const schema = freshSchema()
    const mine = createPostgresShapingBackend({ url, schema, pollMs: 30 })
    const other = createPostgresShapingBackend({ url, schema })
    const worker = path.join(dir, 'worker.mjs')
    const outbound = new URL('../../../services/outbound/src/tsa.ts', import.meta.url).href
    const sup = new URL('../src/supervisor.ts', import.meta.url).href
    fs.writeFileSync(
      worker,
      `
      import fs from 'node:fs'
      import { ipcShapingBackend } from ${JSON.stringify(outbound)}
      import { WORKER_READY } from ${JSON.stringify(sup)}
      const out = ${JSON.stringify(dir)} + '/w' + process.env.HARAKA_WORKER
      const backend = ipcShapingBackend()
      backend.subscribe((o) => {
        fs.writeFileSync(out + '.tmp', JSON.stringify(o))
        fs.renameSync(out + '.tmp', out)
      })
      process.on('SIGTERM', () => {
        backend.close()
        process.exit(0)
      })
      process.send?.(WORKER_READY)
      setInterval(() => {}, 1000)
      `,
    )
    const lines: string[] = []
    const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })
    const s = supervise({ workers: 2, exec: worker, args: [], drainMs: 2000, log, mode: 'reuseport', shaping: mine })
    const read = (n: number) => {
      const text = fs.existsSync(path.join(dir, `w${n}`)) ? fs.readFileSync(path.join(dir, `w${n}`), 'utf8') : '[]'
      const o = JSON.parse(text) as { site: string }[]
      return o.length ? o : undefined
    }
    try {
      await waitFor(() => lines.filter((l) => /worker \d ready/.test(l)).length === 2, 'two ready workers')
      await other.ready
      other.report({
        rule: 'site:yahoo/0',
        action: 'suspend_site',
        source: 'ip9',
        site: 'yahoo',
        threshold: 1,
        windowMs: 60_000,
        durationMs: 600_000,
        set: {},
        text: '421 4.7.0 [TSS04] try later',
        startedAt: Date.now(),
      })
      for (const n of [1, 2]) {
        const o = await waitFor(() => read(n), `worker ${n} holds the override`)
        assert.deepEqual(
          o.map((x) => x.site),
          ['yahoo'],
        )
      }
    } finally {
      await s.stop()
      await mine.ended
      other.close()
      await other.ended
      await dropSchema(url, schema)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('outbound.ini [shaping] backend = redis', () => {
  it('needs url', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-shaping-redis-'))
    try {
      fs.writeFileSync(path.join(dir, 'services'), 'outbound\n')
      fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
      fs.writeFileSync(path.join(dir, 'outbound.ini'), '[shaping]\nenabled=true\nbackend=redis\n')
      await assert.rejects(createMta({ config: { dir }, log: { sinks: [recordSink()] } }), {
        code: 'CONFIG_INVALID',
        message: /backend = redis needs url/,
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("applies another host's backoff", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-shaping-redis-'))
    const { port, password } = await valkey.get()
    const url = `redis://default:${password}@127.0.0.1:${port}`
    const prefix = `mta:${process.pid}:`
    const other = createRedisShapingBackend({ url, prefix })
    let server: Awaited<ReturnType<typeof createMta>> | undefined
    try {
      fs.writeFileSync(path.join(dir, 'services'), 'outbound\n')
      fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
      fs.writeFileSync(
        path.join(dir, 'outbound.ini'),
        `[shaping]\nenabled=true\nbackend=redis\nurl=${url}\nprefix=${prefix}\npoll=30ms\n`,
      )
      server = await createMta({ config: { dir }, log: { sinks: [recordSink()] } })
      await server.listen()
      await other.ready
      other.report({
        rule: 'site:google/0',
        action: 'suspend_source',
        source: 'default',
        site: 'google',
        threshold: 1,
        windowMs: 60_000,
        durationMs: 600_000,
        set: {},
        text: '421 4.7.28 slow down',
        startedAt: Date.now(),
      })
      const metrics = server.services.find(metricsServiceRef) as Registry
      await waitFor(
        async () =>
          (await metrics.render()).includes('outbound_shaping_overrides{action="suspend_source"} 1') ? true : undefined,
        'the override in this host',
      )
    } finally {
      await server?.close()
      other.close()
      await other.ended
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
