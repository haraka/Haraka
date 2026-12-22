import type { FilesService } from '#files'
import { type Cancellable, createServiceRef, type KeyValueStore, type Logger, type Metrics } from 'haraka/core'

export type MaintenanceJob = 'gc' | 'sweep' | 'backup'

/** What `GET /api/v1/store/maintenance` reports of one job; times are ms since the epoch. */
export interface JobStatus {
  /** When the last run started. */
  readonly lastRunAt: number | null
  /** When the last run that found no error ended. */
  readonly lastOkAt: number | null
  readonly lastError: string | null
  /** 0: the job is off. */
  readonly intervalMs: number
  /** The backup job only: no success for this long needs an operator (the other jobs: three intervals). */
  readonly alertAfterMs?: number
}

export interface MaintenanceStatus {
  readonly gc: JobStatus
  readonly sweep: JobStatus
  /** Present when the store keeps files a backup covers (the SQLite store). */
  readonly backup?: JobStatus
}

export interface GcOutcome {
  readonly removed: number
  readonly bytes: number
}

export interface SweepOutcome {
  readonly accounts: number
  readonly purged: number
  readonly freedBytes: number
  /** One entry per account whose sweep failed. */
  readonly errors: readonly string[]
}

export interface BackupOutcome {
  readonly date: string
  readonly bytes: number
  readonly pruned: number
}

export interface StoreMaintenance {
  status(signal?: Cancellable): Promise<MaintenanceStatus>
  /** One GC now (`haraka store gc`). A real run is recorded like a scheduled one. Null while a GC or a backup runs. */
  gc(dryRun: boolean, signal?: Cancellable): Promise<GcOutcome | null>
  /** Runs the jobs that are due, if this process schedules; the timer's step. */
  tick(): Promise<void>
  /** Starts the timer when this process is the one that schedules. */
  start(): void
  stop(): Promise<void>
}

export const storeMaintenanceRef = createServiceRef<StoreMaintenance>('store.maintenance')

/** A job whose last run failed, or that has not succeeded within this many intervals, needs an operator. */
const OVERDUE_INTERVALS = 3

/** Whether `GET /api/v1/todo` counts storage: a job that is on, has run, and failed or went quiet. */
export function needsAttention(status: MaintenanceStatus, now: number): boolean {
  return [status.gc, status.sweep, ...(status.backup ? [status.backup] : [])].some(
    (job) =>
      job.intervalMs > 0 &&
      job.lastRunAt !== null &&
      (job.lastError !== null ||
        job.lastOkAt === null ||
        now - job.lastOkAt > (job.alertAfterMs ?? OVERDUE_INTERVALS * job.intervalMs)),
  )
}

export interface MaintenanceOptions {
  readonly log: Logger
  readonly metrics?: Metrics
  /** Shared by the processes (and nodes) of an install: the claim and the status live there. Looked up per use. */
  readonly kv: () => KeyValueStore | undefined
  readonly now?: () => number
  /** This process runs the scheduled jobs: the first process of the install (`firstProcess()`). */
  readonly schedule: boolean
  readonly tickMs?: number
  readonly gc: {
    readonly intervalMs: number
    run(dryRun: boolean, signal: Cancellable): Promise<GcOutcome>
    /** Before a real run: the step that ends it, or null while a backup holds the garbage collection off. */
    enter?(): Promise<(() => Promise<void>) | null>
  }
  /** Null: the store has nothing a backup covers. */
  readonly backup?: {
    readonly intervalMs: number
    readonly alertAfterMs: number
    run(signal: Cancellable): Promise<BackupOutcome>
    /** After every tick: tells the operators when the status calls for it. */
    watch?(status: JobStatus): Promise<void>
  } | null
  /** Null: files are not offered. */
  readonly sweep: { readonly intervalMs: number; run(signal: Cancellable): Promise<SweepOutcome> } | null
}

const EMPTY = { lastRunAt: null, lastOkAt: null, lastError: null } as const
type Record_ = Omit<JobStatus, 'intervalMs'>

const KEY = (job: MaintenanceJob) => `store.maintenance.${job}`
/** Long enough for nodes ticking in the same minute to see one winner; the run itself is recorded as started. */
const CLAIM_SECONDS = 60

/**
 * The scheduled blob GC and files sweep. The processes and nodes of an install share one record per job in the kv
 * service: a job runs when its last start is an interval old, and the first `incr` of a claim key wins the tick, so
 * a job runs once per install even when several nodes schedule it. A process without a shared kv keeps its own record.
 */
