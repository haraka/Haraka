import type { TimeZoneSource } from '../codec.ts'
import { invalid } from '../codec/lines.ts'
import { ianaZoneFor, wallToUtc } from '../codec/timezones.ts'
import type { JCal, JCalComponent, JCalProperty, JCalValue } from '../content-line.ts'
import type { TimeZoneId } from '../jscalendar.ts'
import { DAY_MS, parseLocal } from './calendar.ts'
import { type Budget, occurrences } from './rrule.ts'
import { engineRule, recurRule } from './rules.ts'

/** Wall-clock ↔ UTC for one zone, in ms. */
export interface Zone {
  /** RFC 5545 §3.3.5: a time in a gap moves forward by the gap; in an overlap it is the first occurrence. */
  toUtc(local: number): number
  toLocal(utc: number): number
  /** The offset never changes. */
  readonly fixed: boolean
}

/** A VTIMEZONE offset may reach ±24 hours (RFC 5545 §3.3.14), past the IANA range. */
const VTIMEZONE_REACH = 26 * 3600_000

export const UTC: Zone = { toUtc: (l) => l, toLocal: (u) => u, fixed: true }

const FIXED = /^(?:Etc\/)?(?:UTC|UCT|GMT|Zulu|Universal|Greenwich)(?:[+-]\d{1,2})?$/

const HOUR = 3600_000

/**
 * A zone of `source`; null when the source does not know the name. Offsets are asked once per hour boundary: equal
 * offsets at both ends of an hour hold for the whole hour (zones change at most once an hour).
 */
export function sourceZone(source: TimeZoneSource, name: TimeZoneId): Zone | null {
  const at0 = source.offset(name, 0)
  if (at0 === null) return null
  if (FIXED.test(name)) return { toUtc: (l) => l - at0, toLocal: (u) => u + at0, fixed: true }
  const hours = new Map<number, number>()
  const atHour = (h: number): number => {
    let o = hours.get(h)
    if (o === undefined) {
      o = source.offset(name, h * HOUR) as number
      hours.set(h, o)
    }
    return o
  }
  const offset = (utc: number): number => {
    const h = Math.floor(utc / HOUR)
    const o = atHour(h)
    return o === atHour(h + 1) ? o : (source.offset(name, utc) as number)
  }
  return {
    toUtc: (local) => wallToUtc(offset, local, VTIMEZONE_REACH),
    toLocal: (utc) => utc + offset(utc),
    fixed: false,
  }
}

const prop = (c: JCalComponent, name: string): JCalProperty | undefined => c[1].find((p) => p[0] === name)

function offsetMs(p: JCalProperty | undefined): number | null {
  const m = /^([+-])(\d{2}):?(\d{2})(?::?(\d{2}))?$/.exec(String(p?.[3] ?? ''))
  if (!m) return null
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000
}

interface Onset {
  readonly utc: number
  readonly from: number
  readonly to: number
}

/** Onsets past the last generated one are made in steps of this many years. */
const HORIZON_STEP = 50 * 365 * DAY_MS
/** Generation work per observance and step; a VTIMEZONE needs a few per year. */
const OBSERVANCE_WORK = 100_000
/** Onsets of the VTIMEZONEs of one object: a few a year to the year 9999 fit many times over. */
const MAX_ONSETS = 100_000
/** Rule work of the VTIMEZONEs of one object: yearly rules of a few zones walked to the year 9999 take about 1 000 000. */
const MAX_ZONE_WORK = 4_000_000
/** VTIMEZONEs of one object: it carries one per TZID it uses. */
const MAX_VTIMEZONES = 100

/**
 * What the VTIMEZONEs of one object may spend together: each zone is evaluated lazily, so a cap per zone would let
 * an object of many zones multiply it.
 */
export interface ZoneBudget {
  onsets: number
  readonly work: Budget
}

function zoneBudget(): ZoneBudget {
  let work = MAX_ZONE_WORK
  const spend = (n: number) => {
    work -= n
    if (work < 0) throw invalid('timezone', `VTIMEZONE rules that need more than ${MAX_ZONE_WORK} steps`)
  }
  return { onsets: MAX_ONSETS, work: { spend } }
}

/**
 * A VTIMEZONE (RFC 5545 §3.6.5) as an offset function: each STANDARD/DAYLIGHT observance's DTSTART, RRULE and RDATE
 * give its onsets; before the first onset the zone has the first onset's TZOFFSETFROM. Null without a usable
 * observance.
 */
