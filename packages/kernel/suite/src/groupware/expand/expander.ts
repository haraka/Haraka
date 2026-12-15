import type { ExpandedInstance, RecurrenceExpander, TimeZoneSource } from '../codec.ts'
import { applyPatch } from '../codec/patch.ts'
import { durationParts } from '../codec/time.ts'
import { intlTimeZones } from '../codec/timezones.ts'
import type { JCalValue } from '../content-line.ts'
import { GroupwareError } from '../errors.ts'
import type { JSCalendarEvent, PatchObject, TimeZoneId } from '../jscalendar.ts'
import type { Span } from '../parsed.ts'
import { DAY_MS, formatLocal, parseLocal } from './calendar.ts'
import { type Budget, occurrences, type Rule, workBudget } from './rrule.ts'
import { engineRule, recurRule } from './rules.ts'
import { customZones, sourceZone, UTC, type Zone } from './zones.ts'

export interface ExpanderOptions {
  /** Periods visited plus candidates built per `expand` call before `GW_LIMIT`. */
  readonly maxWork?: number
}

export const DEFAULT_MAX_WORK = 2_000_000

/** Every instance overlapping `range`, the RFC 4791 §9.9 test: a zero-length instance at `range.start` counts. */
const overlaps = (start: number, end: number, range: Span) =>
  start === end ? start >= range.start && start < range.end : start < range.end && end > range.start

type Obj = Record<string, unknown>

interface Pending {
  readonly rid: number
  readonly utcStart: number
  readonly utcEnd: number
  readonly build: () => JSCalendarEvent
}

/** The RANGE parameter an override patch carries for its RECURRENCE-ID (draft-ietf-calext-jscalendar-icalendar). */
function rangeOf(patch: PatchObject): string | undefined {
  const at = (v: unknown, ...path: string[]): unknown =>
    path.reduce<unknown>((o, k) => (typeof o === 'object' && o !== null ? (o as Obj)[k] : undefined), v)
  const rid =
    patch['iCalendar/convertedProperties/recurrenceId'] ??
    at(patch['iCalendar/convertedProperties'], 'recurrenceId') ??
    at(patch.iCalendar, 'convertedProperties', 'recurrenceId')
  const range = at(rid, 'parameters', 'range')
  return typeof range === 'string' ? range.toLowerCase() : undefined
}

/** The end of an instance: nominal days on the wall clock, the rest exact (RFC 5545 §3.3.6). */
function endOf(zone: Zone, localStart: number, utcStart: number, duration: unknown): number {
  const d = typeof duration === 'string' ? durationParts(duration) : null
  if (!d || d.negative) return utcStart
  const base = d.days > 0 ? zone.toUtc(localStart + d.days * DAY_MS) : utcStart
  return Math.max(utcStart, base + d.seconds * 1000)
}

/** The longest a duration can last in UTC: days of 25 hours. */
const durationBound = (duration: unknown): number => {
  const d = typeof duration === 'string' ? durationParts(duration) : null
  return d ? d.days * 25 * 3600_000 + d.seconds * 1000 : 0
}

/** The instance form: no recurrence properties, the RRULEs and RECURRENCE-ID RANGE of the conversion property too. */
function instanceOf(event: Obj, rid: string, start: number, master: JSCalendarEvent): JSCalendarEvent {
  const out = event
  delete out.recurrenceRule
  delete out.recurrenceOverrides
  out.start = formatLocal(start)
  out.recurrenceId = rid
  if (master.timeZone !== undefined) out.recurrenceIdTimeZone = master.timeZone
  const ical = out.iCalendar as Obj | undefined
  if (ical) {
    const props = (ical.properties as unknown[][] | undefined)?.filter((p) => p[0] !== 'rrule')
    if (props?.length) ical.properties = props
    else delete ical.properties
    const converted = Object.fromEntries(
      Object.entries((ical.convertedProperties as Obj | undefined) ?? {}).filter(
        ([k]) => k !== 'recurrenceRule' && k !== 'recurrenceId' && !k.startsWith('recurrenceOverrides/'),
      ),
    )
    if (Object.keys(converted).length > 0) ical.convertedProperties = converted
    else delete ical.convertedProperties
    if (Object.keys(ical).every((k) => k === '@type' || k === 'name')) delete out.iCalendar
  }
  return out as unknown as JSCalendarEvent
}

