import { currentLocale, formatList } from 'haraka/i18n'
import { calendarText as cal } from './calendar.i18n.ts'
import { monthName, weekdayName } from './dates.ts'
import { DAY_MS, localMs, toLocal, weekday } from './time.ts'
import type { NDay, RecurrenceRule, Weekday } from './types.ts'

/** RFC 8984 weekday codes by `Date#getUTCDay()`. */
export const WEEKDAYS: readonly Weekday[] = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa']
const ORDINAL_KEYS = ['ordinal.first', 'ordinal.second', 'ordinal.third', 'ordinal.fourth', 'ordinal.fifth'] as const

const ordinal = (n: number): string => {
  const key = ORDINAL_KEYS[n - 1]
  return key === undefined ? cal.t('ordinal.other', { n }) : cal.t(key)
}

export type RepeatPreset =
  | 'none'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'monthlyNth'
  | 'monthlyLast'
  | 'yearly'
  | 'custom'

export type Frequency = 'daily' | 'weekly' | 'monthly' | 'yearly'

/** The editable shape of a rule: a preset or a custom frequency, plus how it ends. */
export interface Repeat {
  readonly preset: RepeatPreset
  readonly frequency: Frequency
  readonly interval: number
  /** Weekly custom rules: the days. */
  readonly byDay: readonly Weekday[]
  readonly ends: 'never' | 'until' | 'count'
  /** `YYYY-MM-DD`, the last day an occurrence may start. */
  readonly until: string
  readonly count: number
}

const daysInMonth = (day: number): number => {
  const d = new Date(day)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
}

/** Which week of its month a day is in (1-5), and whether it is that weekday's last in the month. */
export function nthOfMonth(day: number): { readonly nth: number; readonly last: boolean } {
  const date = new Date(day).getUTCDate()
  return { nth: Math.ceil(date / 7), last: date + 7 > daysInMonth(day) }
}

/** The presets on offer for an event starting at `start` (local ms), with their labels. */
export function presets(start: number): readonly (readonly [RepeatPreset, string])[] {
  const wd = weekdayName(weekday(start))
  const { nth, last } = nthOfMonth(start)
  const d = new Date(start)
  const day = d.getUTCDate()
  return [
    ['none', cal.t('preset.none')],
    ['daily', cal.t('rule.daily', { count: 1 })],
    ['weekdays', cal.t('preset.weekdays')],
    ['weekly', cal.t('preset.weekly', { weekday: wd })],
    ['monthly', cal.t('preset.monthlyDay', { count: day })],
    ...(nth <= 4 ? [['monthlyNth', cal.t('preset.monthlyNth', { ordinal: ordinal(nth), weekday: wd })] as const] : []),
    ...(last ? [['monthlyLast', cal.t('preset.monthlyLast', { weekday: wd })] as const] : []),
    ['yearly', cal.t('preset.yearly', { count: day, month: monthName(d.getUTCMonth()) })],
    ['custom', cal.t('preset.custom')],
  ]
}

const WORK_WEEK: readonly Weekday[] = ['mo', 'tu', 'we', 'th', 'fr']

function presetRule(preset: RepeatPreset, start: number): RecurrenceRule | null {
  const day = WEEKDAYS[weekday(start)] as Weekday
  switch (preset) {
    case 'daily':
      return { '@type': 'RecurrenceRule', frequency: 'daily' }
    case 'weekdays':
      return {
        '@type': 'RecurrenceRule',
        frequency: 'weekly',
        byDay: WORK_WEEK.map((d) => ({ '@type': 'NDay', day: d })),
      }
    case 'weekly':
      return { '@type': 'RecurrenceRule', frequency: 'weekly' }
    case 'monthly':
      return { '@type': 'RecurrenceRule', frequency: 'monthly' }
    case 'monthlyNth':
      return {
        '@type': 'RecurrenceRule',
        frequency: 'monthly',
        byDay: [{ '@type': 'NDay', day, nthOfPeriod: nthOfMonth(start).nth }],
      }
    case 'monthlyLast':
      return { '@type': 'RecurrenceRule', frequency: 'monthly', byDay: [{ '@type': 'NDay', day, nthOfPeriod: -1 }] }
    case 'yearly':
      return { '@type': 'RecurrenceRule', frequency: 'yearly' }
    default:
      return null
  }
}

const sameDays = (a: readonly NDay[] | undefined, b: readonly NDay[] | undefined): boolean =>
  JSON.stringify((a ?? []).map((d) => [d.day, d.nthOfPeriod ?? 0])) ===
  JSON.stringify((b ?? []).map((d) => [d.day, d.nthOfPeriod ?? 0]))

/** The last day a new rule offers: 30 days after the event starts (`start` local ms). */
export const defaultUntil = (start: number): string => toLocal(start + 30 * DAY_MS).slice(0, 10)