export function vtimezoneZone(vtz: JCalComponent, budget: ZoneBudget = zoneBudget()): Zone | null {
  const streams: { next: IteratorResult<number>; gen: Iterator<number>; from: number; to: number }[] = []
  const onsets: Onset[] = []
  let latest = Number.NEGATIVE_INFINITY
  const add = (onset: Onset) => {
    if (--budget.onsets < 0) throw invalid('timezone', `VTIMEZONEs with more than ${MAX_ONSETS} onsets`)
    onsets.push(onset)
    latest = Math.max(latest, onset.utc)
  }
  for (const o of vtz[2]) {
    if (o[0] !== 'standard' && o[0] !== 'daylight') continue
    const from = offsetMs(prop(o, 'tzoffsetfrom'))
    const to = offsetMs(prop(o, 'tzoffsetto'))
    const start = parseLocal(String(prop(o, 'dtstart')?.[3] ?? ''))
    if (from === null || to === null || Number.isNaN(start)) continue
    add({ utc: start - from, from, to })
    for (const p of o[1]) {
      if (p[0] === 'rdate')
        for (const v of p.slice(3)) {
          const s = String(Array.isArray(v) ? v[0] : v)
          const t = parseLocal(s)
          if (!Number.isNaN(t)) add({ utc: s.endsWith('Z') ? t : t - from, from, to })
        }
      if (p[0] !== 'rrule' || p[2] !== 'recur') continue
      const { rule, until } = recurRule(p[3] as { readonly [part: string]: JCalValue })
      // RFC 5545 §3.3.10: UNTIL in a VTIMEZONE is UTC; the onsets run in the observance's TZOFFSETFROM.
      const untilLocal = until === undefined ? undefined : parseLocal(until) + (until.endsWith('Z') ? from : 0)
      const r = engineRule(rule, untilLocal)
      if (!r) continue
      const gen = occurrences(start, r, budget.work)
      gen.next()
      streams.push({ next: gen.next(), gen, from, to })
    }
  }
  if (onsets.length === 0) return null
  let horizon = Number.NEGATIVE_INFINITY
  const extend = (utc: number) => {
    if (utc < horizon) return
    horizon = Math.max(utc, latest) + HORIZON_STEP
    for (const s of streams) {
      let work = OBSERVANCE_WORK
      while (!s.next.done && s.next.value - s.from <= horizon && work-- > 0) {
        add({ utc: s.next.value - s.from, from: s.from, to: s.to })
        s.next = s.gen.next()
      }
    }
    onsets.sort((a, b) => a.utc - b.utc)
  }
  const offset = (utc: number): number => {
    extend(utc)
    let lo = 0
    let hi = onsets.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((onsets[mid] as Onset).utc <= utc) lo = mid + 1
      else hi = mid
    }
    return lo === 0 ? (onsets[0] as Onset).from : (onsets[lo - 1] as Onset).to
  }
  return {
    toUtc: (local) => wallToUtc(offset, local, VTIMEZONE_REACH),
    toLocal: (utc) => utc + offset(utc),
    fixed: false,
  }
}

/**
 * The VTIMEZONEs of an object or an `iCalendar.components` list, by TZID and by the IANA zone the TZID maps to (the
 * name the JSCalendar view carries).
 */
export function customZones(components: readonly JCalComponent[]): Map<string, () => Zone | null> {
  const out = new Map<string, () => Zone | null>()
  const budget = zoneBudget()
  let count = 0
  for (const c of components) {
    if (c[0] !== 'vtimezone') continue
    if (++count > MAX_VTIMEZONES) throw invalid('timezone', `more than ${MAX_VTIMEZONES} VTIMEZONEs`)
    const tzid = String(prop(c, 'tzid')?.[3] ?? '')
    if (tzid === '') continue
    let zone: Zone | null | undefined
    const lazy = () => {
      // `??=` would rebuild an unusable zone (null) on every lookup
      if (zone === undefined) zone = vtimezoneZone(c, budget)
      return zone
    }
    out.set(tzid, lazy)
    const iana = ianaZoneFor(tzid)
    if (iana === null) continue
    // the link (Brazil/East) and the zone it resolves to (America/Sao_Paulo)
    for (const name of [iana, new Intl.DateTimeFormat('en', { timeZone: iana }).resolvedOptions().timeZone])
      if (!out.has(name)) out.set(name, lazy)
  }
  return out
}

/**
 * `base` plus the object's own VTIMEZONEs (RFC 7809 §3: the client's definition wins for its own object, also under an
 * IANA name whose rules have changed since, e.g. Brazil/East with daylight saving). Zones it does not define stay
 * with `base`.
 */
export function withVTimezones(ical: JCal, base: TimeZoneSource): TimeZoneSource {
  const custom = customZones(ical[2])
  if (custom.size === 0) return base
  return {
    offset(zone, utc) {
      const z = custom.get(zone)?.()
      return z ? z.toLocal(utc) - utc : base.offset(zone, utc)
    },
    toUtc(zone, local) {
      const z = custom.get(zone)?.()
      if (!z) return base.toUtc(zone, local)
      const wall = parseLocal(local)
      return Number.isNaN(wall) ? null : z.toUtc(wall)
    },
  }
}
