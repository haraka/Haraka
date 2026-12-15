import type { Uid } from 'haraka/core'
import type { UidSet } from '#store'
import type { SequenceSet } from '../ast.ts'
import type { View } from './view.ts'

/** Thrown for a sequence number past the mailbox size: Dovecot's "Invalid messageset", a tagged BAD. */
export class InvalidSet extends Error {}

/** The index spans [from, to) of the view a sequence set names, ascending by start. */
function spansOf(set: Extract<SequenceSet, { type: 'set' }>, uid: boolean, view: View, strict: boolean) {
  const spans: [number, number][] = []
  const n = view.exists
  for (const [a, b] of set.ranges) {
    if (uid) {
      const max = view.uids[n - 1] ?? 0
      const x = a === '*' ? max : a
      const y = b === '*' ? max : b
      spans.push(view.span(Math.min(x, y), Math.max(x, y)))
      continue
    }
    const x = a === '*' ? n : a
    const y = b === '*' ? n : b
    if (strict && (x > n || y > n || x < 1 || y < 1)) throw new InvalidSet('Invalid messageset')
    const lo = Math.max(1, Math.min(x, y))
    const hi = Math.min(n, Math.max(x, y))
    if (lo <= hi) spans.push([lo - 1, hi])
  }
  return spans.sort((p, q) => p[0] - q[0])
}

/**
 * The UIDs a sequence set names in the view, ascending. `*` is the last message (or the highest UID); a UID range
 * matches only UIDs the view has. Sequence numbers past EXISTS are refused when `strict` (FETCH, STORE, COPY, MOVE).
 */
export function resolveSet(
  set: SequenceSet,
  uid: boolean,
  view: View,
  saved: readonly Uid[] | null,
  strict: boolean,
): Uid[] {
  if (set.type === 'saved') return (saved ?? []).filter((u) => view.has(u))
  const out: Uid[] = []
  let end = 0
  for (const [from, to] of spansOf(set, uid, view, strict)) {
    for (let i = Math.max(from, end); i < to; i++) out.push(view.uids[i] as Uid)
    end = Math.max(end, to)
  }
  return out
}

/**
 * `resolveSet` (not strict) for a store query, without listing the UIDs: a span of the view is one UID range, since
 * the store holds no message between two the view knows that the view does not know too.
 */
export function resolveRanges(set: Extract<SequenceSet, { type: 'set' }>, uid: boolean, view: View): UidSet {
  const ranges: [Uid, Uid][] = []
  let end = 0
  for (const [from, to] of spansOf(set, uid, view, false)) {
    if (from >= to) continue
    const last = ranges.at(-1)
    if (last && from <= end) last[1] = view.uids[Math.max(end, to) - 1] as Uid
    else ranges.push([view.uids[from] as Uid, view.uids[to - 1] as Uid])
    end = Math.max(end, to)
  }
  return { ranges }
}
