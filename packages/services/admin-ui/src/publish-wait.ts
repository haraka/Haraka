import type { DoctorReport, HostCertificate, PlannedChange } from './onboard.ts'
import { recordLabel } from './onboard.ts'

/**
 * After a publish: `publishing` until the zone's name servers have the record, `published` while resolvers still
 * answer from a cached copy without it, `visible` once the server's resolver sees it.
 */
export type RecordWaitState = 'publishing' | 'published' | 'visible'

export interface WaitRow {
  readonly id: string
  readonly label: string
  readonly required: boolean
  readonly state: RecordWaitState
}

/** How long the wait polls before it asks whether to keep waiting. */
export const WAIT_MS = 5 * 60_000

/** The changes a publish wrote: creates, updates and the accepted conflicts. */
export const written = (changes: readonly PlannedChange[], accepted: ReadonlySet<string>): PlannedChange[] =>
  changes.filter((c) => c.kind === 'create' || c.kind === 'update' || (c.kind === 'conflict' && accepted.has(c.id)))

/** Each written record's state in `report`. */
export function waitRows(changes: readonly PlannedChange[], report: DoctorReport): WaitRow[] {
  return changes.map((c) => {
    const status = report.checks.find((k) => k.id === c.id)?.status
    const state = status === 'ok' || status === 'warn' ? 'visible' : status === 'pending' ? 'published' : 'publishing'
    return { id: c.id, label: recordLabel(c.id), required: c.record.required, state }
  })
}

/** The wait is over once every required record is visible and no certificate is still being ordered. */
export const waitDone = (rows: readonly WaitRow[], certificates: readonly HostCertificate[]): boolean =>
  rows.every((r) => !r.required || r.state === 'visible') && !certificates.some((c) => c.status === 'ordering')

/** Seconds before the next check: 2, 4, 8, 16, then every 30. */
export const pollDelay = (attempt: number): number => Math.min(2 ** (attempt + 1), 30) * 1000

/** `m:ss`. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Why records are not visible yet, with the zone's negative TTL when the check found one. */
export function cacheNote(report: DoctorReport): string {
  if (report.negativeTtl === undefined)
    return 'DNS caches can hold the old answer until its TTL runs out; records the DNS host has not published yet need a little longer.'
  const m = Math.ceil(report.negativeTtl / 60)
  return `They are published; DNS caches can hold the old answer for up to ${m} minute${m === 1 ? '' : 's'}.`
}
