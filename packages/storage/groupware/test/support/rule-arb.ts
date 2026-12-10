import fc from 'fast-check'

export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const
export const FREQUENCIES = ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY', 'MINUTELY', 'SECONDLY'] as const

export interface RuleCase {
  /** `YYYYMMDDThhmmss`, floating. */
  readonly start: string
  readonly rule: string
}

export interface RuleShape {
  /** Frequencies to draw from. */
  readonly frequencies?: readonly (typeof FREQUENCIES)[number][]
  readonly setPos?: boolean
  /** Numbered and plain BYDAY values in one rule (oracles built on dateutil intersect them). */
  readonly mixedDays?: boolean
}

const pad = (n: number) => String(n).padStart(2, '0')
const opt = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: undefined, freq: 2 })
const sorted = (a: fc.Arbitrary<number>, max = 4) =>
  fc.uniqueArray(a, { minLength: 1, maxLength: max }).map((x) => [...x].sort((p, q) => p - q))
const signed = (max: number) => fc.oneof(fc.integer({ min: 1, max }), fc.integer({ min: -max, max: -1 }))

/**
 * RFC 5545 RRULEs as text with a start. Sub-daily rules stay satisfiable (an interval that divides the day or hour,
 * BYHOUR/BYMINUTE on its grid, no day filters or BYSETPOS): the oracles never return from a rule no instance meets.
 */
export function ruleCase(shape: RuleShape = {}): fc.Arbitrary<RuleCase> {
  const frequencies = shape.frequencies ?? FREQUENCIES
  return fc
    .record({
      freq: fc.constantFrom(...frequencies),
      interval: fc.integer({ min: 1, max: 4 }),
      wkst: opt(fc.constantFrom(...WEEKDAYS)),
      bymonth: opt(sorted(fc.integer({ min: 1, max: 12 }))),
      bymonthday: opt(sorted(signed(31))),
      byday: opt(
        fc.uniqueArray(fc.tuple(fc.constantFrom(...WEEKDAYS), fc.oneof(fc.constant(0), signed(5))), {
          minLength: 1,
          maxLength: 3,
          selector: (t) => t[0],
        }),
      ),
      byyearday: opt(sorted(signed(366))),
      byweekno: opt(sorted(signed(53))),
      byhour: opt(sorted(fc.integer({ min: 0, max: 23 }))),
      byminute: opt(sorted(fc.integer({ min: 0, max: 59 }))),
      bysecond: opt(sorted(fc.integer({ min: 0, max: 59 }))),
      bysetpos: shape.setPos ? opt(sorted(signed(5), 2)) : fc.constant(undefined),
      y: fc.integer({ min: 1995, max: 2030 }),
      mo: fc.integer({ min: 1, max: 12 }),
      d: fc.integer({ min: 1, max: 28 }),
      h: fc.integer({ min: 0, max: 23 }),
      mi: fc.constantFrom(0, 15, 30, 45),
    })
    .map((r) => {
      const subDaily = r.freq === 'HOURLY' || r.freq === 'MINUTELY' || r.freq === 'SECONDLY'
      let { interval, byhour, byminute, bysecond, byday, bysetpos, bymonth, bymonthday, byyearday, byweekno } = r
      const onGrid = (values: number[] | undefined, anchor: number, step: number) => {
        const v = values?.map((x) => x - ((((x - anchor) % step) + step) % step)).filter((x) => x >= 0)
        return v?.length ? [...new Set(v)] : undefined
      }
      if (subDaily) {
        bymonth = bymonthday = byyearday = bysetpos = undefined
        const grids: Record<string, number[]> = {
          HOURLY: [1, 2, 3, 4, 6],
          MINUTELY: [1, 2, 5, 15],
          SECONDLY: [1, 5, 15, 30],
        }
        const grid = grids[r.freq] as number[]
        interval = grid[interval % grid.length] as number
        if (r.freq === 'HOURLY') byhour = onGrid(byhour, r.h, interval)
        if (r.freq === 'MINUTELY') byminute = onGrid(byminute, r.mi, interval)
        if (r.freq === 'SECONDLY') bysecond = onGrid(bysecond, 0, interval)
      }
      if (r.freq !== 'YEARLY') byweekno = undefined
      if (r.freq === 'MONTHLY' || r.freq === 'WEEKLY' || r.freq === 'DAILY') byyearday = undefined
      if (r.freq === 'WEEKLY') bymonthday = undefined
      const numbered = (r.freq === 'YEARLY' && !byweekno) || r.freq === 'MONTHLY'
      if (byday && (!numbered || (!shape.mixedDays && byday.some(([, n]) => n === 0))))
        byday = byday.map(([day]) => [day, 0] as [(typeof WEEKDAYS)[number], number])
      const parts = [`FREQ=${r.freq}`, `INTERVAL=${interval}`]
      if (r.wkst) parts.push(`WKST=${r.wkst}`)
      const lists: [string, number[] | undefined][] = [
        ['BYMONTH', bymonth],
        ['BYMONTHDAY', bymonthday],
        ['BYYEARDAY', byyearday],
        ['BYWEEKNO', byweekno],
        ['BYHOUR', byhour],
        ['BYMINUTE', byminute],
        ['BYSECOND', bysecond],
        ['BYSETPOS', bysetpos],
      ]
      for (const [name, values] of lists) if (values) parts.push(`${name}=${values.join(',')}`)
      if (byday) parts.push(`BYDAY=${byday.map(([day, n]) => `${n || ''}${day}`).join(',')}`)
      return { start: `${r.y}${pad(r.mo)}${pad(r.d)}T${pad(r.h)}${pad(r.mi)}00`, rule: parts.join(';') }
    })
}

/** How far to look for a case's first instances: rarer rules need longer. */
export function horizonMs(rule: string): number {
  const freq = /FREQ=(\w+)/.exec(rule)?.[1] as (typeof FREQUENCIES)[number]
  const days = {
    YEARLY: 30 * 366,
    MONTHLY: 10 * 366,
    WEEKLY: 3 * 366,
    DAILY: 3 * 366,
    HOURLY: 40,
    MINUTELY: 3,
    SECONDLY: 0.2,
  }[freq]
  return days * 86_400_000
}

/** `YYYYMMDDThhmmss` as UTC ms. */
export const startMs = (s: string): number =>
  Date.UTC(
    Number(s.slice(0, 4)),
    Number(s.slice(4, 6)) - 1,
    Number(s.slice(6, 8)),
    Number(s.slice(9, 11)),
    Number(s.slice(11, 13)),
    Number(s.slice(13, 15)),
  )
