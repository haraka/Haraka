import type { DoctorReport, HostCertificate, PlannedChange } from './onboard.ts'
import { visibleToIndependent } from './dns-visible.ts'
import { formatTime } from './format.ts'
import { recordLabel } from './onboard.ts'
import { adminPublish } from './publish.i18n.ts'

/**
 * After a publish: `publishing` until the zone's name servers have the record, `published` while no independent
 * resolver has shown it (they answer from a cached copy without it), `visible` once one has.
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
    const check = report.checks.find((k) => k.id === c.id)
    const state = !check
      ? 'publishing'
      : visibleToIndependent(check)
        ? 'visible'
        : check.status === 'ok' || check.status === 'warn'
          ? 'published'
          : 'publishing'
    return { id: c.id, label: recordLabel(c.id), required: c.record.required, state }
  })
}

/**
 * The wait is over once every required record is visible and each certificate is issued or failed: a failed one is
 * ordered again by the server later, which the row says.
 */
export const waitDone = (rows: readonly WaitRow[], certificates: readonly HostCertificate[]): boolean =>
  rows.every((r) => !r.required || r.state === 'visible') &&
  certificates.every((c) => c.status === 'issued' || c.status === 'failed')

/** Seconds before the next check: 2, 4, 8, 16, then every 30. */
export const pollDelay = (attempt: number): number => Math.min(2 ** (attempt + 1), 30) * 1000

/** `m:ss`. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Why records are not visible yet, with the zone's negative TTL when the check found one. */
export function cacheNote(report: DoctorReport): string {
  if (report.negativeTtl === undefined) return adminPublish.t('cache.unknown')
  return adminPublish.t('cache.known', { count: Math.ceil(report.negativeTtl / 60) })
}

/** Why a certificate order failed, in plain words, from the CA's error name. */
export function failureReason(c: HostCertificate): string {
  switch (c.problem) {
    case 'dns':
      return adminPublish.t('wait.cert.reason.dns')
    case 'connection':
    case 'unauthorized':
    case 'incorrectResponse':
      return adminPublish.t('wait.cert.reason.challenge')
    case 'rateLimited':
      return adminPublish.t('wait.cert.reason.rateLimited', { time: formatTime(c.retryAt) })
    default:
      return adminPublish.t('wait.cert.reason.other')
  }
}

/** When the server orders again, unless the reason already says so (a rate limit). */
export const retryNote = (c: HostCertificate): string | null =>
  c.retryAt === undefined || c.problem === 'rateLimited'
    ? null
    : adminPublish.t('wait.cert.retry', { time: formatTime(c.retryAt) })
