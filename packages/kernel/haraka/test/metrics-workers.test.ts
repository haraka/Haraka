import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createLogger, textSink } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { mergeSnapshots, Registry, renderSnapshot } from '../src/metrics.ts'
import {
  createWorkerMetricsBridge,
  type IpcChannel,
  METRICS_COLLECT,
  METRICS_REPLY,
  METRICS_SCRAPE,
  METRICS_SNAPSHOT,
  safeSend,
  supervise,
} from '../src/supervisor.ts'

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  )

describe('multi-worker metrics aggregation', () => {
  it('merges counters, gauges and histograms across registries', () => {
    const a = new Registry()
    const b = new Registry()

    a.counter('sessions_total', 'SMTP sessions').inc(undefined, 3)
    b.counter('sessions_total', 'SMTP sessions').inc(undefined, 5)

    a.gauge('sessions_active', 'Open sessions').set(2)
    b.gauge('sessions_active', 'Open sessions').set(4)

    a.counter('transactions_total', 'Txns', ['outcome']).inc({ outcome: 'accept' }, 10)
    b.counter('transactions_total', 'Txns', ['outcome']).inc({ outcome: 'accept' }, 7)
    b.counter('transactions_total', 'Txns', ['outcome']).inc({ outcome: 'reject' }, 2)

    a.histogram('session_duration_seconds', 'Duration', [0.1, 1], ['listener']).observe(0.05, { listener: 'mx' })
    b.histogram('session_duration_seconds', 'Duration', [0.1, 1], ['listener']).observe(0.5, { listener: 'mx' })
    b.histogram('session_duration_seconds', 'Duration', [0.1, 1], ['listener']).observe(2.0, { listener: 'sub' })

    b.counter('only_b_total', 'Only worker B').inc()
    a.gauge('queue_oldest_queued_seconds', 'Oldest item', [], { merge: 'max' }).set(3)
    b.gauge('queue_oldest_queued_seconds', 'Oldest item', [], { merge: 'max' }).set(40)

    const merged = mergeSnapshots([a.snapshot(), b.snapshot()])
    const text = renderSnapshot(merged)

    assert.match(text, /haraka_sessions_total 8\n/)
    assert.match(text, /haraka_sessions_active 6\n/)
    assert.match(text, /haraka_transactions_total\{outcome="accept"\} 17\n/)
    assert.match(text, /haraka_transactions_total\{outcome="reject"\} 2\n/)
    assert.match(text, /haraka_session_duration_seconds_bucket\{listener="mx",le="0.1"\} 1\n/)
    assert.match(text, /haraka_session_duration_seconds_bucket\{listener="mx",le="1"\} 2\n/)
    assert.match(text, /haraka_session_duration_seconds_bucket\{listener="mx",le="\+Inf"\} 2\n/)
    assert.match(text, /haraka_session_duration_seconds_sum\{listener="mx"\} 0.55\n/)
    assert.match(text, /haraka_session_duration_seconds_count\{listener="mx"\} 2\n/)
    assert.match(text, /haraka_session_duration_seconds_count\{listener="sub"\} 1\n/)
    assert.match(text, /haraka_only_b_total 1\n/)
    // a gauge read per process whose merged value is the largest, not the sum
    assert.match(text, /haraka_queue_oldest_queued_seconds 40\n/)
  })

  it('worker bridge handles collect, scrape, timeout fallback and close', async () => {
    const reg = new Registry()
    reg.counter('hits_total', 'Hits').inc(undefined, 4)

    const listeners = new Set<(m: unknown) => void>()
    const sent: unknown[] = []
    const channel: IpcChannel = {
      send: (m) => void sent.push(m),
      on: (_ev, fn) => void listeners.add(fn),
      off: (_ev, fn) => void listeners.delete(fn),
    }
    const emit = (m: unknown) => {
      for (const fn of [...listeners]) fn(m)
    }

    const bridge = createWorkerMetricsBridge(reg, channel, 40)

    // Responds to METRICS_COLLECT (after the collectors ran)
    emit('ignored')
    emit({ type: METRICS_COLLECT, id: 'c1' })
    assert.equal(sent.length, 0)
    await new Promise((r) => setImmediate(r))
    const snapMsg = sent.pop() as { type: string; id: string; snapshot: unknown[] }
    assert.equal(snapMsg.type, METRICS_SNAPSHOT)
    assert.equal(snapMsg.id, 'c1')
    assert.equal(snapMsg.snapshot.length, 1)

    // Scrape resolves when METRICS_REPLY arrives
    const p1 = bridge.scrape()
    const req1 = sent.pop() as { type: string; id: string }
    assert.equal(req1.type, METRICS_SCRAPE)
    emit({ type: METRICS_REPLY, id: 'other', text: 'wrong' })
    emit({ type: METRICS_REPLY, id: req1.id, text: 'haraka_hits_total 99\n' })
    assert.equal(await p1, 'haraka_hits_total 99\n')

    // Timeout falls back to local registry
    const fallback = await bridge.scrape()
    assert.match(fallback, /haraka_hits_total 4\n/)

    // close() detaches listeners and resolves in-flight scrape with local metrics
    const p2 = bridge.scrape()
    bridge.close()
    assert.equal(listeners.size, 0)
    assert.match(await p2, /haraka_hits_total 4\n/)
  })

  describe('supervisor IPC aggregation across real worker processes', () => {
    let dir = ''
    after(async () => {
      if (dir) await fs.rm(dir, { recursive: true, force: true })
    })

    it('aggregates metrics from all workers when any worker scrapes', async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-metrics-sup-'))
      const outFile = path.join(dir, 'scraped.txt')
      const workerScript = path.join(dir, 'worker.mjs')
      const metricsUrl = new URL('../src/metrics.ts', import.meta.url).href
      const supUrl = new URL('../src/supervisor.ts', import.meta.url).href
      // worker 1 scrapes on SIGHUP, which the supervisor sends once both workers are ready
      await fs.writeFile(
        workerScript,
        `
        import fs from 'node:fs/promises'
        import { Registry } from ${JSON.stringify(metricsUrl)}
        import { createWorkerMetricsBridge, WORKER_READY } from ${JSON.stringify(supUrl)}
        const n = Number(process.env.HARAKA_WORKER)
        const reg = new Registry()
        reg.counter('work_total', 'Work done').inc(undefined, n * 10)
        reg.counter('per_worker_total', 'By worker', ['worker']).inc({ worker: String(n) }, n)
        const bridge = createWorkerMetricsBridge(reg)
        process.on('SIGHUP', async () => {
          if (n === 1) await fs.writeFile(${JSON.stringify(outFile)}, await bridge.scrape())
        })
        process.on('SIGTERM', () => {
          bridge.close()
          process.exit(0)
        })
        process.send?.(WORKER_READY)
        setInterval(() => {}, 1000)
        `,
      )

      const lines: string[] = []
      const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })
      const sup = supervise({
        workers: 2,
        exec: workerScript,
        args: [],
        drainMs: 2000,
        log,
        mode: 'reuseport',
      })
      try {
        await waitFor(() => lines.filter((l) => /worker \d ready/.test(l)).length === 2, 'two ready workers')
        sup.reload()
        const scraped = await waitFor(
          async () => (await fs.readFile(outFile, 'utf8').catch(() => '')) || undefined,
          "worker 1's scrape",
        )
        assert.match(scraped, /haraka_work_total 30\n/)
        assert.match(scraped, /haraka_per_worker_total\{worker="1"\} 1\n/)
        assert.match(scraped, /haraka_per_worker_total\{worker="2"\} 2\n/)
      } finally {
        await sup.stop()
      }
    })

    it('scrapes only ready workers so a booting worker does not stall /api/v1/metrics for 2s', async () => {
      const bootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-metrics-boot-'))
      try {
        const outFile = path.join(bootDir, 'scraped.txt')
        const listening = path.join(bootDir, 'listening')
        const asked = path.join(bootDir, 'asked')
        const workerScript = path.join(bootDir, 'worker.mjs')
        const metricsUrl = new URL('../src/metrics.ts', import.meta.url).href
        const supUrl = new URL('../src/supervisor.ts', import.meta.url).href
        await fs.writeFile(
          workerScript,
          `
          import fs from 'node:fs'
          import { Registry } from ${JSON.stringify(metricsUrl)}
          import { createWorkerMetricsBridge, METRICS_COLLECT, WORKER_READY } from ${JSON.stringify(supUrl)}
          const n = Number(process.env.HARAKA_WORKER)
          const reg = new Registry()
          reg.counter('ready_work_total', 'Work').inc(undefined, n * 5)
          if (n === 1) {
            const bridge = createWorkerMetricsBridge(reg)
            process.on('SIGHUP', async () => fs.writeFileSync(${JSON.stringify(outFile)}, await bridge.scrape()))
            process.on('SIGTERM', () => {
              bridge.close()
              process.exit(0)
            })
            process.send?.(WORKER_READY)
          } else {
            // worker 2 stays booting: it never sends WORKER_READY, and records being asked for a snapshot
            process.on('message', (m) => {
              if (m?.type === METRICS_COLLECT) fs.writeFileSync(${JSON.stringify(asked)}, '')
            })
            fs.writeFileSync(${JSON.stringify(listening)}, '')
            process.on('SIGTERM', () => process.exit(0))
          }
          setInterval(() => {}, 1000)
          `,
        )

        const lines: string[] = []
        const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })
        const sup = supervise({
          workers: 2,
          exec: workerScript,
          args: [],
          drainMs: 2000,
          log,
          mode: 'reuseport',
        })
        try {
          await waitFor(
            async () => lines.some((l) => /worker 1 ready/.test(l)) && (await exists(listening)),
            'worker 1 ready and worker 2 listening for IPC',
          )
          // SIGHUP goes to ready workers only: worker 1 scrapes
          sup.reload()
          const text = await waitFor(
            async () => (await fs.readFile(outFile, 'utf8').catch(() => '')) || undefined,
            "worker 1's scrape",
          )
          assert.match(text, /haraka_ready_work_total 5\n/)
          // had worker 2 been asked, the scrape would have waited for its snapshot: the file exists by now
          assert.equal(await exists(asked), false, 'the booting worker was asked for a snapshot')
        } finally {
          await sup.stop()
        }
      } finally {
        await fs.rm(bootDir, { recursive: true, force: true })
      }
    })

    it('safeSend guards disconnected, synchronously throwing, and async-erroring IPC channels', () => {
      let called = false
      assert.equal(
        safeSend(
          {
            connected: false,
            send: () => {
              called = true
              return true
            },
          },
          { type: 'x' },
        ),
        false,
      )
      assert.equal(called, false)

      assert.equal(
        safeSend(
          {
            connected: true,
            send: () => {
              throw new Error('ERR_IPC_CHANNEL_CLOSED')
            },
          },
          { type: 'x' },
        ),
        false,
      )

      let cbErr: Error | null | undefined
      assert.equal(
        safeSend(
          {
            connected: true,
            send: (_msg: unknown, cb?: (err: Error | null) => void) => {
              cb?.(new Error('EPIPE'))
              cbErr = null
              return true
            },
          },
          { type: 'x' },
        ),
        true,
      )
      assert.equal(cbErr, null)
    })
  })
})