/** Merges ascending streams into one ascending stream without duplicates. */
function* merge(streams: Generator<number>[]): Generator<number> {
  const heads = streams.map((g) => ({ g, r: g.next() }))
  let last = Number.NEGATIVE_INFINITY
  for (;;) {
    let best: (typeof heads)[number] | undefined
    for (const h of heads) if (!h.r.done && (!best || h.r.value < (best.r.value as number))) best = h
    if (!best) return
    const v = best.r.value as number
    best.r = best.g.next()
    if (v > last) yield v
    last = v
  }
}

/** The series' RRULEs: `recurrenceRule` plus further RRULEs kept in `iCalendar.properties` (RFC 5545 allows several). */
function rulesOf(event: JSCalendarEvent, zone: Zone): Rule[] {
  const untilOf = (until: string): number => {
    const local = parseLocal(until)
    if (!until.endsWith('Z')) return local
    // A UTC UNTIL (an extra RRULE as written) compares in the series' wall time.
    return zone.toLocal(local)
  }
  const out: Rule[] = []
  const add = (r: Rule | null) => {
    if (r) out.push(r)
  }
  const main = event.recurrenceRule
  if (main) add(engineRule(main, main.until === undefined ? undefined : untilOf(main.until)))
  for (const p of event.iCalendar?.properties ?? []) {
    if (p[0] !== 'rrule' || p[2] !== 'recur') continue
    const { rule, until } = recurRule(p[3] as { readonly [part: string]: JCalValue })
    add(engineRule(rule, until === undefined ? undefined : untilOf(until)))
  }
  return out
}

/**
 * Recurrence expansion of a JSCalendar Event (research 09 §5): RRULE through our own engine, RDATEs and overrides
 * from `recurrenceOverrides`, EXDATEs as `excluded`, RECURRENCE-ID;RANGE=THISANDFUTURE overrides applied to the later
 * instances, wall times through `opts.timeZones`, then the event's own VTIMEZONE for a TZID no IANA zone names.
 * Lazy: instances are computed as the caller iterates.
 */
export function createRecurrenceExpander(options: ExpanderOptions = {}): RecurrenceExpander {
  const maxWork = options.maxWork ?? DEFAULT_MAX_WORK
  return {
    expand: (event, range, opts) => expandEvent(event, range, opts, workBudget(maxWork)),
  }
}

export const recurrenceExpander: RecurrenceExpander = createRecurrenceExpander()

