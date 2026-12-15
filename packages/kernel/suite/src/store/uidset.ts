import type { Uid } from 'haraka/core'
import type { UidRange, UidSet } from './model.ts'

export const EMPTY_UID_SET: UidSet = { ranges: [] }

/** Builds the canonical set (sorted, merged ranges) from UIDs in any order, duplicates allowed. */
export function uidSet(uids: Iterable<Uid>): UidSet {
  const sorted = [...new Set(uids)].sort((a, b) => a - b)
  const ranges: [Uid, Uid][] = []
  for (const uid of sorted) {
    const last = ranges.at(-1)
    if (last && last[1] + 1 === uid) last[1] = uid
    else ranges.push([uid, uid])
  }
  return { ranges }
}

export function uidRange(first: Uid, last: Uid): UidSet {
  return first > last ? EMPTY_UID_SET : { ranges: [[first, last]] }
}

export function* uidsOf(set: UidSet): Generator<Uid> {
  for (const [first, last] of set.ranges) for (let uid = first; uid <= last; uid++) yield uid
}

/** The members of `set` present in `sorted` (ascending), without expanding open ranges such as `1:4294967295`. */
export function intersectSorted(set: UidSet, sorted: ArrayLike<Uid>): Uid[] {
  const out: Uid[] = []
  for (let i = 0; i < sorted.length; i++) {
    const uid = sorted[i] as Uid
    if (hasUid(set, uid)) out.push(uid)
  }
  return out
}

export function hasUid(set: UidSet, uid: Uid): boolean {
  let lo = 0
  let hi = set.ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [first, last] = set.ranges[mid] as UidRange
    if (uid < first) hi = mid - 1
    else if (uid > last) lo = mid + 1
    else return true
  }
  return false
}

/** The UIDs in both sets, as ranges. */
export function intersectUidSets(a: UidSet, b: UidSet): UidSet {
  const out: [Uid, Uid][] = []
  let i = 0
  let j = 0
  while (i < a.ranges.length && j < b.ranges.length) {
    const [a1, a2] = a.ranges[i] as UidRange
    const [b1, b2] = b.ranges[j] as UidRange
    const first = Math.max(a1, b1)
    const last = Math.min(a2, b2)
    if (first <= last) out.push([first, last])
    if (a2 < b2) i++
    else j++
  }
  return { ranges: out }
}

export function uidCount(set: UidSet): number {
  let n = 0
  for (const [first, last] of set.ranges) n += last - first + 1
  return n
}

export function isEmptyUidSet(set: UidSet): boolean {
  return set.ranges.length === 0
}

export function unionUidSets(...sets: readonly UidSet[]): UidSet {
  const ranges = sets.flatMap((s) => s.ranges).toSorted((a, b) => a[0] - b[0])
  const out: [Uid, Uid][] = []
  for (const [first, last] of ranges) {
    const prev = out.at(-1)
    if (prev && first <= prev[1] + 1) prev[1] = Math.max(prev[1], last)
    else out.push([first, last])
  }
  return { ranges: out }
}

/** Splits a list of UIDs into pages of at most `size`: one driver commit each (08 §6.1 atomicity rule). */
export function pages<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
