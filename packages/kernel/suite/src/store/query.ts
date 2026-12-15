import type { Uid } from 'haraka/core'
import { dateZone, type Envelope, type IndexedText, type SortKeys } from '@haraka/message-index'
import type { MessageRow } from './core/tables.ts'
import { StoreError } from './errors.ts'
import { hasFlag } from './flags.ts'
import type { SearchKeyName } from './driver.ts'
import type { MessageMeta, MetaField, SearchQuery, SortKey } from './model.ts'
import { hasUid } from './uidset.ts'

const DAY_MS = 86_400_000

/** Every leaf key a query uses, so the planner can tell whether the driver evaluates all of them. */
export function queryKeys(q: SearchQuery, into = new Set<SearchKeyName>()): Set<SearchKeyName> {
  if ('op' in q) {
    for (const sub of q.op === 'not' ? [q.of] : q.of) queryKeys(sub, into)
  } else into.add(q.key)
  return into
}

/** The parts of a message index `matchesQuery` reads. */
export interface QueryIndex {
  readonly text: Pick<IndexedText, 'subject' | 'from' | 'to' | 'cc' | 'bcc' | 'headers' | 'body'>
  readonly sort: Pick<SortKeys, 'date'>
  readonly envelope: Pick<Envelope, 'date'>
}

/** A row as `matchesQuery` sees it: a full `MessageRow` qualifies. */
export type QueryRow = Omit<MessageRow, 'index'> & { readonly index?: QueryIndex }

const someLeaf = (q: SearchQuery, test: (leaf: Exclude<SearchQuery, { op: unknown }>) => boolean): boolean =>
  'op' in q ? (q.op === 'not' ? [q.of] : q.of).some((s) => someLeaf(s, test)) : test(q)

/** Keys that read the message index (text, sent date); the rest read only row columns. */
export function needsIndex(q: SearchQuery): boolean {
  return someLeaf(q, (l) => l.key === 'text' || l.key === 'header' || (l.key === 'date' && l.field === 'sentDate'))
}

const ROW_FIELDS = ['flags', 'modseq', 'internalDate', 'saveDate', 'size', 'blob', 'ids'] as const satisfies MetaField[]
const ROW_FIELDS_INDEX = [...ROW_FIELDS, 'index'] as const satisfies MetaField[]

/** The fields `matchesQuery` reads for `q`: the message index only when one of its keys does. */
export const rowFields = (q: SearchQuery): readonly MetaField[] => (needsIndex(q) ? ROW_FIELDS_INDEX : ROW_FIELDS)

/** Meta read with `rowFields` is a row for the query evaluator. */
export const toRow = (m: MessageMeta): MessageRow => m as unknown as MessageRow

/** Keys that read the body text, the largest part of the index. */
export function needsBody(q: SearchQuery): boolean {
  return someLeaf(q, (l) => l.key === 'text' && (l.field === 'body' || l.field === 'text'))
}

const contains = (haystack: string, needle: string) => haystack.toLowerCase().includes(needle.toLowerCase())

function day(ms: number, tzOffsetMinutes: number): string {
  return new Date(Math.floor((ms + tzOffsetMinutes * 60_000) / DAY_MS) * DAY_MS).toISOString().slice(0, 10)
}

function indexOf<I>(row: { readonly index?: I }): I {
  if (!row.index) throw new StoreError('STORE_INVARIANT', 'query needs the message index')
  return row.index
}

/**
 * Evaluates the store-level query on one message (RFC 9051 §6.4.4 semantics: substring text matching, case-
 * insensitive; dates at day granularity). `now` is for WITHIN (RFC 5032).
 */
export function matchesQuery(q: SearchQuery, row: QueryRow, now: number): boolean {
  if ('op' in q) {
    if (q.op === 'not') return !matchesQuery(q.of, row, now)
    return q.op === 'and' ? q.of.every((s) => matchesQuery(s, row, now)) : q.of.some((s) => matchesQuery(s, row, now))
  }
  switch (q.key) {
    case 'all':
      return true
    case 'uid':
      return hasUid(q.set, row.uid)
    case 'flag':
      return hasFlag(row.flags, q.flag) === q.present
    case 'size':
      return (q.larger === undefined || row.size > q.larger) && (q.smaller === undefined || row.size < q.smaller)
    case 'date': {
      const ms =
        q.field === 'internalDate' ? row.internalDate : q.field === 'saveDate' ? row.saveDate : indexOf(row).sort.date
      if (ms === null) return false
      // RFC 9051 §6.4.4 SENT*: the Date header's own day, "disregarding time and timezone"
      const tz =
        q.field === 'sentDate' ? (dateZone(indexOf(row).envelope.date ?? '') ?? q.tzOffsetMinutes) : q.tzOffsetMinutes
      const d = day(ms, tz)
      return q.cmp === 'before' ? d < q.day : q.cmp === 'on' ? d === q.day : d >= q.day
    }
    case 'age': {
      const age = now - row.internalDate
      return q.cmp === 'older' ? age > q.seconds * 1000 : age < q.seconds * 1000
    }
    case 'text': {
      const t = indexOf(row).text
      if (q.field === 'body') return contains(t.body, q.value)
      if (q.field === 'text') return contains(t.body, q.value) || t.headers.some((h) => contains(h.value, q.value))
      return contains(t[q.field], q.value)
    }
    case 'header': {
      const name = q.name.toLowerCase()
      return indexOf(row).text.headers.some((h) => h.name.toLowerCase() === name && contains(h.value, q.value))
    }
    case 'modseq':
      return row.modseq >= q.min
    case 'emailId':
      return row.emailId === q.id
    case 'threadId':
      return row.threadId === q.id
    case 'semantic':
      throw new StoreError('SEARCH_UNAVAILABLE', 'semantic search needs a SearchIndex with semantic capability')
  }
}

/** RFC 5256 SORT over the precomputed keys; ties fall back to UID order (the sequence order). */
export function sortRows(rows: readonly MessageRow[], keys: readonly SortKey[]): Uid[] {
  const sorted = rows.toSorted((a, b) => {
    for (const { key, reverse } of keys) {
      const x = indexOf(a).sort[key]
      const y = indexOf(b).sort[key]
      const c = x < y ? -1 : x > y ? 1 : 0
      if (c) return reverse ? -c : c
    }
    return a.uid - b.uid
  })
  return sorted.map((r) => r.uid)
}