/** The editable form of a rule (`null`: does not repeat). Rules the presets cannot say are `custom`. */
export function repeatOf(rule: RecurrenceRule | null | undefined, start: number): Repeat {
  const day = WEEKDAYS[weekday(start)] as Weekday
  const base: Repeat = {
    preset: 'none',
    frequency: 'weekly',
    interval: 1,
    byDay: [day],
    ends: 'never',
    until: defaultUntil(start),
    count: 10,
  }
  if (rule === null || rule === undefined) return base
  const ends =
    rule.until !== undefined
      ? { ends: 'until' as const, until: rule.until.slice(0, 10) }
      : rule.count !== undefined
        ? { ends: 'count' as const, count: rule.count }
        : {}
  const simple = (rule.interval ?? 1) === 1 && Object.keys(rule).every((k) => SIMPLE_KEYS.includes(k))
  const preset = simple
    ? (presets(start)
        .map(([p]) => p)
        .find((p) => {
          const r = presetRule(p, start)
          return r !== null && r.frequency === rule.frequency && sameDays(r.byDay, rule.byDay)
        }) ?? 'custom')
    : 'custom'
  const freq = ['daily', 'weekly', 'monthly', 'yearly'].includes(rule.frequency)
    ? (rule.frequency as Frequency)
    : 'daily'
  return {
    ...base,
    ...ends,
    preset,
    frequency: freq,
    interval: rule.interval ?? 1,
    byDay: rule.frequency === 'weekly' && rule.byDay?.length ? rule.byDay.map((d) => d.day) : base.byDay,
  }
}

const SIMPLE_KEYS = ['@type', 'frequency', 'interval', 'byDay', 'until', 'count', 'firstDayOfWeek']

/**
 * The rule a Repeat stands for, or null for "does not repeat". `until` is the end of that day in the event's own
 * time (RFC 8984 §4.3.3: a LocalDateTime in the event's zone).
 */
export function ruleOf(r: Repeat, start: number): RecurrenceRule | null {
  let rule: RecurrenceRule | null
  if (r.preset === 'custom') {
    const interval = Math.max(1, Math.floor(r.interval) || 1)
    rule = {
      '@type': 'RecurrenceRule',
      frequency: r.frequency,
      ...(interval > 1 ? { interval } : {}),
      ...(r.frequency === 'weekly' && r.byDay.length
        ? {
            byDay: WEEKDAYS.filter((d) => r.byDay.includes(d)).map((day) => ({ '@type': 'NDay' as const, day })),
          }
        : {}),
    }
  } else rule = presetRule(r.preset, start)
  if (rule === null) return null
  if (r.ends === 'until' && !Number.isNaN(localMs(r.until))) return { ...rule, until: `${r.until}T23:59:59` }
  if (r.ends === 'count') return { ...rule, count: Math.max(1, Math.floor(r.count) || 1) }
  return rule
}

const FREQUENCY_KEYS: ReadonlyMap<
  string,
  'rule.daily' | 'rule.weekly' | 'rule.monthly' | 'rule.yearly' | 'rule.hourly' | 'rule.minutely' | 'rule.secondly'
> = new Map([
  ['daily', 'rule.daily'],
  ['weekly', 'rule.weekly'],
  ['monthly', 'rule.monthly'],
  ['yearly', 'rule.yearly'],
  ['hourly', 'rule.hourly'],
  ['minutely', 'rule.minutely'],
  ['secondly', 'rule.secondly'],
] as const)

/** A one-line description of a rule, e.g. "Every 2 weeks on Monday and Wednesday, 6 times". */
export function describeRule(rule: RecurrenceRule, start: number): string {
  const key = FREQUENCY_KEYS.get(rule.frequency)
  let text = key === undefined ? rule.frequency : cal.t(key, { count: rule.interval ?? 1 })
  const days = rule.byDay ?? []
  if (days.length) {
    const names = days.map((d) => {
      const weekday = weekdayName(WEEKDAYS.indexOf(d.day))
      if (d.nthOfPeriod === undefined) return cal.t('day.plain', { weekday })
      if (d.nthOfPeriod === -1) return cal.t('day.last', { weekday })
      return cal.t('day.nth', { ordinal: ordinal(d.nthOfPeriod), weekday })
    })
    text = cal.t('rule.on', { rule: text, days: formatList(currentLocale(), names) })
  } else if (rule.frequency === 'monthly')
    text = cal.t('rule.onDay', { rule: text, count: new Date(start).getUTCDate() })
  if (rule.count !== undefined) text = cal.t('rule.times', { rule: text, count: rule.count })
  if (rule.until !== undefined) text = cal.t('rule.until', { rule: text, date: rule.until.slice(0, 10) })
  return text
}

/** draft-35 §5.6.1: the series up to (not including) the occurrence `rid` ends one second before it. */
export function endBefore(rule: RecurrenceRule, rid: string): RecurrenceRule {
  const { count: _c, until: _u, ...rest } = rule
  return { ...rest, until: toLocal(localMs(rid) - 1000) }
}

/** A series' overrides split at `rid`: those of earlier occurrences, and the rest. */
export function splitOverrides<T>(
  overrides: Readonly<Record<string, T>> | null | undefined,
  rid: string,
): { readonly before: Record<string, T>; readonly from: Record<string, T> } {
  const before: Record<string, T> = {}
  const from: Record<string, T> = {}
  const at = localMs(rid)
  for (const [key, v] of Object.entries(overrides ?? {})) (localMs(key) < at ? before : from)[key] = v
  return { before, from }
}

/** Overrides re-keyed when a series' start moves by `shift` ms of wall-clock time. */
export function shiftOverrides<T>(
  overrides: Readonly<Record<string, T>> | null | undefined,
  shift: number,
): Record<string, T> {
  return Object.fromEntries(Object.entries(overrides ?? {}).map(([k, v]) => [toLocal(localMs(k) + shift), v]))
}
