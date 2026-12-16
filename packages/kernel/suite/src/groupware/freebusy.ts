import type { ExpandedInstance, RecurrenceExpander } from './codec.ts'
import { intlTimeZones } from './codec/timezones.ts'
import { alarmKey } from './codec/jscal-in.ts'
import { durationParts, durationSeconds } from './codec/time.ts'
import type { JCal, JCalComponent, JCalProperty } from './content-line.ts'
import type { JSCalendarEvent, TimeZoneId } from './jscalendar.ts'
import type { AlarmTrigger, FreeBusyType, ParsedCalendar, Span } from './parsed.ts'
import { withVTimezones } from './expand/zones.ts'
import { GroupwareError } from './errors.ts'

/** The UTC offset of `zone` at `utc`, 0 without a zone: floating times are read in the calendar's zone (RFC 4791 §9.9). */
export const zoneOffset = (zone: TimeZoneId | null, utc: number): number =>
  zone === null ? 0 : (intlTimeZones.offset(zone, utc) as number)

/** `[start, end)` overlaps a span; a zero-length span at `s` overlaps when `start <= s < end` (RFC 4791 §9.9). */
export const overlaps = (s: number, e: number, start: number, end: number): boolean =>
  e > s ? start < e && end > s : start <= s && end > s

/** The bounds an expansion takes for an open time-range end. */
const FAR = 8.64e15

/**
 * The expanded instances of an object overlapping `range` (RFC 4791 §9.9); a VTODO or VJOURNAL has no JSCalendar view.
 * Throws `GW_LIMIT` past `limit` instances.
 */
export function* instancesOf(
  parsed: ParsedCalendar,
  range: { start: number; end: number },
  zone: TimeZoneId | null,
  expander: RecurrenceExpander,
  limit: number,
): Generator<ExpandedInstance> {
  const span = { start: Math.max(range.start, -FAR), end: Math.min(range.end, FAR) }
  // the object's own VTIMEZONEs win (RFC 7809 §3)
  const timeZones = withVTimezones(parsed.ical, intlTimeZones)
  for (const event of parsed.events)
    for (const i of expander.expand(event, span, { floatingTimeZone: zone ?? 'Etc/UTC', limit, timeZones }))
      if (overlaps(i.utcStart, i.utcEnd, range.start, range.end)) yield i
}

/** The FBTYPEs a busy instance can have. */
export type BusyType = Exclude<FreeBusyType, 'FREE'>

/** RFC 5545 §3.2.9 FBTYPE of an expanded instance: cancelled and transparent ones are free (null). */
export function fbTypeOf(event: JSCalendarEvent): BusyType | null {
  if (event.status === 'cancelled' || event.freeBusyStatus === 'free') return null
  return event.status === 'tentative' ? 'BUSY-TENTATIVE' : 'BUSY'
}

export interface BusyInstance extends Span {
  readonly freeBusy: BusyType
}

/**
 * The busy instances of a calendar object overlapping `range`, for free-busy: from the index when the range lies inside
 * the index window, else from the expander (the index holds only the window's instances). Without an expander the index
 * answers as it is. Throws `GW_LIMIT` past `limit` expanded instances of an event.
 */
export function* busyInstances(
  parsed: ParsedCalendar,
  range: { start: number; end: number },
  zone: TimeZoneId | null,
  expander: RecurrenceExpander | undefined,
  limit: number,
): Generator<BusyInstance> {
  const index = parsed.index
  if (index.component !== 'VEVENT') return
  if (expander === undefined || (range.start >= index.window.start && range.end <= index.window.end)) {
    for (const i of index.instances) {
      const shift = index.floating ? zoneOffset(zone, i.start) : 0
      const start = i.start - shift
      const end = i.end - shift
      if (i.freeBusy !== 'FREE' && overlaps(start, end, range.start, range.end))
        yield { start, end, freeBusy: i.freeBusy }
    }
    return
  }
  for (const i of instancesOf(parsed, range, zone, expander, limit)) {
    const freeBusy = fbTypeOf(i.event)
    if (freeBusy !== null) yield { start: i.utcStart, end: i.utcEnd, freeBusy }
  }
}

/** The largest number of instances a free-busy expansion walks per event (`store.ini` has no key for it). */
export const FREEBUSY_MAX_INSTANCES = 10_000

const durationMs = (p: JCalProperty | undefined): number | null => {
  const d = p && p[2] === 'duration' ? durationParts(String(p[3])) : null
  return d ? durationSeconds(d) * 1000 : null
}

/** RFC 5545 §3.8.6.3 caps REPEAT at 1000 in this server (the index and the expander alike). */
const MAX_REPEAT = 1000

/**
 * The most alarm triggers one object yields, as many as the instances the index takes: VALARMs times REPEAT times
 * instances is otherwise unbounded, and a few hundred bytes would build millions of triggers.
 */
export const MAX_ALARM_TRIGGERS = 100_000

const EVER: Span = { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY }

