import { endOf } from './event-form.ts'
import {
  addMonths,
  DAY_MS,
  durationMs,
  formatDuration,
  localMs,
  parseDuration,
  startOfDay,
  startOfMonth,
  startOfWeek,
  toLocal,
  utcOf,
  wallOf,
} from './time.ts'
import type { CalendarEvent } from './types.ts'

export type CalendarView = 'day' | 'week' | 'month' | 'agenda'

export const VIEWS: readonly CalendarView[] = ['day', 'week', 'month', 'agenda']
export const AGENDA_DAYS = 30

/** The days a view shows around `anchor` (local ms at midnight): `[start, end)`. */
export function viewRange(view: CalendarView, anchor: number, firstDay: number): { start: number; end: number } {
  const day = startOfDay(anchor)
  if (view === 'day') return { start: day, end: day + DAY_MS }
  if (view === 'week') {
    const start = startOfWeek(day, firstDay)
    return { start, end: start + 7 * DAY_MS }
  }
  if (view === 'agenda') return { start: day, end: day + AGENDA_DAYS * DAY_MS }
  const first = startOfMonth(day)
  const start = startOfWeek(first, firstDay)
  const weeks = Math.ceil((addMonths(first, 1) - start) / (7 * DAY_MS))
  return { start, end: start + weeks * 7 * DAY_MS }
}

/** The anchor one view-length later (`dir` 1) or earlier (-1). */
export function stepAnchor(view: CalendarView, anchor: number, dir: 1 | -1): number {
  if (view === 'month') return addMonths(startOfDay(anchor), dir)
  const days = view === 'day' ? 1 : view === 'week' ? 7 : AGENDA_DAYS
  return startOfDay(anchor) + dir * days * DAY_MS
}

/** The heading of a view, e.g. "December 2026" or "30 Nov – 6 Dec 2026". */
export function viewTitle(view: CalendarView, anchor: number, firstDay: number, locale?: string): string {
  const fmt = (ms: number, o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...o }).format(ms)
  const day = startOfDay(anchor)
  if (view === 'day') return fmt(day, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  if (view === 'month') return fmt(day, { month: 'long', year: 'numeric' })
  const { start, end } = viewRange(view, day, firstDay)
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).formatRange(start, end - DAY_MS)
}

/** One occurrence placed in the display zone's wall-clock time. */
export interface Occurrence {
  readonly id: string
  /** The stored event: the occurrence's base event, or the event itself. */
  readonly baseId: string
  readonly event: CalendarEvent
  readonly calendarId: string
  /** Local ms in the display zone. */
  readonly start: number
  readonly end: number
  readonly allDay: boolean
  readonly recurring: boolean
}

/**
 * Places an event the server expanded: timed events by their `utcStart`/`utcEnd` (the server applied the event's
 * zone, or the query's for floating time), all-day events by their dates.
 */
export function occurrenceOf(e: CalendarEvent, zone: string): Occurrence {
  const allDay = e.showWithoutTime === true
  let start: number
  let end: number
  if (allDay) {
    start = startOfDay(localMs(e.start))
    end = Math.max(start + DAY_MS, startOfDay(endOf(e) + DAY_MS - 1))
  } else if (e.utcStart !== undefined && e.utcEnd !== undefined) {
    start = wallOf(Date.parse(e.utcStart), zone)
    end = wallOf(Date.parse(e.utcEnd), zone)
  } else {
    start = localMs(e.start)
    end = endOf(e)
  }
  return {
    id: e.id,
    baseId: e.baseEventId ?? e.id,
    event: e,
    calendarId: Object.keys(e.calendarIds)[0] ?? '',
    start,
    end,
    allDay,
    recurring: Boolean(e.baseEventId) || Boolean(e.recurrenceRule),
  }
}

/** Shown in the all-day row: all-day events, and timed ones a day long or longer. */
export const inAllDayRow = (o: Occurrence): boolean => o.allDay || o.end - o.start >= DAY_MS

/** An invitee's copy of an event its organiser cancelled (RFC 5546 CANCEL) keeps its place with this status. */
export const isCancelled = (o: Occurrence): boolean => o.event.status === 'cancelled'

export const overlaps = (o: Occurrence, start: number, end: number): boolean =>
  o.start < end && (o.end > start || (o.end === o.start && o.start >= start))

export const byStart = (a: Occurrence, b: Occurrence): number =>
  a.start - b.start || b.end - b.start - (a.end - a.start) || a.id.localeCompare(b.id)

export interface TimedBox {
  readonly occ: Occurrence
  /** Minutes from the day's midnight, clipped to the day. */
  readonly top: number
  readonly height: number
  readonly column: number
  readonly columns: number
}

const MIN_HEIGHT = 20

