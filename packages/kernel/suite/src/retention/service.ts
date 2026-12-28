import { randomBytes } from 'node:crypto'
import type { AccountId, Cancellable, Logger, Metrics } from 'haraka/core'
import type { FilesService } from '#files'
import type { GroupwareDriver, MailStoreDriver, StoreService } from '#store'
import { type PrincipalRef, type RetentionApi, retentionHandler } from './api.ts'
import type { ArchiveStore } from './archive.ts'
import { exportAccount, exportBase } from './export.ts'
import { createHoldGuard, type HoldGuard } from './hold.ts'
import { runRetention } from './job.ts'
import type { ExportRecord, RunReport, RunStarted, RunState } from './model.ts'
import type { Owner } from './resolve.ts'
import { createScheduler } from './scheduler.ts'
import { createRetentionState, newId, type RetentionState } from './state.ts'

export interface RetentionOptions {
  readonly archive: ArchiveStore
  readonly log: Logger
  readonly metrics?: Metrics
  readonly now?: () => number
  /** The account's owner, for tenant holds and policies; null without a directory. */
  readonly owner: (account: AccountId, signal?: Cancellable) => Promise<Owner | null>
  readonly principal: RetentionApi['principal']
  readonly tenantExists: RetentionApi['tenantExists']
  readonly actor: RetentionApi['actor']
  readonly holdRefreshMs: number
  readonly intervalMs: number
  /** 0: change logs are never trimmed. */
  readonly tombstoneMaxAgeMs: number
  readonly pageSize: number
  /** This process schedules runs (the first process of an install); the lease picks one node of a cluster. */
  readonly schedule: boolean
  /** Scheduler timings; defaults fit production. */
  readonly timing?: { readonly tickMs?: number; readonly leaseMs?: number; readonly settleMs?: number }
}

export interface RetentionParts {
  readonly store: StoreService
  readonly driver: MailStoreDriver
  readonly groupware?: GroupwareDriver
  readonly files?: Pick<FilesService, 'accounts' | 'open' | 'trimTombstones'>
}

export interface Retention {
  readonly state: RetentionState
  /** The store's `LegalHold` (`createStoreService` and `createGroupwareService` option `hold`). */
  readonly hold: HoldGuard
  /** Gives the job and exports the store, once it is built (it needs `hold` first). */
  attach(parts: RetentionParts): void
  readonly handle: (request: Request, signal?: Cancellable, client?: unknown) => Promise<Response>
  /** Null while a run of this process is in progress. */
  run(opts: { trigger: RunReport['trigger']; dryRun: boolean; actor: string }): Promise<RunReport> | null
  /** Reads the holds (a removal fails until they are known), then starts the scheduler. */
  start(): Promise<void>
  /** Stops the scheduler and waits for a run and the exports in flight. */
  stop(): Promise<void>
}

