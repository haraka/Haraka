import { fork } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLogger } from 'haraka/core'
import { createFsQueueStore, partitionOf } from 'haraka/queue'
import { benchRequest, benchRunner } from './v4.ts'

export interface PartitionedRun {
  readonly port: number
  readonly messages: number
  readonly size: number
  /** Connections per worker. */
  readonly concurrency: number
  readonly workers: number
  /** `drain`: every worker enqueues its share, then all deliver; `relay`: they enqueue while delivering. */
  readonly mode: 'drain' | 'relay'
  readonly fsync: boolean
}

interface WorkerArgs {
  readonly o: PartitionedRun
  readonly index: number
  readonly dir: string
}

type ToWorker = { readonly cmd: 'index'; readonly count: number } | { readonly cmd: 'go' } | { readonly cmd: 'stop' }
type FromWorker = { readonly queued: string[] } | { readonly indexed: true } | { readonly cpuMs: number }

/**
 * The FS queue as the workers of `smtp.ini nodes > 0` use it: `workers` processes, each with a partitioned store of
 * one shared directory and its own outbound runner. Wall time and the CPU of every worker count from the start of
 * delivery (relay: from the first enqueue) until the sink has `messages`.
 */
export async function runPartitioned(
  o: PartitionedRun,
  delivered: () => Promise<number>,
  entry = import.meta.filename,
): Promise<{ ms: number; cpuMs: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-outbound-part-'))
  const workers = Array.from({ length: o.workers }, (_, index) =>
    fork(entry, [JSON.stringify({ o, index, dir } satisfies WorkerArgs)]),
  )
  const next = (w: (typeof workers)[number]) =>
    new Promise<FromWorker>((resolve, reject) => {
      w.once('message', (m: FromWorker) => resolve(m))
      w.once('exit', (code) => reject(new Error(`bench worker exited ${code}`)))
    })
  try {
    // drain: each worker has its share indexed (a peer's enqueue reaches it by the watch) before the clock starts
    const queued = (await Promise.all(workers.map(next))) as { queued: string[] }[]
    const counts = workers.map(() => 0)
    for (const id of queued.flatMap((q) => q.queued))
      counts[partitionOf(id, o.workers)] = (counts[partitionOf(id, o.workers)] as number) + 1
    const indexed = workers.map(next)
    for (const [i, w] of workers.entries()) w.send({ cmd: 'index', count: counts[i] as number } satisfies ToWorker)
    await Promise.all(indexed)
    const start = await delivered()
    const t0 = performance.now()
    const stopped = workers.map(next)
    for (const w of workers) w.send({ cmd: 'go' } satisfies ToWorker)
    while ((await delivered()) - start < o.messages) await new Promise((r) => setTimeout(r, 20))
    const ms = performance.now() - t0
    for (const w of workers) w.send({ cmd: 'stop' } satisfies ToWorker)
    const cpu = (await Promise.all(stopped)) as { cpuMs: number }[]
    return { ms, cpuMs: cpu.reduce((sum, c) => sum + c.cpuMs, 0) }
  } finally {
    for (const w of workers) if (w.exitCode === null) w.kill()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** One worker: its share is every `workers`-th message. */
async function worker({ o, index, dir }: WorkerArgs): Promise<void> {
  const log = createLogger({ sinks: [], level: 'warn' }, { scope: `worker:${index + 1}` })
  const store = createFsQueueStore({ dir, log, fsync: o.fsync, partition: { index, count: o.workers } })
  await store.opened
  const { runner, pool } = benchRunner(store, o, log)
  const share = Array.from({ length: Math.ceil((o.messages - index) / o.workers) }, (_, k) => index + k * o.workers)
  const enqueue = async (from: number[]) => {
    for (let i = from.shift(); i !== undefined; i = from.shift()) await store.enqueue(benchRequest(i, o.size))
  }
  const send = (m: FromWorker) => process.send?.(m)
  const ids: string[] = []
  if (o.mode === 'drain')
    for (const i of share.splice(0)) for (const item of await store.enqueue(benchRequest(i, o.size))) ids.push(item.id)
  let cpu0 = process.cpuUsage()
  process.on('message', async (m: ToWorker) => {
    if (m.cmd === 'index') {
      const ready = async () => (await store.ready()).reduce((sum, r) => sum + r.count, 0)
      while ((await ready()) < m.count) await new Promise((r) => setTimeout(r, 20))
      send({ indexed: true })
      return
    }
    if (m.cmd === 'go') {
      cpu0 = process.cpuUsage()
      runner.start()
      // as many enqueues at once as connections, like SMTP sessions relaying into the queue
      if (o.mode === 'relay') await Promise.all(Array.from({ length: o.concurrency }, () => enqueue(share)))
      return
    }
    const cpu = process.cpuUsage(cpu0)
    await runner.drain(1000)
    await pool.close()
    await store.close()
    send({ cpuMs: (cpu.user + cpu.system) / 1000 })
    process.disconnect()
  })
  send({ queued: ids })
}

if (import.meta.main) await worker(JSON.parse(process.argv[2] as string) as WorkerArgs)
