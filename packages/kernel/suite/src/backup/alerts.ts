import type { Logger } from 'haraka/core'
import type { JobStatus } from '../store-maintenance.ts'

export type AlertKind = 'failed' | 'overdue' | 'recovered'

export interface AlertState {
  /** When the backup job was first seen on; the clock of "no success yet". */
  readonly since: number | null
  readonly lastAlertAt: number | null
  /** An alert went out and no recovery notice followed. */
  readonly open: boolean
}

export interface AlertOptions {
  readonly alertAfterMs: number
  /** Least time between two alerts about one failure. */
  readonly repeatMs?: number
  readonly now: () => number
  readonly state: { load(): Promise<AlertState | null>; save(state: AlertState): Promise<void> }
  readonly send: (kind: AlertKind, detail: string) => Promise<void>
  readonly log: Logger
}

const DAY = 86_400_000

/**
 * The failure mail of the scheduled backup: one when a run fails (or none has succeeded for `alertAfterMs`), a repeat
 * at most once a day while it stays failing, and one when it recovers. Called after every tick with the job's status.
 */
export function createBackupAlerts(o: AlertOptions): (status: JobStatus) => Promise<void> {
  return async (status) => {
    const now = o.now()
    const held = (await o.state.load()) ?? { since: null, lastAlertAt: null, open: false }
    const state: AlertState = held.since === null ? { ...held, since: now } : held
    const reference = status.lastOkAt ?? (state.since as number)
    const quiet = now - reference > o.alertAfterMs
    const failing = status.lastError !== null || quiet
    const save = (next: AlertState) => o.state.save(next)
    if (!failing) {
      if (!state.open) return held.since === null ? save(state) : undefined
      return deliver('recovered', 'The backup ran and succeeded.', { ...state, open: false })
    }
    if (state.open && state.lastAlertAt !== null && now - state.lastAlertAt < (o.repeatMs ?? DAY)) return
    const detail =
      status.lastError === null
        ? `No backup has succeeded for more than ${Math.round(o.alertAfterMs / 3_600_000)} hours.`
        : status.lastError
    return deliver(status.lastError === null ? 'overdue' : 'failed', detail, { ...state, open: true, lastAlertAt: now })

    async function deliver(kind: AlertKind, detail: string, next: AlertState) {
      try {
        await o.send(kind, detail)
      } catch (err) {
        o.log.warn(`backup alert not sent: ${(err as Error).message}; trying again next minute`)
        return
      }
      await save(next)
    }
  }
}

export interface BackupNoticeInput {
  readonly me: string
  readonly to: readonly string[]
  readonly kind: AlertKind
  readonly detail: string
  readonly date: Date
  readonly messageId: string
}

const SUBJECT: Record<AlertKind, string> = {
  failed: 'backup failed',
  overdue: 'backup overdue',
  recovered: 'backup recovered',
}

/** Plain ASCII on one line: the detail is an error message and may hold anything. */
const oneLine = (text: string) => text.replace(/[^\x20-\x7e]+/g, ' ').trim()

/** The operators' mail about the scheduled backup (RFC 3834 `auto-generated`). */
export function backupNotice(o: BackupNoticeInput): Uint8Array {
  const lines = [
    `From: Haraka on ${o.me} <MAILER-DAEMON@${o.me}>`,
    `To: ${o.to.join(', ')}`,
    `Subject: [${o.me}] ${SUBJECT[o.kind]}`,
    `Date: ${o.date.toUTCString()}`,
    `Message-ID: ${o.messageId}`,
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=us-ascii',
    'Content-Transfer-Encoding: 7bit',
    '',
    o.kind === 'recovered'
      ? `The scheduled backup of ${o.me} works again.`
      : `The scheduled backup of ${o.me} needs attention:`,
    '',
    oneLine(o.detail),
    '',
    "The admin UI's Dashboard shows the job; haraka backup --list shows the sets at the destination.",
  ]
  return Buffer.from(`${lines.join('\r\n')}\r\n`)
}
