import type { QueueId } from '@haraka/core'
import type { QueueStore } from '@haraka/queue'
import { type CrashLoopResult, runCrashLoop } from '../../crash/loop.ts'
import { killHard } from '../../lib/spawn.ts'
import { readBody } from './kit.ts'
import { type QueueHost, spawnQueueHost } from './processes.ts'

export interface QueueCrashOptions {
  /** The module and data ref the host process opens (QueueHostModule). */
  readonly module: string
  readonly ref: string
  readonly iterations: number
  /** The same data opened in this process, after each kill. */
  inspect(): Promise<QueueStore>
  /** Store-specific checks after each kill (e.g. no half-written file); returns failures. */
  verify?(): Promise<string[]>
  readonly killAfterMs?: [number, number]
}

const DOMAINS = ['a.example', 'b.example'] as const

/** What the host acknowledged: enqueued bodies, and items whose completion resolved. */
export class QueueLedger {
  readonly acked = new Map<QueueId, string>()
  readonly completed = new Set<QueueId>()
  /** A completion in flight at the kill may or may not have landed. */
  readonly completing = new Set<QueueId>()
  counts = { enqueue: 0, complete: 0, defer: 0 }

  async check(store: QueueStore): Promise<string[]> {
    const failures: string[] = []
    const { items } = await store.list({}, { limit: 1_000_000 })
    const seen = new Map<QueueId, number>()
    for (const i of items) seen.set(i.id, (seen.get(i.id) ?? 0) + 1)
    for (const [id, n] of seen) if (n > 1) failures.push(`${id} listed ${n} times`)
    for (const [id, body] of this.acked) {
      const present = seen.has(id)
      if (this.completed.has(id)) {
        if (present) failures.push(`${id} completed but still queued`)
      } else if (!present && !this.completing.has(id)) {
        failures.push(`acknowledged ${id} lost`)
      } else if (present) {
        const got = await readBody(await store.body(id))
        if (got !== body) failures.push(`${id} body differs`)
      }
    }
    for (const id of this.completing) if (!seen.has(id)) this.completed.add(id)
    this.completing.clear()
    return failures
  }
}

/** One enqueue loop and one lease/complete-or-defer loop against the host until it is killed. */
async function enqueueOne(host: QueueHost, ledger: QueueLedger, n: number): Promise<void> {
  const body = `Subject: crash ${n}\r\n\r\n${'x'.repeat(n % 3000)}\r\n`
  const ids = await host.enqueue([`r${n}@${DOMAINS[n % 2]}`], body)
  for (const id of ids) ledger.acked.set(id, body)
  ledger.counts.enqueue++
}

async function workload(host: QueueHost, ledger: QueueLedger, alive: () => boolean): Promise<void> {
  let n = ledger.acked.size
  const enqueue = async () => {
    while (alive()) await enqueueOne(host, ledger, ++n)
  }
  const work = async () => {
    let k = 0
    while (alive()) {
      const got = await host.lease(DOMAINS[k % 2] as string, 2, 60_000)
      for (const l of got) {
        const how = ++k % 3 === 0 ? 'defer' : 'complete'
        if (how === 'complete') ledger.completing.add(l.id)
        await host.finish(l.token, how)
        if (how === 'complete') {
          ledger.completing.delete(l.id)
          ledger.completed.add(l.id)
        }
        ledger.counts[how]++
      }
      if (!got.length) await new Promise((r) => setTimeout(r, 2))
    }
  }
  await Promise.all([enqueue(), work()])
}

/**
 * kill -9 the host at random moments under load, each after at least one acknowledged enqueue; after each kill every
 * acknowledged item is where it was promised.
 */
export async function runQueueCrashLoop(opts: QueueCrashOptions): Promise<CrashLoopResult & { ledger: QueueLedger }> {
  const ledger = new QueueLedger()
  const result = await runCrashLoop<QueueHost>({
    iterations: opts.iterations,
    killAfterMs: opts.killAfterMs ?? [30, 250],
    async start() {
      const host = await spawnQueueHost(opts.module, opts.ref)
      // The kill timer starts after one acknowledged enqueue: on a loaded machine a timed kill can land before any.
      await enqueueOne(host, ledger, ledger.acked.size + 1).catch(async (err) => {
        await killHard(host.child)
        throw err
      })
      return { child: host.child, endpoints: host }
    },
    workload: (host, alive) => workload(host, ledger, alive),
    async check() {
      const store = await opts.inspect()
      try {
        return [...(await ledger.check(store)), ...((await opts.verify?.()) ?? [])]
      } finally {
        await store.close()
      }
    },
  })
  return { ...result, ledger }
}
