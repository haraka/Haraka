import type { Uid } from '@haraka/core'
import type { SequenceSet } from '../ast.ts'
import type { View } from './view.ts'

/** Thrown for a sequence number past the mailbox size: Dovecot's "Invalid messageset", a tagged BAD. */
export class InvalidSet extends Error {}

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
  spans.sort((p, q) => p[0] - q[0])
  const out: Uid[] = []
  let end = 0
  for (const [from, to] of spans) {
    for (let i = Math.max(from, end); i < to; i++) out.push(view.uids[i] as Uid)
    end = Math.max(end, to)
  }
  return out
}