/** Timed occurrences of one day, side by side where they overlap. */
export function layoutDay(occs: readonly Occurrence[], day: number): TimedBox[] {
  const end = day + DAY_MS
  const items = occs.filter((o) => !inAllDayRow(o) && overlaps(o, day, end)).toSorted(byStart)
  const boxes: TimedBox[] = []
  let cluster: { occ: Occurrence; column: number; top: number; height: number }[] = []
  let clusterEnd = Number.NEGATIVE_INFINITY
  const flush = (): void => {
    const columns = Math.max(0, ...cluster.map((c) => c.column)) + 1
    for (const c of cluster) boxes.push({ ...c, columns })
    cluster = []
  }
  for (const occ of items) {
    const top = Math.max(0, (occ.start - day) / 60_000)
    const bottom = Math.min(1440, (occ.end - day) / 60_000)
    const height = Math.max(MIN_HEIGHT, bottom - top)
    if (top >= clusterEnd) flush()
    const busy = new Set(cluster.filter((c) => c.top + c.height > top).map((c) => c.column))
    let column = 0
    while (busy.has(column)) column++
    cluster.push({ occ, column, top, height })
    clusterEnd = Math.max(clusterEnd, top + height)
  }
  flush()
  return boxes
}

export interface SpanBox {
  readonly occ: Occurrence
  /** Index of the first day shown, within the row's days. */
  readonly first: number
  readonly span: number
  readonly lane: number
}

/**
 * Bars for a row of consecutive days (`days` local ms midnights): all-day row occurrences in a week view, every
 * occurrence in a month row. Each bar takes the lowest free lane.
 */
export function layoutRow(occs: readonly Occurrence[], days: readonly number[], all = false): SpanBox[] {
  if (days.length === 0) return []
  const start = days[0] as number
  const end = (days.at(-1) as number) + DAY_MS
  const lanes: number[][] = []
  const out: SpanBox[] = []
  for (const occ of occs.filter((o) => (all || inAllDayRow(o)) && overlaps(o, start, end)).toSorted(byStart)) {
    const first = Math.max(0, Math.floor((occ.start - start) / DAY_MS))
    const last = Math.min(days.length - 1, Math.max(first, Math.ceil((occ.end - start) / DAY_MS) - 1))
    let lane = 0
    while (lanes[lane]?.some((d) => d >= first && d <= last)) lane++
    lanes[lane] = [...(lanes[lane] ?? []), ...Array.from({ length: last - first + 1 }, (_, i) => first + i)]
    out.push({ occ, first, span: last - first + 1, lane })
  }
  return out
}

/** The agenda: each day of `[start, end)` that has occurrences, all-day ones first. */
export function agendaDays(
  occs: readonly Occurrence[],
  start: number,
  end: number,
): { readonly day: number; readonly items: Occurrence[] }[] {
  const out: { day: number; items: Occurrence[] }[] = []
  for (let day = start; day < end; day += DAY_MS) {
    const items = occs
      .filter((o) => overlaps(o, day, day + DAY_MS))
      .toSorted((a, b) => Number(inAllDayRow(b)) - Number(inAllDayRow(a)) || byStart(a, b))
    if (items.length) out.push({ day, items })
  }
  return out
}

export const SNAP_MINUTES = 15

export const snap = (minutes: number, step = SNAP_MINUTES): number => Math.round(minutes / step) * step

/**
 * The new `start` (and zone-preserving form) of an event moved so that its occurrence starts at `displayStart` (local
 * ms in `displayZone`): the same instant read in the event's own zone; floating and all-day times stay wall-clock.
 */
export function movedStart(e: CalendarEvent, displayStart: number, displayZone: string): string {
  if (e.showWithoutTime === true) return toLocal(startOfDay(displayStart))
  if (!e.timeZone) return toLocal(displayStart)
  return toLocal(wallOf(utcOf(displayStart, displayZone), e.timeZone))
}

/** The exact duration of an occurrence resized to end at `displayEnd` (local ms in `displayZone`). */
export function resizedDuration(occ: Occurrence, displayEnd: number, displayZone: string): string {
  if (occ.allDay) return formatDuration(Math.max(DAY_MS, startOfDay(displayEnd - 1) + DAY_MS - occ.start))
  const ms = utcOf(displayEnd, displayZone) - utcOf(occ.start, displayZone)
  return formatDuration(Math.max(SNAP_MINUTES * 60_000, ms), false)
}

/** How far (wall-clock ms) a new `start` is from the old one; used to move a whole series with one occurrence. */
export const startShift = (from: string, to: string): number => localMs(to) - localMs(from)

/** The event's length in wall-clock ms. */
export const lengthOf = (e: Pick<CalendarEvent, 'duration'>): number => durationMs(parseDuration(e.duration))