export function createMaintenance(o: MaintenanceOptions): StoreMaintenance {
  const now = o.now ?? Date.now
  const tickMs = o.tickMs ?? 60_000
  const local = new Map<MaintenanceJob, Record_>()
  const running = new Set<MaintenanceJob>()
  const stopping = new AbortController()
  let timer: ReturnType<typeof setInterval> | undefined
  let ticking: Promise<void> | null = null
  const runs = o.metrics?.counter('store_maintenance_runs_total', 'Store maintenance runs by job and result', [
    'job',
    'result',
  ])
  const lastRun = o.metrics?.gauge('store_maintenance_last_run_timestamp_seconds', 'Start of the last run of a job', [
    'job',
  ])
  const lastFreed = o.metrics?.gauge('store_gc_last_freed_bytes', 'Bytes the last blob GC run freed')
  const config = (job: MaintenanceJob) => (job === 'gc' ? o.gc : job === 'sweep' ? o.sweep : (o.backup ?? null))

  async function read(job: MaintenanceJob, signal?: Cancellable): Promise<Record_> {
    const shared = await o
      .kv()
      ?.get(KEY(job), signal)
      .catch(() => null)
    return (shared ? (JSON.parse(shared) as Record_) : local.get(job)) ?? EMPTY
  }

  async function write(job: MaintenanceJob, next: Record_) {
    local.set(job, next)
    await o
      .kv()
      ?.set(KEY(job), JSON.stringify(next))
      .catch((err: unknown) => o.log.warn(`store ${job}: its status was not saved: ${(err as Error).message}`))
  }

  async function execute<T>(job: MaintenanceJob, work: () => Promise<{ outcome: T; errors: readonly string[] }>) {
    const startedAt = now()
    const before = await read(job)
    await write(job, { ...before, lastRunAt: startedAt })
    lastRun?.set(startedAt / 1000, { job })
    running.add(job)
    try {
      const { outcome, errors } = await work()
      const error = errors.length
        ? `${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+${errors.length - 3})` : ''}`
        : null
      await write(job, { lastRunAt: startedAt, lastOkAt: error === null ? now() : before.lastOkAt, lastError: error })
      runs?.inc({ job, result: error === null ? 'ok' : 'error' })
      return outcome
    } catch (err) {
      await write(job, { lastRunAt: startedAt, lastOkAt: before.lastOkAt, lastError: (err as Error).message })
      runs?.inc({ job, result: 'error' })
      throw err
    } finally {
      running.delete(job)
    }
  }

  /** Null while a backup holds the garbage collection off: nothing is recorded, so the next tick tries again. */
  async function gcJob(signal: Cancellable) {
    const leave = o.gc.enter ? await o.gc.enter() : async () => undefined
    if (!leave) {
      o.log.info('store gc: waiting for a running backup')
      return null
    }
    try {
      const outcome = await execute('gc', async () => ({ outcome: await o.gc.run(false, signal), errors: [] }))
      lastFreed?.set(outcome.bytes)
      o.log.info(`store gc: removed ${outcome.removed} blobs (${outcome.bytes} bytes)`)
      return outcome
    } finally {
      await leave()
    }
  }

  async function backupJob(signal: Cancellable) {
    const outcome = await execute('backup', async () => ({
      outcome: await (o.backup as NonNullable<MaintenanceOptions['backup']>).run(signal),
      errors: [],
    }))
    o.log.info(`backup ${outcome.date}: ${outcome.bytes} bytes sent, ${outcome.pruned} old sets removed`)
  }

  async function sweepJob(signal: Cancellable) {
    const outcome = await execute('sweep', async () => {
      const r = await (o.sweep as NonNullable<MaintenanceOptions['sweep']>).run(signal)
      return { outcome: r, errors: r.errors }
    })
    const line = `files sweep: purged ${outcome.purged} rows (${outcome.freedBytes} bytes) in ${outcome.accounts} accounts`
    if (outcome.errors.length)
      o.log.warn(`${line}; ${outcome.errors.length} accounts failed: ${outcome.errors.join('; ')}`)
    else if (outcome.purged > 0) o.log.info(line)
  }

  async function scheduled(job: MaintenanceJob, signal: Cancellable) {
    const cfg = config(job)
    if (!cfg || cfg.intervalMs <= 0 || running.has(job)) return
    const last = (await read(job, signal)).lastRunAt
    if (last !== null && now() - last < cfg.intervalMs) return
    const kv = o.kv()
    if (kv && (await kv.incr(`${KEY(job)}.claim`, 1, CLAIM_SECONDS, signal)) !== 1) return
    try {
      await (job === 'gc' ? gcJob(signal) : job === 'sweep' ? sweepJob(signal) : backupJob(signal))
    } catch (err) {
      o.log.warn(`store ${job} failed: ${(err as Error).message}`)
    }
  }

  async function jobStatus(name: MaintenanceJob, signal?: Cancellable): Promise<JobStatus> {
    return {
      ...(await read(name, signal)),
      intervalMs: config(name)?.intervalMs ?? 0,
      ...(name === 'backup' && o.backup ? { alertAfterMs: o.backup.alertAfterMs } : {}),
    }
  }

  const tick = () => {
    if (!o.schedule) return Promise.resolve()
    ticking ??= (async () => {
      for (const job of ['gc', 'sweep', 'backup'] as const) await scheduled(job, stopping.signal)
      await o.backup?.watch?.(await jobStatus('backup'))
    })()
      .catch((err: unknown) => o.log.warn(`store maintenance: ${(err as Error).message}`))
      .finally(() => {
        ticking = null
      })
    return ticking
  }

  return {
    async status(signal) {
      return {
        gc: await jobStatus('gc', signal),
        sweep: await jobStatus('sweep', signal),
        ...(o.backup ? { backup: await jobStatus('backup', signal) } : {}),
      }
    },
    async gc(dryRun, signal) {
      const abort = signal ?? stopping.signal
      if (dryRun) return o.gc.run(true, abort)
      return running.has('gc') ? null : gcJob(abort)
    },
    tick,
    start() {
      if (!o.schedule || timer) return
      timer = setInterval(tick, tickMs)
      timer.unref()
    },
    async stop() {
      clearInterval(timer)
      timer = undefined
      stopping.abort()
      await ticking
    },
  }
}

/** One sweep over every account with file rows; an account that fails does not stop the others. */
export async function sweepFiles(
  files: Pick<FilesService, 'accounts' | 'sweep'>,
  signal?: Cancellable,
): Promise<SweepOutcome> {
  let accounts = 0
  let purged = 0
  let freedBytes = 0
  const errors: string[] = []
  for await (const page of files.accounts(signal))
    for (const account of page) {
      accounts++
      try {
        const r = await files.sweep(account, signal)
        purged += r.purged
        freedBytes += r.freedBytes
      } catch (err) {
        signal?.throwIfAborted()
        errors.push(`${account}: ${(err as Error).message}`)
      }
    }
  return { accounts, purged, freedBytes, errors }
}