/** One VALARM read once, so the triggers of many instances need no parsing. */
export interface AlarmSpec {
  readonly alarm: JCalComponent
  readonly absolute: boolean
  /** UTC ms of an absolute TRIGGER; else the offset from the instance's start, or its end with `fromEnd`. */
  readonly at: number
  readonly fromEnd: boolean
  /** The index of the last REPEAT (0 without one); NaN builds none. */
  readonly repeats: number
  readonly every: number
  readonly action: string
  /** `alarmKey`, a hash, made on the first trigger built. */
  alertId?: string
}

/** The VALARMs of `comp` with a usable TRIGGER (RFC 5545 §3.8.6.3). */
export function alarmSpecs(comp: JCalComponent): AlarmSpec[] {
  const out: AlarmSpec[] = []
  for (const alarm of comp[2]) {
    if (alarm[0] !== 'valarm') continue
    const trigger = alarm[1].find((p) => p[0] === 'trigger')
    if (!trigger) continue
    const absolute = trigger[2] === 'date-time'
    const at = absolute ? Date.parse(`${String(trigger[3]).replace(/Z?$/, 'Z')}`) : durationMs(trigger)
    if (at === null) continue
    const repeat = Number(alarm[1].find((p) => p[0] === 'repeat')?.[3] ?? 0)
    const every = durationMs(alarm[1].find((p) => p[0] === 'duration')) ?? 0
    out.push({
      alarm,
      absolute,
      at,
      fromEnd: !absolute && String(trigger[1].related ?? 'START').toUpperCase() === 'END',
      repeats: every > 0 ? Math.min(repeat, MAX_REPEAT) : 0,
      every,
      action: String(alarm[1].find((p) => p[0] === 'action')?.[3] ?? 'display').toLowerCase(),
    })
  }
  return out
}

/** The span the triggers of `spec` cover for an instance anchored at `anchor` (absolute triggers ignore it). */
export const alarmSpan = (spec: AlarmSpec, anchor: number): Span => {
  const at = spec.absolute ? spec.at : anchor + spec.at
  return { start: at, end: at + spec.repeats * Math.max(spec.every, 0) }
}

/** Pushes the triggers of `spec` for `inst` inside `window` to `out`; returns how many. */
export function specTriggers(
  spec: AlarmSpec,
  inst: { readonly start: number; readonly end: number; readonly recurrenceId: string | null },
  window: Span,
  out: AlarmTrigger[],
): number {
  const at = alarmSpan(spec, spec.fromEnd ? inst.end : inst.start).start
  // Only the repeats inside the window are built: one far TRIGGER with REPEAT 1000 on every instance of a series
  // would otherwise build millions the window drops.
  const step = spec.every > 0 ? spec.every : 1
  const first = Math.max(0, Math.ceil((window.start - at) / step))
  const last = Math.min(spec.repeats, Math.ceil((window.end - at) / step) - 1)
  if (!(last >= first)) return 0
  spec.alertId ??= alarmKey(spec.alarm)
  const alertId = spec.alertId
  for (let i = first; i <= last; i++)
    out.push({ at: at + i * spec.every, alertId, recurrenceId: inst.recurrenceId, action: spec.action })
  return last - first + 1
}

export const alarmLimit = (): GroupwareError =>
  new GroupwareError('GW_LIMIT', `more than ${MAX_ALARM_TRIGGERS} alarm triggers`)

/**
 * The triggers of `comp`'s VALARMs for one instance inside `window` (RFC 5545 §3.8.6.3): an absolute TRIGGER, or a
 * relative one per REPEAT. Throws `GW_LIMIT` past `max` triggers.
 */
export function alarmTriggers(
  comp: JCalComponent,
  inst: { readonly start: number; readonly end: number; readonly recurrenceId: string | null },
  max = MAX_ALARM_TRIGGERS,
  window: Span = EVER,
): AlarmTrigger[] {
  const out: AlarmTrigger[] = []
  for (const spec of alarmSpecs(comp)) {
    specTriggers(spec, inst, window, out)
    if (out.length > max) throw alarmLimit()
  }
  return out
}

/**
 * How far any VALARM in `ical` can trigger from its instance, in ms: the longest relative trigger plus its repeats.
 * Absolute triggers do not count (they do not move with the instance). A time-range on a VALARM expands the instances
 * of `[range - reach, range + reach]`.
 */
export function alarmReach(ical: JCal): number {
  let reach = 0
  const walk = (c: JCalComponent) => {
    if (c[0] === 'valarm') {
      const trigger = c[1].find((p) => p[0] === 'trigger')
      const d = trigger && trigger[2] !== 'date-time' ? durationMs(trigger) : null
      if (d !== null) {
        const repeat = Number(c[1].find((p) => p[0] === 'repeat')?.[3] ?? 0)
        const every = durationMs(c[1].find((p) => p[0] === 'duration')) ?? 0
        reach = Math.max(reach, Math.abs(d), every > 0 ? Math.abs(d) + Math.min(repeat, MAX_REPEAT) * every : 0)
      }
    }
    for (const s of c[2]) walk(s)
  }
  walk(ical)
  return reach
}
