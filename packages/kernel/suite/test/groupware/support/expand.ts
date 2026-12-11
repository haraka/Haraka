import { recurrenceExpander } from '../../../src/groupware/expand/index.ts'
import type { ExpandedInstance, JSCalendarEvent, Span } from '../../../src/groupware/index.ts'
import { icalendarCodec } from '../../../src/groupware/index.ts'
import { vevent } from './codec.ts'

export const WIDE: Span = { start: Date.UTC(1900, 0, 1), end: Date.UTC(2100, 0, 1) }

/** The main JSCalendar event of a VEVENT (plus overrides) the codec parsed. */
export function eventOf(...lines: string[]): JSCalendarEvent {
  return icalendarCodec.toJSCalendar(icalendarCodec.parse(vevent(...lines))).events[0] as JSCalendarEvent
}

/** The first `max` instances (lazily) of `event` in `range`. */
export function take(
  event: JSCalendarEvent,
  max = Number.POSITIVE_INFINITY,
  range: Span = WIDE,
  floatingTimeZone = 'Etc/UTC',
): ExpandedInstance[] {
  const out: ExpandedInstance[] = []
  if (max <= 0) return out
  for (const i of recurrenceExpander.expand(event, range, { floatingTimeZone, limit: 100_000 })) {
    out.push(i)
    if (out.length >= max) break
  }
  return out
}

export const ids = (instances: readonly ExpandedInstance[]): (string | null)[] => instances.map((i) => i.recurrenceId)

export const iso = (t: number): string => new Date(t).toISOString().replace('.000Z', 'Z')

/** `instances` as `recurrenceId utcStart/utcEnd` lines. */
export const spans = (instances: readonly ExpandedInstance[]): string[] =>
  instances.map((i) => `${i.recurrenceId} ${iso(i.utcStart)}/${iso(i.utcEnd)}`)

/**
 * Local date-times from a compact list: `1997-09:2-30/2,31;1997-10:1` is September 2, 4, … 30 and 31, then October 1;
 * each at `time`.
 */
export function dates(spec: string, time = '09:00:00'): string[] {
  const out: string[] = []
  for (const part of spec.split(';')) {
    const [month, days] = part.trim().split(':') as [string, string]
    for (const item of days.split(',')) {
      const m = /^(\d+)(?:-(\d+)(?:\/(\d+))?)?$/.exec(item.trim())
      if (!m) throw new Error(`bad day list ${item}`)
      const step = Number(m[3] ?? 1)
      for (let d = Number(m[1]); d <= Number(m[2] ?? m[1]); d += step)
        out.push(`${month}-${String(d).padStart(2, '0')}T${time}`)
    }
  }
  return out
}
