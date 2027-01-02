import type { Op } from './history.ts'

/** What a read of the mailbox saw (IMAP SELECT data and one entry per message). */
export interface Snapshot {
  readonly uidValidity: number
  readonly uidNext: number
  readonly highestModseq: number
  /** In the order the server listed them. */
  readonly messages: readonly SnapshotMessage[]
}

export interface SnapshotMessage {
  readonly uid: number
  readonly id: string | null
  readonly intact: boolean | null
}

export interface LostMessage {
  readonly id: string
  readonly ackedAt: number
  /** The last nemesis step before the acknowledgement and how long before it. */
  readonly after: { readonly f: string; readonly msBefore: number } | null
}

export interface MailResult {
  readonly verdict: 'valid' | 'valid-with-duplicates' | 'invalid'
  readonly attempted: number
  readonly acknowledged: number
  readonly indeterminate: number
  readonly rejected: number
  readonly read: number
  /** Acknowledged with 250 after DATA, absent from the final read. */
  readonly lost: readonly LostMessage[]
  /** Unknown outcome, present in the final read. */
  readonly recovered: readonly string[]
  /** Read but never attempted. */
  readonly unexpected: readonly string[]
  /** Rejected with a reply, yet present. */
  readonly rejectedButPresent: readonly string[]
  /** Present more than once, with the count. */
  readonly duplicated: Readonly<Record<string, number>>
  /** The body no longer matches its hash. */
  readonly corrupted: readonly string[]
  /** Seen by an earlier read, absent from a later one, although the workload deletes nothing. */
  readonly vanished: readonly string[]
  /** Seen under one UID and later under another. */
  readonly uidChanged: readonly { readonly id: string; readonly before: number; readonly after: number }[]
  readonly uidValidityChanged: boolean
  /** Reads where UIDNEXT or HIGHESTMODSEQ went down, or UIDNEXT was not above every UID. */
  readonly counterRegressions: readonly string[]
  /** Reads that listed UIDs out of strictly increasing order. */
  readonly uidOrderViolations: readonly number[]
  readonly finalReadFound: boolean
}

export const NEMESIS = 'nemesis'

function isOk(op: Op, f: string): boolean {
  return op.type === 'ok' && op.f === f
}

/**
 * The set check over one mailbox: every message the workload tried to deliver is either acknowledged, rejected or of
 * unknown outcome; after recovery the mailbox must hold each acknowledged one, must hold nothing else, and no read
 * may contradict an earlier one. Duplicates are reported apart: local delivery is documented as at-least-once.
 */
export function checkMail(history: readonly Op[], options: { readonly strictDuplicates?: boolean } = {}): MailResult {
  const sends = new Map<string, { outcome: 'ok' | 'fail' | 'info'; time: number }>()
  for (const op of history) {
    if (op.f !== 'send') continue
    const id = (op.value as { id: string }).id
    sends.set(id, { outcome: op.type === 'invoke' ? 'info' : op.type, time: op.time })
  }
  const snapshots = history.filter((op) => isOk(op, 'snapshot') || isOk(op, 'final-read'))
  const final = history.findLast((op) => isOk(op, 'final-read'))
  const finalSnap = final?.value as Snapshot | undefined

  const counts = new Map<string, number>()
  const unexpected: string[] = []
  const corrupted: string[] = []
  for (const m of finalSnap?.messages ?? []) {
    const key = m.id ?? `uid-${m.uid}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    if (m.id === null || !sends.has(m.id)) unexpected.push(key)
    if (m.intact === false) corrupted.push(key)
  }

  const nemesis = history.filter((op) => op.process === NEMESIS && op.type === 'invoke')
  const lost: LostMessage[] = []
  const recovered: string[] = []
  const rejectedButPresent: string[] = []
  for (const [id, s] of sends) {
    const present = (counts.get(id) ?? 0) > 0
    if (s.outcome === 'ok' && !present && finalSnap) {
      const before = nemesis.findLast((n) => n.time <= s.time)
      lost.push({ id, ackedAt: s.time, after: before ? { f: before.f, msBefore: s.time - before.time } : null })
    }
    if (s.outcome === 'info' && present) recovered.push(id)
    if (s.outcome === 'fail' && present) rejectedButPresent.push(id)
  }
  const duplicated = Object.fromEntries([...counts].filter(([, n]) => n > 1))

  const vanished: string[] = []
  const uidChanged: { id: string; before: number; after: number }[] = []
  const counterRegressions: string[] = []
  const uidOrderViolations: number[] = []
  const firstUid = new Map<string, number>()
  const validities = new Set<number>()
  let prev: Snapshot | undefined
  for (const op of snapshots) {
    const snap = op.value as Snapshot
    validities.add(snap.uidValidity)
    const top = Math.max(0, ...snap.messages.map((m) => m.uid))
    if (snap.uidNext <= top) counterRegressions.push(`read ${op.index}: UIDNEXT ${snap.uidNext} not above UID ${top}`)
    if (snap.messages.some((m, i) => i > 0 && m.uid <= (snap.messages[i - 1] as { uid: number }).uid))
      uidOrderViolations.push(op.index)
    if (prev && prev.uidValidity === snap.uidValidity) {
      if (snap.uidNext < prev.uidNext)
        counterRegressions.push(`read ${op.index}: UIDNEXT ${prev.uidNext} -> ${snap.uidNext}`)
      if (snap.highestModseq < prev.highestModseq)
        counterRegressions.push(`read ${op.index}: HIGHESTMODSEQ ${prev.highestModseq} -> ${snap.highestModseq}`)
    }
    const now = new Map<string, number[]>()
    for (const m of snap.messages) if (m.id !== null) now.set(m.id, [...(now.get(m.id) ?? []), m.uid])
    for (const [id, uid] of firstUid) {
      const at = now.get(id)
      if (at === undefined) {
        if (!vanished.includes(id)) vanished.push(id)
      } else if (!at.includes(uid) && !uidChanged.some((c) => c.id === id))
        uidChanged.push({ id, before: uid, after: at[0] as number })
    }
    for (const [id, uids] of now) if (!firstUid.has(id)) firstUid.set(id, uids[0] as number)
    prev = snap
  }
  const uidValidityChanged = validities.size > 1

  const invalid =
    !finalSnap ||
    lost.length > 0 ||
    unexpected.length > 0 ||
    rejectedButPresent.length > 0 ||
    corrupted.length > 0 ||
    vanished.length > 0 ||
    uidChanged.length > 0 ||
    uidValidityChanged ||
    counterRegressions.length > 0 ||
    uidOrderViolations.length > 0 ||
    (options.strictDuplicates === true && Object.keys(duplicated).length > 0)
  const outcomes = [...sends.values()].map((s) => s.outcome)
  return {
    verdict: invalid ? 'invalid' : Object.keys(duplicated).length > 0 ? 'valid-with-duplicates' : 'valid',
    attempted: sends.size,
    acknowledged: outcomes.filter((o) => o === 'ok').length,
    indeterminate: outcomes.filter((o) => o === 'info').length,
    rejected: outcomes.filter((o) => o === 'fail').length,
    read: finalSnap?.messages.length ?? 0,
    lost,
    recovered,
    unexpected,
    rejectedButPresent,
    duplicated,
    corrupted,
    vanished,
    uidChanged,
    uidValidityChanged,
    counterRegressions,
    uidOrderViolations,
    finalReadFound: finalSnap !== undefined,
  }
}