/** Retention policies, legal holds, archiving and exports over one archive store. */
export function createRetention(o: RetentionOptions): Retention {
  const now = o.now ?? Date.now
  const state = createRetentionState(o.archive)
  const m = o.metrics
  const deleted = m?.counter('retention_messages_deleted_total', 'Messages deleted by retention policies')
  const deletedBytes = m?.counter('retention_deleted_bytes_total', 'Bytes of the messages retention policies deleted')
  const archived = m?.counter(
    'retention_messages_archived_total',
    'Messages written to the archive store before deletion',
  )
  const kept = m?.counter('retention_held_copies_total', 'Copies a legal hold kept of removed messages and objects', [
    'kind',
  ])
  const trimmed = m?.counter(
    'retention_tombstones_trimmed_total',
    'Change-log entries trimmed past the tombstone bound',
  )
  const runsTotal = m?.counter('retention_runs_total', 'Retention runs by mode and result', ['mode', 'result'])
  const exportsTotal = m?.counter('retention_exports_total', 'Mailbox exports by result', ['result'])
  const hold = createHoldGuard({
    state,
    archive: o.archive,
    owner: o.owner,
    refreshMs: o.holdRefreshMs,
    now,
    onKept: (kind, n) => kept?.inc({ kind }, n),
    onRefreshError: (err) =>
      o.log.warn(`legal holds: kept the last list, reading it failed: ${(err as Error).message}`),
  })
  let parts: RetentionParts | null = null
  let running: Promise<RunReport> | null = null
  let current: RunStarted | null = null
  let lastFailure: { id: string; error: string } | null = null
  const exporting = new Set<Promise<unknown>>()
  const stopping = new AbortController()

  const attached = () => {
    if (!parts) throw new Error('retention: the store is not attached')
    return parts
  }

  function start(
    opts: { trigger: RunReport['trigger']; dryRun: boolean; actor: string },
    signal?: AbortSignal,
  ): { started: RunStarted; done: Promise<RunReport> } | null {
    if (running) return null
    const p = attached()
    const mode = opts.dryRun ? 'dry-run' : 'run'
    const started: RunStarted = {
      id: newId(),
      status: 'running',
      trigger: opts.trigger,
      dryRun: opts.dryRun,
      startedAt: now(),
    }
    current = started
    running = runRetention(
      {
        ...p,
        state,
        archive: o.archive,
        holds: hold,
        owner: o.owner,
        pageSize: o.pageSize,
        tombstoneMaxAgeMs: o.tombstoneMaxAgeMs,
        now,
        onDeleted: (n, bytes) => {
          deleted?.inc({}, n)
          deletedBytes?.inc({}, bytes)
        },
        onArchived: (n) => archived?.inc({}, n),
        onTrimmed: (n) => trimmed?.inc({}, n),
      },
      {
        trigger: opts.trigger,
        dryRun: opts.dryRun,
        signal: signal ?? stopping.signal,
        id: started.id,
        startedAt: started.startedAt,
      },
    )
      .then(async (report) => {
        runsTotal?.inc({ mode, result: report.errors.length ? 'error' : 'ok' })
        await state.audit({
          at: report.finishedAt,
          actor: opts.actor,
          action: 'run',
          target: report.id,
          detail: `${mode}: ${report.messages} messages in ${report.accounts} accounts, ${report.errors.length} errors`,
        })
        const line = `retention ${mode} ${report.id}: ${report.messages} messages (${report.bytes} bytes) in ${report.accounts} accounts, ${report.archived} archived, ${report.held} held, ${report.tombstones} tombstones trimmed`
        if (report.errors.length) o.log.warn(`${line}; errors: ${report.errors.join('; ')}`)
        else o.log.info(line)
        return report
      })
      .catch((err: unknown) => {
        runsTotal?.inc({ mode, result: 'error' })
        lastFailure = { id: started.id, error: (err as Error).message }
        throw err
      })
      .finally(() => {
        running = null
        current = null
      })
    return { started, done: running }
  }

  const run = (opts: { trigger: RunReport['trigger']; dryRun: boolean; actor: string }, signal?: AbortSignal) =>
    start(opts, signal)?.done ?? null

  /** Running until its report and audit line are written; then the kept report, or this process's last failure. */
  async function runState(id: string): Promise<RunState | null> {
    if (current?.id === id) return current
    const report = await state.run(id)
    if (report) return { ...report, status: 'done' }
    return lastFailure?.id === id ? { ...lastFailure, status: 'failed' } : null
  }

  async function startExport(p: PrincipalRef & { account: string }, actor: string): Promise<ExportRecord> {
    const parts = attached()
    const at = now()
    const id = newId()
    const started: ExportRecord = {
      id,
      principal: p.id,
      name: p.name,
      account: p.account as AccountId,
      status: 'running',
      createdAt: at,
      createdBy: actor,
      updatedAt: at,
      messages: 0,
      objects: 0,
      held: 0,
      bytes: 0,
      error: null,
      location: `${o.archive.location.replace(/\/$/, '')}/${exportBase(id)}/`,
    }
    await state.putExport(started)
    await state.audit({ at, actor, action: 'export', target: started.id, detail: `principal ${p.name}` })
    const job = exportAccount({ ...parts, archive: o.archive, state, now }, started, stopping.signal)
      .then((done) => {
        exportsTotal?.inc({ result: done.status })
        const line = `retention export ${done.id} of ${done.name}: ${done.status}, ${done.messages} messages, ${done.objects} objects`
        if (done.error) o.log.warn(`${line}: ${done.error}`)
        else o.log.info(line)
      })
      .catch((err: unknown) => o.log.error(`retention export ${started.id}: ${(err as Error).message}`))
      .finally(() => exporting.delete(job))
    exporting.add(job)
    return started
  }

  const scheduler = o.schedule
    ? createScheduler({
        state,
        owner: `${process.pid}-${randomBytes(6).toString('hex')}`,
        intervalMs: o.intervalMs,
        tickMs: o.timing?.tickMs ?? Math.min(o.intervalMs, 15 * 60_000),
        leaseMs: o.timing?.leaseMs ?? 10 * 60_000,
        settleMs: o.timing?.settleMs ?? 2_000,
        now,
        run: async (signal) => {
          await run({ trigger: 'schedule', dryRun: false, actor: 'retention' }, signal)
        },
        onError: (err) => o.log.error(`retention: ${(err as Error).message}`),
      })
    : null

  const handle = retentionHandler({
    state,
    archive: o.archive,
    holds: hold,
    now,
    principal: o.principal,
    tenantExists: o.tenantExists,
    actor: o.actor,
    run(dryRun, actor) {
      const s = start({ trigger: 'admin', dryRun, actor })
      if (!s) return null
      s.done.catch((err: unknown) => o.log.error(`retention run ${s.started.id} failed: ${(err as Error).message}`))
      return s.started
    },
    runState,
    startExport,
    status: async () => {
      const [last] = await state.runs(1)
      const real = await state.lastRealRun()
      return {
        archive: o.archive.location,
        intervalMs: o.intervalMs,
        tombstoneMaxAgeMs: o.tombstoneMaxAgeMs,
        holdRefreshMs: o.holdRefreshMs,
        running: running !== null,
        lastRun: last ?? null,
        nextRunAt: real ? real.startedAt + o.intervalMs : null,
        policies: (await state.policies()).length,
        activeHolds: (await state.activeHolds()).filter((h) => h.releasedAt === null).length,
      }
    },
  })

  return {
    state,
    hold,
    attach(p) {
      parts = p
    },
    handle,
    run: (opts) => run(opts),
    async start() {
      await hold.refresh()
      void scheduler?.start()
    },
    async stop() {
      stopping.abort()
      await scheduler?.stop()
      await running?.catch(() => undefined)
      await Promise.all(exporting)
    },
  }
}