function* expandEvent(
  master: JSCalendarEvent,
  range: Span,
  opts: { readonly floatingTimeZone: TimeZoneId; readonly limit: number; readonly timeZones?: TimeZoneSource },
  budget: Budget,
): Generator<ExpandedInstance> {
  const source = opts.timeZones ?? intlTimeZones
  const custom = customZones(master.iCalendar?.components ?? [])
  const floating = sourceZone(source, opts.floatingTimeZone) ?? sourceZone(intlTimeZones, opts.floatingTimeZone) ?? UTC
  const zoneFor = (name: unknown): Zone =>
    typeof name === 'string' ? (sourceZone(source, name) ?? custom.get(name)?.() ?? floating) : floating
  const zone = zoneFor(master.timeZone)
  let count = 0
  const out = (p: Pending): ExpandedInstance => {
    if (++count > opts.limit)
      throw new GroupwareError('GW_LIMIT', `more than ${opts.limit} instances of ${master.uid} in the range`)
    let event: JSCalendarEvent | undefined
    return {
      recurrenceId: Number.isNaN(p.rid) ? null : formatLocal(p.rid),
      utcStart: p.utcStart,
      utcEnd: p.utcEnd,
      get event() {
        event ??= p.build()
        return event
      },
    }
  }
  const start = parseLocal(master.start)
  const overrides = master.recurrenceOverrides ?? {}
  const { recurrenceRule: _r, recurrenceOverrides: _o, ...base } = master

  if (!master.recurrenceRule && Object.keys(overrides).length === 0) {
    const utcStart = zone.toUtc(start)
    const utcEnd = endOf(zone, start, utcStart, master.duration)
    if (overlaps(utcStart, utcEnd, range))
      yield out({
        rid: master.recurrenceId === undefined ? Number.NaN : parseLocal(master.recurrenceId),
        utcStart,
        utcEnd,
        build: () => structuredClone(master),
      })
    return
  }

  const excluded = new Set<number>()
  const patches = new Map<number, PatchObject>()
  for (const [key, patch] of Object.entries(overrides)) {
    const rid = parseLocal(key)
    if (Number.isNaN(rid)) continue
    if (patch.excluded === true) excluded.add(rid)
    else patches.set(rid, patch as PatchObject)
  }
  const futures = [...patches]
    .filter(([, p]) => rangeOf(p) === 'thisandfuture')
    .map(([rid, patch]) => ({
      rid,
      patch,
      shift: (typeof patch.start === 'string' ? parseLocal(patch.start) : rid) - rid,
    }))
    .sort((a, b) => a.rid - b.rid)
  let future = -1
  /** The last THISANDFUTURE override at or before `rid`; called with ascending `rid`. */
  const futureOf = (rid: number) => {
    while (future + 1 < futures.length && (futures[future + 1] as (typeof futures)[number]).rid <= rid) future++
    return futures[future]
  }

  const instance = (rid: number, localStart: number, patch: PatchObject | undefined, own: boolean): Pending => {
    const z = patch && 'timeZone' in patch ? zoneFor(patch.timeZone) : zone
    const utcStart = z.toUtc(localStart)
    const duration = patch && 'duration' in patch ? patch.duration : master.duration
    return {
      rid,
      utcStart,
      utcEnd: endOf(z, localStart, utcStart, duration),
      build: () => {
        const ridText = formatLocal(rid)
        if (own)
          return instanceOf(applyPatch({ ...base, start: ridText }, patch as PatchObject), ridText, localStart, master)
        const e = (patch ? applyPatch(base, patch) : structuredClone(base)) as Obj
        return instanceOf(e, ridText, localStart, master)
      },
    }
  }

  // Overrides are sorted once and merged with the rule instances: inserting each into one sorted list is quadratic.
  const own = [...patches]
    .map(([rid, patch]) => {
      const s = typeof patch.start === 'string' ? parseLocal(patch.start) : rid
      return instance(rid, Number.isNaN(s) ? rid : s, patch, true)
    })
    .filter((p) => overlaps(p.utcStart, p.utcEnd, range))
    .sort((a, b) => a.utcStart - b.utcStart)
  let nextOwn = 0
  const pending: Pending[] = []
  const push = (p: Pending) => {
    if (!overlaps(p.utcStart, p.utcEnd, range)) return
    let i = pending.length
    while (i > 0 && (pending[i - 1] as Pending).utcStart > p.utcStart) i--
    pending.splice(i, 0, p)
  }
  /** The earliest instance not yet yielded; an override before a rule instance with the same start. */
  const head = (): Pending | undefined => {
    const o = own[nextOwn]
    const r = pending[0]
    return o !== undefined && (r === undefined || o.utcStart <= r.utcStart) ? o : r
  }
  const take = (p: Pending): ExpandedInstance => {
    if (p === own[nextOwn]) nextOwn++
    else pending.shift()
    return out(p)
  }

  // Later rule instances start no earlier than `lowest`: exact in a fixed-offset zone; elsewhere wall time and UTC
  // differ by less than a day and a gap only moves a time forward.
  const fixed = zone.fixed && futures.every((f) => !('timeZone' in f.patch))
  // reduce, not a spread: a spread of many overrides overflows the stack
  const minShift = futures.reduce((m, f) => Math.min(m, f.shift), 0)
  const maxShift = futures.reduce((m, f) => Math.max(m, f.shift), 0)
  const longest = futures.reduce((m, f) => Math.max(m, durationBound(f.patch.duration)), durationBound(master.duration))
  // Wall time and UTC differ by less than a day; a gap moves a time by at most a day.
  const from = (fixed ? zone.toLocal(range.start) : range.start - 3 * DAY_MS) - maxShift - longest
  const rules = rulesOf(master, zone)
  const to = (fixed ? zone.toLocal(range.end) : range.end + DAY_MS) - minShift
  const ids = rules.length > 0 ? merge(rules.map((r) => occurrences(start, r, budget, from, to))) : [start].values()
  for (const rid of ids) {
    if (excluded.has(rid) || patches.has(rid)) continue
    const lowest = (fixed ? zone.toUtc(rid) : rid - DAY_MS) + minShift
    for (let p = head(); p !== undefined && p.utcStart < lowest; p = head()) yield take(p)
    if (lowest >= range.end) break
    const f = futureOf(rid)
    push(instance(rid, rid + (f?.shift ?? 0), f?.patch, false))
  }
  for (let p = head(); p !== undefined; p = head()) yield take(p)
}
