import { toJSCalendar } from '../codec/jscal-in.ts'
import type { TimeZoneSource } from '../codec.ts'
import type { JCal, JCalComponent } from '../content-line.ts'
import type { JSCalendarEvent } from '../jscalendar.ts'

const has = (c: JCalComponent, name: string) => c[1].some((p) => p[0] === name)

/**
 * The series of a recurring VTODO as a JSCalendar Event, for expansion only (JSCalendar 2.0 has no Task): DUE is the
 * end after DTSTART, or the anchor without one; a VTODO with no length spans no time (RFC 4791 §9.9). Undefined when
 * the object has no main VTODO.
 */
export function todoSeries(ical: JCal, zones: TimeZoneSource): JSCalendarEvent | undefined {
  const asEvent = (c: JCalComponent): JCalComponent => {
    const props = c[1].map((p) => (p[0] === 'due' ? [has(c, 'dtstart') ? 'dtend' : 'dtstart', ...p.slice(1)] : p))
    if (!props.some((p) => p[0] === 'dtend' || p[0] === 'duration')) props.push(['duration', {}, 'duration', 'PT0S'])
    return ['vevent', props as JCalComponent[1], c[2]]
  }
  const comps = ical[2].map((c) => (c[0] === 'vtodo' ? asEvent(c) : c))
  return toJSCalendar([ical[0], ical[1], comps], zones).events.find((e) => e.recurrenceId === undefined)
}
