import type { ChildProcess } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { killHard } from '../lib/spawn.ts'

export interface CrashLoopOptions<E> {
  iterations: number
  start(): Promise<{ child: ChildProcess; endpoints: E }>
  /** load that runs until `alive()` turns false; errors from the killed server are expected */
  workload(endpoints: E, alive: () => boolean): Promise<unknown>
  /** after each kill: restart, read back and return every broken promise */
  check(iteration: number): Promise<string[]>
  /** the kill lands at a random time in [min, max) ms after the server is ready */
  killAfterMs?: [number, number]
  /** how long the workload may take to notice the dead server */
  settleMs?: number
  random?: () => number
  onIteration?(iteration: number): void
}

export interface CrashLoopResult {
  iterations: number
  meanKillMs: number
  failures: string[]
}

/** kill -9 at a random moment under load, then check, until a check fails or the iterations run out (07 §10a.1) */
export async function runCrashLoop<E>(opt: CrashLoopOptions<E>): Promise<CrashLoopResult> {
  const [min, max] = opt.killAfterMs ?? [20, 200]
  const random = opt.random ?? Math.random
  const failures: string[] = []
  let killTotal = 0
  let i = 0
  for (; i < opt.iterations && !failures.length; i++) {
    const { child, endpoints } = await opt.start()
    let up = true
    const work = opt.workload(endpoints, () => up).catch(() => undefined)
    const delay = min + Math.floor(random() * (max - min))
    await sleep(delay)
    up = false
    await killHard(child)
    const ac = new AbortController()
    try {
      await Promise.race([work, sleep(opt.settleMs ?? 2000, undefined, { signal: ac.signal }).catch(() => undefined)])
    } finally {
      ac.abort()
    }
    killTotal += delay
    failures.push(...(await opt.check(i)))
    opt.onIteration?.(i)
  }
  return { iterations: i, meanKillMs: i ? killTotal / i : 0, failures }
}
