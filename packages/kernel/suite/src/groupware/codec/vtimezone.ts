import type { JCalComponent, JCalProperty } from '../content-line.ts'
import { intlTimeZones, toLocal } from './timezones.ts'

const DAY = 86400_000
const WEEK = 7 * DAY
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

const offsetAt = (zone: string, t: number): number => intlTimeZones.offset(zone, t) as number

interface Transition {
  /** UTC ms of the first instant with the new offset. */
  readonly at: number
  readonly from: number
  readonly to: number
}

function transitions(zone: string, start: number, end: number): Transition[] {
  const out: Transition[] = []
  let t = start
  let o = offsetAt(zone, t)
  while (t < end) {
    const next = Math.min(t + WEEK, end)
    const on = offsetAt(zone, next)
    if (on !== o) {
      let lo = t
      let hi = next
      while (hi - lo > 60_000) {
        const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000
        if (offsetAt(zone, mid) === o) lo = mid
        else hi = mid
      }
      out.push({ at: hi, from: o, to: offsetAt(zone, hi) })
      o = offsetAt(zone, hi)
      t = hi
      continue
    }
    t = next
  }
  return out
}

const fmtOffset = (ms: number): string => {
  const m = Math.round(Math.abs(ms) / 60_000)
  return `${ms < 0 ? '-' : '+'}${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

function shortName(zone: string, t: number): string | null {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' })
    .formatToParts(t)
    .find((p) => p.type === 'timeZoneName')
  return part && !part.value.startsWith('GMT') ? part.value : null
}

interface YearlyRule {
  readonly month: number
  readonly byday: string
  readonly time: string
}

/** The RRULE shape of a transition: month, weekday ordinal (last week as -1), local time before it. */
function ruleOf(tr: Transition): YearlyRule {
  const local = new Date(tr.at + tr.from)
  const day = local.getUTCDate()
  const daysInMonth = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0)).getUTCDate()
  const nth = day + 7 > daysInMonth ? -1 : Math.ceil(day / 7)
  return {
    month: local.getUTCMonth() + 1,
    byday: `${nth}${DAYS[local.getUTCDay()]}`,
    time: toLocal(tr.at + tr.from).slice(11),
  }
}

const sameRule = (a: YearlyRule, b: YearlyRule) => a.month === b.month && a.byday === b.byday && a.time === b.time

function observance(zone: string, tr: Transition, other: number, rule: YearlyRule | null): JCalComponent {
  const props: JCalProperty[] = [
    ['dtstart', {}, 'date-time', toLocal(tr.at + tr.from)],
    ['tzoffsetfrom', {}, 'utc-offset', fmtOffset(tr.from)],
    ['tzoffsetto', {}, 'utc-offset', fmtOffset(tr.to)],
  ]
  const name = shortName(zone, tr.at)
  if (name) props.push(['tzname', {}, 'text', name])
  if (rule) props.push(['rrule', {}, 'recur', { freq: 'YEARLY', bymonth: rule.month, byday: rule.byday }])
  return [tr.to > other ? 'daylight' : 'standard', props, []]
}

/**
 * The IANA data has no transition before 1844, and its last irregular one (Africa/Casablanca) is in 2087: past these
 * years a zone keeps its first offset or its yearly rule, so the client's range only adds weeks to walk.
 */
const FIRST_YEAR = 1800
const LAST_YEAR = 2100

const clampedYear = (t: number): number => Math.min(Math.max(new Date(t).getUTCFullYear(), FIRST_YEAR), LAST_YEAR)

/**
 * A VTIMEZONE (RFC 5545 §3.6.5) for an IANA zone from Node's ICU data, covering `[from, to]` (UTC ms): observances
 * for irregular transitions, then a yearly RRULE pair once the rule repeats to the end of the range.
 */
export function vtimezone(zone: string, from: number, to: number): JCalComponent {
  const start = Date.UTC(clampedYear(from), 0, 1)
  const end = Date.UTC(clampedYear(to) + 2, 0, 1)
  const trs = transitions(zone, start, end)
  const observances: JCalComponent[] = []
  if (trs.length === 0) {
    const o = offsetAt(zone, start)
    observances.push(observance(zone, { at: start - DAY - o, from: o, to: o }, o, null))
  } else {
    const first = trs[0] as Transition
    // The observance in force at the start of the range begins the local day before it.
    observances.push(
      observance(zone, { at: start - DAY - first.from, from: first.from, to: first.from }, first.to, null),
    )
    // The yearly tail: from index `s` on, each transition repeats the one two before it. Two full cycles and a
    // transition in the last year of the range make it a rule that goes on.
    const same = (a: Transition, b: Transition) => a.from === b.from && a.to === b.to && sameRule(ruleOf(a), ruleOf(b))
    let s = trs.length - 2
    while (s >= 1 && same(trs[s - 1] as Transition, trs[s + 1] as Transition)) s--
    const yearly = trs.length - s >= 4 && end - (trs.at(-1) as Transition).at < 400 * DAY
    trs.forEach((tr, i) => {
      if (!yearly || i < s) observances.push(observance(zone, tr, tr.from, null))
      else if (i < s + 2) observances.push(observance(zone, tr, tr.from, ruleOf(tr)))
    })
  }
  return ['vtimezone', [['tzid', {}, 'text', zone]], observances]
}
