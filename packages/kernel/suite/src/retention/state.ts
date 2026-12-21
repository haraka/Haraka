import { randomBytes } from 'node:crypto'
import type { AccountId, Cancellable } from 'haraka/core'
import { type ArchiveStore, listAll, readJson, segment, writeJson } from './archive.ts'
import type { AuditEvent, ExportRecord, Hold, Policy, RunReport } from './model.ts'

export const newId = () => randomBytes(9).toString('base64url')

/** A sortable key part for a time: keys list in time order. */
export const stamp = (at: number) => String(at).padStart(15, '0')

/** Where each change log stood at a time; tombstone trimming keeps back to the newest one older than the bound. */
export interface Checkpoints {
  readonly mail: readonly { readonly at: number; readonly modseq: string }[]
  readonly groupware: readonly { readonly at: number; readonly token: string }[]
  readonly files: readonly { readonly at: number; readonly token: string }[]
}

export interface Lease {
  readonly owner: string
  readonly until: number
}

const RUNS_KEPT = 50

/**
 * Policies, holds, the audit trail, exports, run reports, change-log checkpoints and the runner lease, one object
 * each under `state/` in the archive store. One object per record means concurrent writers on a cluster never
 * overwrite each other's records; only the lease is shared.
 */
export function createRetentionState(archive: ArchiveStore) {
  // records of one millisecond list in the order this process wrote them; the random id alone would shuffle them
  let written = 0
  const timeKey = (at: number, id: string) => `${stamp(at)}-${String(written++).padStart(12, '0')}-${id}`
  const all = async <T>(prefix: string, signal?: Cancellable): Promise<T[]> => {
    const out: T[] = []
    for (const key of await listAll(archive, prefix, signal)) {
      const value = await readJson<T>(archive, key, signal)
      if (value !== null) out.push(value)
    }
    return out
  }
  const latest = async <T>(prefix: string, limit: number, signal?: Cancellable): Promise<T[]> => {
    const keys = (await listAll(archive, prefix, signal)).slice(-limit).reverse()
    const out: T[] = []
    for (const key of keys) out.push((await readJson<T>(archive, key, signal)) as T)
    return out
  }
  return {
    policies: (signal?: Cancellable) => all<Policy>('state/policies/', signal),
    putPolicy: (p: Policy, signal?: Cancellable) => writeJson(archive, `state/policies/${p.id}.json`, p, signal),
    deletePolicy: (id: string, signal?: Cancellable) => archive.delete(`state/policies/${segment(id)}.json`, signal),
    holds: async (signal?: Cancellable) => [
      ...(await all<Hold>('state/holds/', signal)),
      ...(await all<Hold>('state/released-holds/', signal)),
    ],
    /** The holds in force: what the hold guard re-reads every few seconds, so released ones live apart. */
    activeHolds: (signal?: Cancellable) => all<Hold>('state/holds/', signal),
    async putHold(h: Hold, signal?: Cancellable) {
      if (h.releasedAt === null) return writeJson(archive, `state/holds/${h.id}.json`, h, signal)
      await writeJson(archive, `state/released-holds/${h.id}.json`, h, signal)
      await archive.delete(`state/holds/${h.id}.json`, signal)
    },
    async audit(e: Omit<AuditEvent, 'id'>, signal?: Cancellable): Promise<AuditEvent> {
      const event = { id: newId(), ...e }
      await writeJson(archive, `state/audit/${timeKey(e.at, event.id)}.json`, event, signal)
      return event
    },
    auditTrail: (limit: number, signal?: Cancellable) => latest<AuditEvent>('state/audit/', limit, signal),
    exports: (signal?: Cancellable) => all<ExportRecord>('state/exports/', signal),
    exportRecord: (id: string, signal?: Cancellable) =>
      readJson<ExportRecord>(archive, `state/exports/${segment(id)}.json`, signal),
    putExport: (e: ExportRecord, signal?: Cancellable) => writeJson(archive, `state/exports/${e.id}.json`, e, signal),
    /** Stores a report and drops all but the latest `RUNS_KEPT`. */
    async putRun(r: RunReport, signal?: Cancellable) {
      await writeJson(archive, `state/runs/${timeKey(r.startedAt, r.id)}.json`, r, signal)
      const keys = await listAll(archive, 'state/runs/', signal)
      for (const key of keys.slice(0, -RUNS_KEPT)) await archive.delete(key, signal)
    },
    runs: (limit: number, signal?: Cancellable) => latest<RunReport>('state/runs/', limit, signal),
    /** A kept report by run id. */
    async run(id: string, signal?: Cancellable): Promise<RunReport | null> {
      const key = (await listAll(archive, 'state/runs/', signal)).find((k) => k.endsWith(`-${id}.json`))
      return key === undefined ? null : readJson<RunReport>(archive, key, signal)
    },
    /** The newest kept run that deleted; a dry run deletes nothing, so the schedule does not count it. */
    lastRealRun: async (signal?: Cancellable) =>
      (await latest<RunReport>('state/runs/', RUNS_KEPT, signal)).find((r) => !r.dryRun) ?? null,
    checkpoints: async (account: AccountId, signal?: Cancellable): Promise<Checkpoints> => {
      // written before file storage existed: no `files` list
      const saved = await readJson<Partial<Checkpoints>>(archive, `state/checkpoints/${segment(account)}.json`, signal)
      return { mail: saved?.mail ?? [], groupware: saved?.groupware ?? [], files: saved?.files ?? [] }
    },
    putCheckpoints: (account: AccountId, c: Checkpoints, signal?: Cancellable) =>
      writeJson(archive, `state/checkpoints/${segment(account)}.json`, c, signal),
    lease: (signal?: Cancellable) => readJson<Lease>(archive, 'state/lease.json', signal),
    putLease: (l: Lease, signal?: Cancellable) => writeJson(archive, 'state/lease.json', l, signal),
    dropLease: (signal?: Cancellable) => archive.delete('state/lease.json', signal),
  }
}

export type RetentionState = ReturnType<typeof createRetentionState>
