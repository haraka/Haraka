import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { createSqliteQueueStore } from '#haraka/queue-sqlite/index'
import { request } from './million.ts'

/**
 * Injection into one `haraka/queue-sqlite` file from `processes` processes at once, as `smtp.ini nodes` workers
 * enqueue it: each process enqueues its part of `messages` (one recipient each, over 1000 domains) with `concurrency`
 * enqueues in flight, as bulk-inject does. Reports messages per second over the whole run, CPU ms per message over
 * every process, and the peak size of the shared WAL.
 */

export interface ChildResult {
  readonly messages: number
  /** Enqueues that failed, and their distinct errors. */
  readonly failed: number
  readonly errors: readonly string[]
  readonly start: number
  readonly end: number
  /** User and system CPU of the process while it enqueued, in ms. */
  readonly cpuMs: number
}

export interface InjectReport {
  readonly processes: number
  readonly messages: number
  readonly concurrency: number
  readonly fsync: boolean
  readonly failed: number
  readonly errors: readonly string[]
  readonly perSec: number
  readonly cpuMsPerMessage: number
  /** The largest size of `queue.sqlite-wal` seen during the run, sampled every 20 ms. */
  readonly walPeakMb: number
}

/** One process's part: enqueues `messages` from `first` on, `concurrency` at a time. */
export async function child(dir: string, first: number, messages: number, concurrency: number, fsync: boolean) {
  const store = createSqliteQueueStore({ dir, fsync })
  await store.opened
  const cpu = process.cpuUsage()
  const start = Date.now()
  let next = first
  const end = first + messages
  let failed = 0
  const errors = new Set<string>()
  const worker = async () => {
    while (next < end)
      await store.enqueue(request(next++, 1, 1000)).catch((err: Error) => {
        failed++
        errors.add(err.message)
      })
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  const stop = Date.now()
  const used = process.cpuUsage(cpu)
  await store.close()
  return {
    messages,
    failed,
    errors: [...errors],
    start,
    end: stop,
    cpuMs: (used.user + used.system) / 1000,
  } satisfies ChildResult
}

export async function run(o: {
  processes: number
  messages: number
  concurrency: number
  fsync: boolean
}): Promise<InjectReport> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-bench-inject-'))
  try {
    // made once, so the children do not race for the schema
    const store = createSqliteQueueStore({ dir })
    await store.opened
    await store.close()
    const per = Math.ceil(o.messages / o.processes)
    const parts = Array.from({ length: o.processes }, (_, i) => {
      const n = Math.min(per, o.messages - i * per)
      const args = [import.meta.filename, '--child', dir, String(i * per), String(n), String(o.concurrency)]
      return promisify(execFile)(process.execPath, [...args, String(o.fsync)], { maxBuffer: 1 << 20 })
    })
    let walPeak = 0
    let running = true
    const all = Promise.allSettled(parts).finally(() => {
      running = false
    })
    while (running) {
      walPeak = Math.max(walPeak, statSync(path.join(dir, 'queue.sqlite-wal'), { throwIfNoEntry: false })?.size ?? 0)
      await new Promise((r) => setTimeout(r, 20))
    }
    const settled = await all
    const failed = settled.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
    const results = settled.map(
      (r) => JSON.parse((r as PromiseFulfilledResult<{ stdout: string }>).value.stdout) as ChildResult,
    )
    const ms = Math.max(...results.map((r) => r.end)) - Math.min(...results.map((r) => r.start))
    const cpu = results.reduce((a, r) => a + r.cpuMs, 0)
    return {
      processes: o.processes,
      messages: o.messages,
      concurrency: o.concurrency,
      fsync: o.fsync,
      failed: results.reduce((a, r) => a + r.failed, 0),
      errors: [...new Set(results.flatMap((r) => r.errors))],
      perSec: Math.round(o.messages / (ms / 1000)),
      cpuMsPerMessage: Number((cpu / o.messages).toFixed(3)),
      walPeakMb: Math.round(walPeak / 1024 / 1024),
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/**
 * `node bench/queue/inject.ts [--processes 1] [--messages 20000] [--concurrency 64] [--fsync true]`: prints the report
 * as JSON.
 */
export async function main(argv: string[]): Promise<InjectReport | ChildResult> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      child: { type: 'boolean', default: false },
      processes: { type: 'string', default: '1' },
      messages: { type: 'string', default: '20000' },
      concurrency: { type: 'string', default: '64' },
      fsync: { type: 'string', default: 'true' },
    },
  })
  if (values.child) {
    const [dir, first, n, concurrency, fsync] = positionals as [string, string, string, string, string]
    return child(dir, Number(first), Number(n), Number(concurrency), fsync === 'true')
  }
  return run({
    processes: Number(values.processes),
    messages: Number(values.messages),
    concurrency: Number(values.concurrency),
    fsync: values.fsync === 'true',
  })
}

if (import.meta.main) process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)))}\n`)
