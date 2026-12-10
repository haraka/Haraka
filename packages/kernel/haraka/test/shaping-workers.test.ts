import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createLogger, textSink } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { supervise } from '../src/supervisor.ts'

describe('shaping backoff across supervised workers', () => {
  let dir = ''
  after(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  })

  it("applies one worker's trigger and operator change in every worker, including one that starts later", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-shaping-sup-'))
    const worker = path.join(dir, 'worker.mjs')
    const outbound = new URL('../../../services/outbound/src/tsa.ts', import.meta.url).href
    const sup = new URL('../src/supervisor.ts', import.meta.url).href
    // worker 1 reports a match on SIGHUP; each worker writes the overrides it holds, and how many workers it shares with
    await fs.writeFile(
      worker,
      `
      import fs from 'node:fs'
      import { ipcShapingBackend } from ${JSON.stringify(outbound)}
      import { WORKER_READY } from ${JSON.stringify(sup)}
      const n = process.env.HARAKA_WORKER
      const out = ${JSON.stringify(dir)} + '/w' + n + '.json'
      const backend = ipcShapingBackend()
      // write then rename: the test polls the file and must never read it half written
      backend.subscribe((o) => {
        fs.writeFileSync(out + '.tmp', JSON.stringify({ workers: process.env.HARAKA_WORKERS, o }))
        fs.renameSync(out + '.tmp', out)
      })
      process.on('SIGHUP', () => {
        if (n === '1')
          backend.report({ rule: 'site:g/0', action: 'suspend_site', source: 'a', site: 'g', threshold: 1,
            windowMs: 60000, durationMs: 600000, set: {}, text: '421 4.7.28 slow down' })
        // an operator's quarantine through worker 1's admin API
        if (n === '1')
          void backend.set({ id: 'admin:suspend_source|a|*', rule: 'admin', action: 'suspend_source', source: 'a',
            site: null, set: {}, reason: 'listed', createdAt: Date.now(), expiresAt: Date.now() + 600000, triggers: 1 })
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
    const s = supervise({ workers: 2, exec: worker, args: [], drainMs: 2000, log, mode: 'reuseport' })
    const read = async (n: number) => {
      const text = await fs.readFile(path.join(dir, `w${n}.json`), 'utf8').catch(() => '')
      const v = text ? (JSON.parse(text) as { workers: string; o: { site: string }[] }) : null
      return v && v.o.length === 2 ? v : undefined
    }
    try {
      await waitFor(() => lines.filter((l) => /worker \d ready/.test(l)).length === 2, 'two ready workers')
      s.reload()
      const w2 = await waitFor(() => read(2), "worker 2 holds the trigger's and the operator's overrides")
      assert.equal(w2.workers, '2')
      assert.deepEqual(w2.o.map((o) => o.site).toSorted(), ['g', null])
      await fs.rm(path.join(dir, 'w1.json'), { force: true })
      await s.restart()
      await waitFor(() => read(1), 'a restarted worker is brought up to date')
    } finally {
      await s.stop()
    }
  })

  it("keeps a source's warm-up cap over every worker", async () => {
    const wdir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-warmup-sup-'))
    const worker = path.join(wdir, 'worker.mjs')
    const src = (p: string) => JSON.stringify(new URL(p, import.meta.url).href)
    const today = new Date().toISOString().slice(0, 10)
    // each worker tries 10 sends from one warm-up source capped at 4 a day, and writes how many it made
    await fs.writeFile(
      worker,
      `
      import fs from 'node:fs'
      import { createLogger } from ${src('../../core/src/index.ts')}
      import { compileShaping, ipcShapingBackend, TrafficShaper } from ${src('../../../services/outbound/src/index.ts')}
      import { zoneResolver } from ${src('../../../../conformance/outbound/fake-dns.ts')}
      import { WORKER_READY } from ${src('../src/supervisor.ts')}
      const backend = ipcShapingBackend()
      const shaper = new TrafficShaper({
        dns: zoneResolver({}),
        shaping: compileShaping([{ version: 1, sources: { a: { warmup: { start: '${today}', schedule: [{ day: 1, per_day: 4 }] } } } }]),
        backend,
        workers: Number(process.env.HARAKA_WORKERS),
        log: createLogger({ sinks: [] }, { scope: 'boot' }),
      })
      const site = { id: 'mx:mx.test', policy: null }
      const item = (i) => ({ id: 'q' + i, tenant: null, mailFrom: { host: 'src.test' },
        destination: { class: 'remote', domain: 'x.test', transport: 'smtp', relay: null },
        origin: { session: null, txn: null, remoteIp: null, auth: null } })
      let sent = 0
      for (let i = 0; i < 10; i++) {
        if (!('waitMs' in shaper.reserve(site, item(i), 'default'))) sent++
        await new Promise((r) => setTimeout(r, 20))
      }
      fs.writeFileSync(${JSON.stringify(wdir)} + '/sent' + process.env.HARAKA_WORKER, String(sent))
      process.on('SIGTERM', () => {
        shaper.close()
        backend.close()
        process.exit(0)
      })
      process.send?.(WORKER_READY)
      setInterval(() => {}, 1000)
      `,
    )
    const lines: string[] = []
    const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })
    const s = supervise({ workers: 3, exec: worker, args: [], drainMs: 2000, log, mode: 'reuseport' })
    const sent = async () => {
      const counts = await Promise.all(
        [1, 2, 3].map((n) => fs.readFile(path.join(wdir, `sent${n}`), 'utf8').catch(() => '')),
      )
      return counts.every(Boolean) ? counts.map(Number) : undefined
    }
    try {
      const counts = await waitFor(sent, 'every worker done')
      assert.equal(
        counts.reduce((a, b) => a + b, 0),
        4,
      )
    } finally {
      await s.stop()
      await fs.rm(wdir, { recursive: true, force: true })
    }
  })
})
