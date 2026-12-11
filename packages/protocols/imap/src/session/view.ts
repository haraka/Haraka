import type { Modseq, Uid } from 'haraka/core'
import type { MailboxInfo, UidSet } from 'haraka-suite/store'
import type { MailboxView } from '../session.ts'

/** `1:3,5,7:9` from ascending UIDs or sequence numbers; empty input is the empty string. */
export function formatSet(sorted: Iterable<number>): string {
  const parts: string[] = []
  let first = -1
  let last = -1
  for (const n of sorted) {
    if (n === last + 1 && first >= 0) {
      last = n
      continue
    }
    if (first >= 0) parts.push(first === last ? `${first}` : `${first}:${last}`)
    first = last = n
  }
  if (first >= 0) parts.push(first === last ? `${first}` : `${first}:${last}`)
  return parts.join(',')
}

/** The store's UidSet from ascending UIDs, without re-sorting. */
export function sortedUidSet(sorted: ArrayLike<Uid>): UidSet {
  const ranges: [Uid, Uid][] = []
  for (let i = 0; i < sorted.length; i++) {
    const uid = sorted[i] as Uid
    const r = ranges.at(-1)
    if (r && r[1] + 1 === uid) r[1] = uid
    else if (!r || r[1] < uid) ranges.push([uid, uid])
  }
  return { ranges }
}

/** First index in `a` (ascending) whose value is >= `x`. */
export function lowerBound(a: ArrayLike<number>, x: number): number {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((a[mid] as number) < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * The selected mailbox as this session's client knows it (08 §4.4). Sequence number n is `uids[n - 1]`. Changes from
 * the change log wait in `pending*` until the session may report them (RFC 9051 §7.5.1).
 */
export class View implements MailboxView {
  mailbox: MailboxInfo
  readonly readOnly: boolean
  uids: Uint32Array
  uidNext: Uid
  highestModseq: Modseq
  /** Change-log position (account-wide MODSEQ) up to which changes are read. */
  cursor: Modseq
  readonly expunged = new Set<Uid>()
  readonly arrived: Uid[] = []
  readonly changed = new Set<Uid>()
  /**
   * rev1 `\Recent` (RFC 3501 §2.3.2): messages this session was the first to be told about. Those present at SELECT
   * are a UID range (`recentAbove`, `recentTo`], so a 100k mailbox costs no set; later arrivals it claimed are a set.
   */
  readonly recent = new Set<Uid>()
  recentAbove: Uid = 0
  recentTo: Uid = 0
  /** MODSEQ last reported to the client per UID, so a change the client already saw is not repeated. */
  readonly reported = new Map<Uid, Modseq>()
  /** Keywords announced in FLAGS, lower-cased to their case. */
  readonly keywords = new Map<string, string>()
  deleted = false

  constructor(mailbox: MailboxInfo, readOnly: boolean, uids: Uint32Array, uidNext: Uid, highestModseq: Modseq) {
    this.mailbox = mailbox
    this.readOnly = readOnly
    this.uids = uids
    this.uidNext = uidNext
    this.highestModseq = highestModseq
    this.cursor = highestModseq
  }

  get exists(): number {
    return this.uids.length
  }

  get pendingExpunges(): readonly Uid[] {
    return [...this.expunged]
  }

  get pendingExists(): number {
    return this.arrived.length
  }

  /** The highest UID known here, reported or not. */
  get maxUid(): Uid {
    return this.arrived.at(-1) ?? this.uids[this.uids.length - 1] ?? 0
  }

  seqToUid(seq: number): Uid | undefined {
    return seq >= 1 ? this.uids[seq - 1] : undefined
  }

  uidToSeq(uid: Uid): number | undefined {
    const i = lowerBound(this.uids, uid)
    return this.uids[i] === uid ? i + 1 : undefined
  }

  has(uid: Uid): boolean {
    return this.uidToSeq(uid) !== undefined
  }

  /** Index range [from, to) of the UIDs within [lo, hi]. */
  span(lo: Uid, hi: Uid): [number, number] {
    return [lowerBound(this.uids, lo), lowerBound(this.uids, hi + 1)]
  }

  isRecent(uid: Uid): boolean {
    return (uid > this.recentAbove && uid <= this.recentTo) || this.recent.has(uid)
  }

  get recentCount(): number {
    const [from, to] = this.span(this.recentAbove + 1, this.recentTo)
    return Math.max(0, to - from) + this.recent.size
  }

  recentUids(): Uid[] {
    const [from, to] = this.span(this.recentAbove + 1, this.recentTo)
    return [...this.uids.subarray(from, Math.max(from, to)), ...[...this.recent].sort((a, b) => a - b)]
  }

  /** Removes the given UIDs; returns the sequence numbers to report, each valid when its EXPUNGE is sent. */
  remove(gone: ReadonlySet<Uid>): number[] {
    const seqs: number[] = []
    const kept = new Uint32Array(this.uids.length)
    let n = 0
    for (let i = 0; i < this.uids.length; i++) {
      const uid = this.uids[i] as Uid
      if (gone.has(uid)) {
        seqs.push(n + 1)
        this.changed.delete(uid)
        this.recent.delete(uid)
        this.reported.delete(uid)
      } else kept[n++] = uid
    }
    this.uids = kept.slice(0, n)
    return seqs
  }

  append(uids: readonly Uid[]): void {
    const next = new Uint32Array(this.uids.length + uids.length)
    next.set(this.uids)
    next.set(uids, this.uids.length)
    this.uids = next
  }
}
