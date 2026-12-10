import type { RetentionState } from './state.ts'

export interface SchedulerOptions {
  readonly state: RetentionState
  /** This process, as the lease names it. */
  readonly owner: string
  readonly intervalMs: number
  /** How often a process checks whether a run is due. */
  readonly tickMs: number
  /** How long a lease holds without renewal; the runner renews it at a third of that. */
  readonly leaseMs: number
  /** Between writing the lease and reading it back: the window in which a racing writer shows up. */
  readonly settleMs: number
  readonly now: () => number
  readonly run: (signal: AbortSignal) => Promise<void>
  readonly onError: (err: unknown) => void
  readonly sleep?: (ms: number) => Promise<void>
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

/**
 * One runner per install or cluster. Within an install only the first process schedules (the caller's choice);
 * across nodes, a lease object in the shared archive store: a node writes it, waits `settleMs` and reads it back,
 * and runs only if it still names itself. Object stores have no compare-and-swap here, so two nodes that write
 * within `settleMs` of each other may both run; every step of a run is safe to repeat (a purge finds nothing the
 * other already expunged, archive keys are per run), so the cost is duplicated work, never lost mail.
 * A run is due when the last report (any node's) of a run that was not a dry run started `intervalMs` ago or more.
 */
export function createScheduler(o: SchedulerOptions) {
  const sleep = o.sleep ?? pause
  const stop = new AbortController()
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<void> | null = null

  async function acquire(): Promise<boolean> {
    const held = await o.state.lease()
    if (held && held.owner !== o.owner && held.until > o.now()) return false
    await o.state.putLease({ owner: o.owner, until: o.now() + o.leaseMs })
    await sleep(o.settleMs)
    return (await o.state.lease())?.owner === o.owner
  }

  async function due(): Promise<boolean> {
    const last = await o.state.lastRealRun()
    return last === null || o.now() - last.startedAt >= o.intervalMs
  }

  async function tick(): Promise<void> {
    if (!(await due()) || !(await acquire())) return
    const renew = setInterval(
      () => void o.state.putLease({ owner: o.owner, until: o.now() + o.leaseMs }).catch(o.onError),
      o.leaseMs / 3,
    )
    renew.unref()
    try {
      // stop() can land while due() or acquire() awaits; a run started then would begin after shutdown.
      if (!stop.signal.aborted) await o.run(stop.signal)
    } finally {
      clearInterval(renew)
      if ((await o.state.lease())?.owner === o.owner) await o.state.dropLease()
    }
  }

  const fire = () => {
    running ??= tick()
      .catch(o.onError)
      .finally(() => {
        running = null
      })
    return running
  }

  return {
    /** Checks at once, then every `tickMs` (unref'd). */
    start() {
      timer = setInterval(fire, o.tickMs)
      timer.unref()
      return fire()
    },
    tick: fire,
    async stop() {
      clearInterval(timer)
      stop.abort()
      await running
    },
  }
}
