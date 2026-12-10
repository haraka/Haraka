import type { RecurrenceRule } from '../jscalendar.ts'
import { GroupwareError } from '../errors.ts'
import { civil, DAY_MS, dayNumber, monthLength, weekday, weekOf, yearLength } from './calendar.ts'

export type Frequency = RecurrenceRule['frequency']

const RANK: Readonly<Record<Frequency, number>> = {
  yearly: 0,
  monthly: 1,
  weekly: 2,
  daily: 3,
  hourly: 4,
  minutely: 5,
  secondly: 6,
}

/** A BYDAY entry: weekday 0 = Monday, `nth` 0 = every such weekday of the period. */
export interface NthDay {
  readonly day: number
  readonly nth: number
}

/** An RRULE (RFC 5545 §3.3.10) on wall-clock time; Gregorian only (RFC 7529 SKIP applies to invalid days). */
export interface Rule {
  readonly frequency: Frequency
  readonly interval: number
  readonly count?: number
  /** Local ms, inclusive. */
  readonly until?: number
  /** 0 = Monday. */
  readonly wkst: number
  readonly byDay?: readonly NthDay[]
  readonly byMonth?: readonly number[]
  readonly byMonthDay?: readonly number[]
  readonly byYearDay?: readonly number[]
  readonly byWeekNo?: readonly number[]
  readonly byHour?: readonly number[]
  readonly byMinute?: readonly number[]
  readonly bySecond?: readonly number[]
  readonly bySetPos?: readonly number[]
  readonly skip: 'omit' | 'backward' | 'forward'
}

/** Work allowance of one expansion: periods visited plus candidates built. */
export interface Budget {
  spend(n: number): void
}

export function workBudget(max: number): Budget {
  let left = max
  return {
    spend(n) {
      left -= n
      if (left < 0) throw new GroupwareError('GW_LIMIT', `recurrence expansion needs more than ${max} steps`)
    },
  }
}

/** RFC 5545 §3.3.3: the year 9999 is the last one a DATE can name. */
const END_DAY = dayNumber(10000, 1, 1)

const inRange = (values: readonly number[] | undefined, max: number): number[] | undefined =>
  values && [...new Set(values.filter((v) => Number.isInteger(v) && v >= 0 && v <= max))].sort((a, b) => a - b)

/**
 * The start times (local ms, ascending, unique) of a rule anchored at `start`. `start` itself always comes first and
 * counts towards COUNT (RFC 5545 §3.8.5.3; JSCalendar §4.3.3). Times before `from` are counted but not yielded; without
 * COUNT the periods before `from` are skipped. Generation stops after `to`.
 */
