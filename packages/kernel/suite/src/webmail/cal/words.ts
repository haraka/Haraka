import { calendarText as cal } from './calendar.i18n.ts'
import { dayFull, timeText } from './dates.ts'
import { inAllDayRow, isCancelled, type Occurrence } from './layout.ts'
import { DAY_MS } from './time.ts'

/** An event's title, or the stand-in for an event without one. */
export const titled = (title: string | null | undefined): string => title || cal.t('event.untitled')

/** "1 hour 30 minutes", "2 days": an event's length in words. */
export function lengthWords(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  return [
    ...(days ? [cal.t('length.days', { count: days })] : []),
    ...(hours ? [cal.t('length.hours', { count: hours })] : []),
    ...(mins ? [cal.t('length.minutes', { count: mins })] : []),
  ].join(' ')
}

/** The popover's line of when an occurrence is. */
export function whenWords(o: Occurrence): string {
  if (inAllDayRow(o) && o.allDay) {
    const last = o.end - DAY_MS
    return last > o.start
      ? cal.t('when.allDayRange', { start: dayFull(o.start), end: dayFull(last) })
      : cal.t('when.allDay', { day: dayFull(o.start) })
  }
  const length = lengthWords(o.end - o.start)
  const day = dayFull(o.start)
  const start = timeText(o.start)
  if (Math.floor(o.start / DAY_MS) === Math.floor((o.end - 1) / DAY_MS))
    return cal.t('when.sameDay', { day, start, end: timeText(o.end), length })
  return cal.t('when.otherDay', { day, start, endDay: dayFull(o.end), end: timeText(o.end), length })
}

/** What a screen reader says of an occurrence's button. */
export function occurrenceLabel(o: Occurrence): string {
  const title = titled(o.event.title)
  const label = o.allDay
    ? cal.t('occurrence.allDay', { title })
    : cal.t('occurrence.timed', { title, day: dayFull(o.start), start: timeText(o.start), end: timeText(o.end) })
  return isCancelled(o) ? cal.t('occurrence.cancelled', { event: label }) : label
}

/** The search results' heading; `count` is null while the search runs. */
export function searchHeading(q: string, count: number | null): string {
  if (count === null) return cal.t('search.searching')
  return count === 0 ? cal.t('search.none', { q }) : cal.t('search.count', { count, q })
}
