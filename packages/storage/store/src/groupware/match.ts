import type { CalendarIndex, CollectionId, GroupwareQuery, Span } from '@haraka/groupware'
import type { ObjectRow } from '../core/groupware-tables.ts'

/** Floating and all-day times are indexed as UTC; the true instant is within the widest zone offsets. */
export const FLOATING_PAD_MS = 14 * 3_600_000

/** RFC 4791 §9.9: a zero-length span matches when it starts inside the range, else the two must overlap. */
export function overlaps(span: Span, start: number, end: number): boolean {
  return span.end > span.start ? start < span.end && end > span.start : start <= span.start && end > span.start
}

const covers = (window: Span, start: number, end: number) => start >= window.start && end <= window.end

/**
 * `true`: the object matches. `false`: it may match, and the caller re-checks it with the expander (outside the index
 * window, floating times, no time at all). `null`: it does not match.
 */
export function timeRangeMatch(index: CalendarIndex, range: NonNullable<GroupwareQuery['timeRange']>): boolean | null {
  if (index.start === null) return false
  const start = range.start ?? Number.NEGATIVE_INFINITY
  const end = range.end ?? Number.POSITIVE_INFINITY
  const pad = index.floating ? FLOATING_PAD_MS : 0
  if (index.instances.some((i) => overlaps(i, start - pad, end + pad))) return !index.floating
  if (covers(index.window, start, end)) return null
  const span = { start: index.start, end: index.end ?? Number.POSITIVE_INFINITY }
  return overlaps(span, start - pad, end + pad) ? false : null
}

/** As `timeRangeMatch`, for alarm triggers: only the window's triggers are indexed. */
export function alarmMatch(index: CalendarIndex, range: NonNullable<GroupwareQuery['alarms']>): boolean | null {
  if (index.alarms.some((a) => a.at >= range.start && a.at < range.end)) return !index.floating
  return covers(index.window, range.start, range.end) ? null : false
}

const addressed = (index: CalendarIndex, email: string) =>
  [index.organizer, ...index.attendees].some((a) => a === email || a === `mailto:${email}`)

/** Whether `row` answers `q` from its index alone; `collections` is the query's resolved scope. */
export function matchObject(
  q: GroupwareQuery,
  row: ObjectRow,
  collections: ReadonlySet<CollectionId>,
): { readonly exact: boolean } | null {
  const index = row.parsed.index
  if (!collections.has(row.collection)) return null
  if (q.uid !== undefined && row.uid !== q.uid) return null
  if (q.text && !q.text.every((term) => index.text.includes(term))) return null
  if (index.kind === 'addressbook') {
    if (q.component || q.timeRange || q.alarms) return null
    return q.email === undefined || index.emails.includes(q.email) ? { exact: true } : null
  }
  if (q.email !== undefined && !addressed(index, q.email)) return null
  if (q.component && index.component !== q.component) return null
  const time = q.timeRange ? timeRangeMatch(index, q.timeRange) : true
  const alarm = q.alarms ? alarmMatch(index, q.alarms) : true
  if (time === null || alarm === null) return null
  return { exact: time && alarm }
}