export function* occurrences(
  start: number,
  rule: Rule,
  budget: Budget,
  from = start,
  to = Number.POSITIVE_INFINITY,
): Generator<number> {
  const startDay = Math.floor(start / DAY_MS)
  const startSecond = Math.floor((start - startDay * DAY_MS) / 1000)
  const first = civil(startDay)
  const rank = RANK[rule.frequency]
  const interval = Math.max(1, Math.trunc(rule.interval) || 1)
  const { count, byWeekNo, byYearDay, bySetPos, wkst } = rule
  const until = Math.min(rule.until ?? Number.POSITIVE_INFINITY, to)
  let { byMonth, byMonthDay, byDay } = rule
  if (!byWeekNo && !byYearDay && !byMonthDay && !byDay) {
    if (rank === 0) {
      byMonth ??= [first.month]
      byMonthDay = [first.day]
    } else if (rank === 1) byMonthDay = [first.day]
    else if (rank === 2) byDay = [{ day: weekday(startDay), nth: 0 }]
  }
  // BYDAY with a number counts within the month (MONTHLY, or YEARLY with BYMONTH) or the year; elsewhere it is ignored.
  const nthWithin = rank === 1 || (rank === 0 && byMonth) ? 'month' : rank === 0 ? 'year' : null
  const everyDay = new Set(byDay?.filter((d) => d.nth === 0 || nthWithin === null).map((d) => d.day))
  const nthDays = nthWithin ? (byDay ?? []).filter((d) => d.nth !== 0) : []
  const byHour = inRange(rule.byHour, 23)
  const byMinute = inRange(rule.byMinute, 59)
  const bySecond = inRange(rule.bySecond, 59)

  const nthMatches = (dayNo: number, nth: number): boolean => {
    const c = civil(dayNo)
    const [index, length] =
      nthWithin === 'month'
        ? [c.day, monthLength(c.year, c.month)]
        : [dayNo - dayNumber(c.year, 1, 1) + 1, yearLength(c.year)]
    return nth > 0 ? Math.floor((index - 1) / 7) + 1 === nth : -(Math.floor((length - index) / 7) + 1) === nth
  }
  const either = (set: readonly number[], positive: number, negative: number) =>
    set.includes(positive) || set.includes(negative)
  const dayMatches = (dayNo: number): boolean => {
    const c = civil(dayNo)
    if (byMonth && !byMonth.includes(c.month)) return false
    if (byWeekNo) {
      const w = weekOf(dayNo, wkst)
      if (!either(byWeekNo, w.no, w.no - w.weeks - 1)) return false
    }
    if (byYearDay) {
      const yd = dayNo - dayNumber(c.year, 1, 1) + 1
      if (!either(byYearDay, yd, yd - yearLength(c.year) - 1)) return false
    }
    if (byMonthDay && !either(byMonthDay, c.day, c.day - monthLength(c.year, c.month) - 1)) return false
    if (!byDay) return true
    const wd = weekday(dayNo)
    return everyDay.has(wd) || nthDays.some((d) => d.day === wd && nthMatches(dayNo, d.nth))
  }

  /** Seconds of the day for a period; a fixed `hour`/`minute`/`second` is the period's own and is only filtered. */
  const secondsOf = (hour?: number, minute?: number, second?: number): number[] => {
    const pick = (fixed: number | undefined, by: number[] | undefined, dflt: number) =>
      fixed === undefined ? (by ?? [dflt]) : by && !by.includes(fixed) ? [] : [fixed]
    const out: number[] = []
    for (const h of pick(hour, byHour, Math.floor(startSecond / 3600)))
      for (const m of pick(minute, byMinute, Math.floor(startSecond / 60) % 60))
        for (const s of pick(second, bySecond, startSecond % 60)) out.push(h * 3600 + m * 60 + s)
    return out
  }
  const dailyTimes = rank <= 3 ? secondsOf() : []

  // RFC 7529 §3.1.2: with RSCALE, SKIP moves an invalid day of the month instead of dropping it.
  const skipping = rule.skip !== 'omit' && byMonthDay !== undefined && !byDay && !byYearDay && !byWeekNo && rank <= 1
  const monthDays = (y: number, m: number): number[] => {
    const firstDay = dayNumber(y, m, 1)
    const length = monthLength(y, m)
    const out = new Set<number>()
    for (const md of byMonthDay as readonly number[]) {
      const d = md > 0 ? md : length + md + 1
      if (md !== 0 && d >= 1 && d <= length) out.add(firstDay + d - 1)
      else if (md !== 0 && rule.skip === 'forward') out.add(d > length ? firstDay + length : firstDay)
      else if (md !== 0) out.add(d > length ? firstDay + length - 1 : firstDay - 1)
    }
    return [...out].sort((a, b) => a - b)
  }
  const monthsOfYear = byMonth ? [...byMonth].sort((a, b) => a - b) : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  const daysOfMonths = (y: number, months: readonly number[]): number[] => {
    if (skipping) return months.flatMap((m) => monthDays(y, m))
    const out: number[] = []
    for (const m of months) {
      const firstDay = dayNumber(y, m, 1)
      const end = firstDay + monthLength(y, m)
      budget.spend(end - firstDay)
      for (let d = firstDay; d < end; d++) if (dayMatches(d)) out.push(d)
    }
    return out
  }

  const weekStart0 = startDay - ((weekday(startDay) - wkst + 7) % 7)
  // The period number of `start` and of `from`, in each frequency's own unit.
  const unitOf = (t: number): number => {
    const dayNo = Math.floor(t / DAY_MS)
    const c = civil(dayNo)
    return [
      c.year,
      c.year * 12 + c.month - 1,
      Math.floor((dayNo - weekStart0) / 7),
      dayNo,
      Math.floor(t / 3600_000),
      Math.floor(t / 60_000),
      Math.floor(t / 1000),
    ][rank] as number
  }
  const unit0 = unitOf(start)
  let k = count === undefined && from > start ? Math.max(0, Math.floor((unitOf(from) - unit0) / interval) - 1) : 0
  /** Moves `k` to the last period before `unit`; the loop's `k++` then lands on the first at or after it. */
  const skipTo = (unit: number) => {
    k = Math.ceil((unit - unit0) / interval) - 1
  }

  let last = start
  let n = 1
  if (start >= from) yield start
  if (count !== undefined && count <= 1) return
  for (; ; k++) {
    budget.spend(1)
    const unit = unit0 + k * interval
    let periodStart: number
    let candidates: number[]
    if (rank === 0) {
      periodStart = dayNumber(unit, 1, 1) * DAY_MS
      candidates = expand(daysOfMonths(unit, monthsOfYear), dailyTimes)
    } else if (rank === 1) {
      const y = Math.floor(unit / 12)
      const m = (unit % 12) + 1
      periodStart = dayNumber(y, m, 1) * DAY_MS
      candidates = byMonth && !byMonth.includes(m) ? [] : expand(daysOfMonths(y, [m]), dailyTimes)
    } else if (rank === 2) {
      const ws = weekStart0 + unit * 7
      periodStart = ws * DAY_MS
      const days: number[] = []
      for (let d = ws; d < ws + 7; d++) if (dayMatches(d)) days.push(d)
      candidates = expand(days, dailyTimes)
    } else if (rank === 3) {
      periodStart = unit * DAY_MS
      candidates = dayMatches(unit) ? expand([unit], dailyTimes) : []
    } else {
      const seconds = [3600, 60, 1][rank - 4] as number
      periodStart = unit * seconds * 1000
      const dayNo = Math.floor(periodStart / DAY_MS)
      const second = (periodStart - dayNo * DAY_MS) / 1000
      const hour = Math.floor(second / 3600)
      const minute = Math.floor(second / 60) % 60
      candidates = []
      if (periodStart < END_DAY * DAY_MS && periodStart <= until) {
        if (!dayMatches(dayNo)) skipTo(((dayNo + 1) * DAY_MS) / (seconds * 1000))
        else if (rank > 4 && byHour && !byHour.includes(hour)) skipTo(((dayNo * 24 + hour + 1) * 3600) / seconds)
        else if (rank > 5 && byMinute && !byMinute.includes(minute))
          skipTo((dayNo * 1440 + hour * 60 + minute + 1) * 60)
        else
          candidates = expand(
            [dayNo],
            rank === 4 ? secondsOf(hour) : rank === 5 ? secondsOf(hour, minute) : secondsOf(hour, minute, second % 60),
          )
      }
    }
    if (periodStart >= END_DAY * DAY_MS || periodStart > until) return
    budget.spend(candidates.length)
    if (bySetPos) candidates = setPositions(candidates, bySetPos)
    for (const c of candidates) {
      if (c <= last) continue
      if (c > until) return
      last = c
      n++
      if (c >= from) yield c
      if (count !== undefined && n >= count) return
    }
  }
}

const expand = (days: readonly number[], seconds: readonly number[]): number[] =>
  days.flatMap((d) => seconds.map((s) => d * DAY_MS + s * 1000))

/** BYSETPOS: 1-based positions in the period's ascending set, negative from the end. */
function setPositions(set: readonly number[], positions: readonly number[]): number[] {
  const out = new Set<number>()
  for (const p of positions) {
    const i = p > 0 ? p - 1 : set.length + p
    if (p !== 0 && i >= 0 && i < set.length) out.add(set[i] as number)
  }
  return [...out].sort((a, b) => a - b)
}
