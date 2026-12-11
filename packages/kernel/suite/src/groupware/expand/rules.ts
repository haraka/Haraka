import type { JCalValue } from '../content-line.ts'
import type { RecurrenceRule, Weekday } from '../jscalendar.ts'
import type { NthDay, Rule } from './rrule.ts'

const WEEKDAYS: readonly Weekday[] = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su']
const FREQUENCIES = new Set(['yearly', 'monthly', 'weekly', 'daily', 'hourly', 'minutely', 'secondly'])

/**
 * The engine form of a JSCalendar rule; `until` is already local ms. Null for a rule the engine cannot expand: an
 * unknown frequency or a non-Gregorian RSCALE (RFC 7529).
 */
export function engineRule(r: RecurrenceRule, until: number | undefined): Rule | null {
  const frequency = String(r.frequency).toLowerCase()
  const rscale = r.rscale?.toLowerCase()
  if (!FREQUENCIES.has(frequency) || (rscale !== undefined && rscale !== 'gregorian')) return null
  const byDay = r.byDay
    ?.map((d): NthDay => ({ day: WEEKDAYS.indexOf(String(d.day).toLowerCase() as Weekday), nth: d.nthOfPeriod ?? 0 }))
    .filter((d) => d.day >= 0)
  const wkst = WEEKDAYS.indexOf((r.firstDayOfWeek ?? 'mo').toLowerCase() as Weekday)
  return {
    frequency: frequency as Rule['frequency'],
    interval: r.interval ?? 1,
    ...(r.count !== undefined ? { count: r.count } : {}),
    ...(until !== undefined ? { until } : {}),
    wkst: Math.max(0, wkst),
    ...(byDay ? { byDay } : {}),
    // Gregorian years have no leap months: an `L` month never matches.
    ...(r.byMonth ? { byMonth: r.byMonth.filter((m) => /^\d+$/.test(m)).map(Number) } : {}),
    ...(r.byMonthDay ? { byMonthDay: r.byMonthDay } : {}),
    ...(r.byYearDay ? { byYearDay: r.byYearDay } : {}),
    ...(r.byWeekNo ? { byWeekNo: r.byWeekNo } : {}),
    ...(r.byHour ? { byHour: r.byHour } : {}),
    ...(r.byMinute ? { byMinute: r.byMinute } : {}),
    ...(r.bySecond ? { bySecond: r.bySecond } : {}),
    ...(r.bySetPosition ? { bySetPos: r.bySetPosition } : {}),
    skip: rscale === undefined ? 'omit' : (r.skip ?? 'omit'),
  }
}

const list = (v: JCalValue): JCalValue[] => (Array.isArray(v) ? v : [v])

/** A jCal RECUR value (RFC 7265 §3.6.10) as a JSCalendar rule; `until` stays as written, for the caller's zone. */
export function recurRule(v: { readonly [part: string]: JCalValue }): { rule: RecurrenceRule; until?: string } {
  const rule: Record<string, unknown> = { frequency: String(v.freq).toLowerCase() }
  const numbers: Record<string, string> = {
    interval: 'interval',
    count: 'count',
    bymonthday: 'byMonthDay',
    byyearday: 'byYearDay',
    byweekno: 'byWeekNo',
    byhour: 'byHour',
    byminute: 'byMinute',
    bysecond: 'bySecond',
    bysetpos: 'bySetPosition',
  }
  for (const [part, raw] of Object.entries(v)) {
    const key = numbers[part]
    if (key) rule[key] = key === 'interval' || key === 'count' ? Number(raw) : list(raw).map(Number)
    else if (part === 'bymonth') rule.byMonth = list(raw).map(String)
    else if (part === 'byday')
      rule.byDay = list(raw).map((d) => {
        const s = String(d)
        const nth = s.slice(0, -2)
        return { day: s.slice(-2).toLowerCase(), ...(nth ? { nthOfPeriod: Number(nth) } : {}) }
      })
    else if (part === 'wkst') rule.firstDayOfWeek = String(raw).toLowerCase()
    else if (part === 'rscale' || part === 'skip') rule[part] = String(raw).toLowerCase()
  }
  return { rule: rule as unknown as RecurrenceRule, ...(v.until !== undefined ? { until: String(v.until) } : {}) }
}
