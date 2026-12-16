import type { IndexOptions, RecurrenceExpander, TimeZoneSource } from '../codec.ts'
import type { JCal, JCalComponent, JCalProperty, JCalValue } from '../content-line.ts'
import type { JSCalendarEvent } from '../jscalendar.ts'
import { isExclusion } from '../jscalendar.ts'
import type {
  AlarmTrigger,
  CalendarComponent,
  CalendarIndex,
  FreeBusyType,
  InstanceSpan,
  RecurrenceSummary,
  Span,
} from '../parsed.ts'
import { GroupwareError } from '../errors.ts'
import { todoSeries } from '../expand/todo.ts'
import { icalValueText } from './icalendar.ts'
import { dateValue, inZone, utcOf } from './jscal-in.ts'
import { durationParts, durationSeconds } from './time.ts'
import { intlTimeZones } from './timezones.ts'
import { alarmLimit, alarmSpan, alarmSpecs, MAX_ALARM_TRIGGERS, specTriggers } from '../freebusy.ts'

const DAY = 86400_000
/** Expansion bound for COUNT rules when the end of the last instance is asked for. */
const COUNT_LIMIT = 100_000

export const CALENDAR_COMPONENTS: readonly CalendarComponent[] = ['VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY']

const prop = (c: JCalComponent, name: string): JCalProperty | undefined => c[1].find((p) => p[0] === name)
const props = (c: JCalComponent, name: string): JCalProperty[] => c[1].filter((p) => p[0] === name)

interface Time {
  readonly utc: number
  readonly floating: boolean
  readonly isDate: boolean
}

function timeOf(p: JCalProperty | undefined, zones: TimeZoneSource): Time | null {
  if (!p || (p[2] !== 'date' && p[2] !== 'date-time')) return null
  const d = dateValue(p[3] as JCalValue, p[2], p[1])
  const known = d.tz !== undefined && (d.tz === 'Etc/UTC' || zones.offset(d.tz, 0) !== null)
  return { utc: utcOf(d.local, known ? d.tz : undefined, zones), floating: !known, isDate: d.isDate }
}

const durationMs = (p: JCalProperty | undefined): number | null => {
  const d = p && p[2] === 'duration' ? durationParts(String(p[3])) : null
  return d ? durationSeconds(d) * 1000 : null
}

/** The span of one component per RFC 4791 §9.9; null for a component without time. */
function spanOf(
  c: JCalComponent,
  kind: CalendarComponent,
  zones: TimeZoneSource,
): { start: number; end: number; floating: boolean } | null {
  const start = timeOf(prop(c, 'dtstart'), zones)
  const dur = durationMs(prop(c, 'duration'))
  if (kind === 'VTODO') {
    const due = timeOf(prop(c, 'due'), zones)
    const completed = timeOf(prop(c, 'completed'), zones)
    const created = timeOf(prop(c, 'created'), zones)
    if (start)
      return {
        start: start.utc,
        end: dur !== null ? start.utc + dur : (due?.utc ?? start.utc),
        floating: start.floating,
      }
    if (due) return { start: due.utc, end: due.utc, floating: due.floating }
    if (completed && created) return { start: created.utc, end: completed.utc, floating: completed.floating }
    if (completed) return { start: completed.utc, end: completed.utc, floating: completed.floating }
    if (created) return { start: created.utc, end: Number.POSITIVE_INFINITY, floating: created.floating }
    return null
  }
  if (!start) {
    if (kind !== 'VFREEBUSY') return null
    const periods = props(c, 'freebusy').flatMap((p) => p.slice(3) as JCalValue[][])
    if (periods.length === 0) return null
    const bounds = periods.map((pv) => {
      const s = Date.parse(String(pv[0]))
      const e = String(pv[1])
      const d = durationParts(e)
      return [s, d ? s + durationSeconds(d) * 1000 : Date.parse(e)] as const
    })
    return { start: Math.min(...bounds.map((b) => b[0])), end: Math.max(...bounds.map((b) => b[1])), floating: false }
  }
  const end = timeOf(prop(c, 'dtend'), zones)
  if (end) return { start: start.utc, end: Math.max(end.utc, start.utc), floating: start.floating }
  if (dur !== null) return { start: start.utc, end: start.utc + Math.max(0, dur), floating: start.floating }
  return { start: start.utc, end: start.isDate ? start.utc + DAY : start.utc, floating: start.floating }
}

function freeBusyOf(c: JCalComponent, kind: CalendarComponent): FreeBusyType {
  if (kind !== 'VEVENT') return 'FREE'
  const transp = String(prop(c, 'transp')?.[3] ?? '').toUpperCase()
  const status = String(prop(c, 'status')?.[3] ?? '').toUpperCase()
  if (transp === 'TRANSPARENT' || status === 'CANCELLED') return 'FREE'
  return status === 'TENTATIVE' ? 'BUSY-TENTATIVE' : 'BUSY'
}

const overlaps = (s: number, e: number, w: { start: number; end: number }) =>
  s === e ? s >= w.start && s < w.end : s < w.end && e > w.start

const STATUSES = new Set(['CONFIRMED', 'TENTATIVE', 'CANCELLED', 'NEEDS-ACTION', 'COMPLETED', 'IN-PROCESS'])

/**
 * The alarms of the indexed instances inside `window`. A VALARM no instance of its component brings into the window is
 * dropped first; every other one costs at least one unit of the trigger limit per instance, even when it builds none,
 * so many VALARMs over many instances stop at the limit too.
 */
function alarmsOf(placed: readonly { c: JCalComponent; inst: InstanceSpan }[], window: Span): AlarmTrigger[] {
  const byComponent = new Map<JCalComponent, InstanceSpan[]>()
  for (const { c, inst } of placed) {
    const list = byComponent.get(c)
    if (list) list.push(inst)
    else byComponent.set(c, [inst])
  }
  const out: AlarmTrigger[] = []
  let left = MAX_ALARM_TRIGGERS
  for (const [c, insts] of byComponent) {
    let starts = { start: Number.POSITIVE_INFINITY, end: Number.NEGATIVE_INFINITY }
    let ends = starts
    for (const i of insts) {
      starts = { start: Math.min(starts.start, i.start), end: Math.max(starts.end, i.start) }
      ends = { start: Math.min(ends.start, i.end), end: Math.max(ends.end, i.end) }
    }
    const reaching = alarmSpecs(c).filter((spec) => {
      const anchors = spec.fromEnd ? ends : starts
      const from = alarmSpan(spec, anchors.start).start
      const to = alarmSpan(spec, anchors.end).end
      return to >= window.start && from < window.end
    })
    // An absolute trigger fires once (RFC 5545 §3.8.6.3 names a time, not an offset): only the first instance takes it.
    insts.forEach((inst, k) => {
      for (const spec of reaching) {
        if (spec.absolute && k > 0) continue
        left -= Math.max(1, specTriggers(spec, inst, window, out))
        if (left < 0) throw alarmLimit()
      }
    })
  }
  return out
}

/** RDATE instances of the master: UTC start, recurrence id in the master's zone, length. */
function rdateSpans(
  master: JCalComponent,
  masterTz: string | undefined,
  length: number,
  zones: TimeZoneSource,
): { utc: number; rid: string; len: number }[] {
  return props(master, 'rdate').flatMap((p) =>
    p.slice(3).map((v) => {
      const period = p[2] === 'period' ? (v as JCalValue[]) : null
      const d = dateValue((period ? period[0] : v) as JCalValue, period ? 'date-time' : p[2], p[1])
      const utc = utcOf(d.local, d.tz, zones)
      let len = length
      if (period) {
        const e = String(period[1])
        const dur = durationParts(e)
        len = dur
          ? durationSeconds(dur) * 1000
          : utcOf(e.replace(/Z$/, ''), e.endsWith('Z') ? 'Etc/UTC' : d.tz, zones) - utc
      }
      return { utc, rid: inZone(d, masterTz, zones), len }
    }),
  )
}

export interface IndexSeams {
  /** The recurrence expander; without it a recurring event indexes its first instance, RDATEs and overrides only. */
  readonly expander?: RecurrenceExpander
  /** The JSCalendar form of the VEVENTs, when the caller already has it. */
  readonly events?: readonly JSCalendarEvent[]
}

/**
 * The derived index of one calendar object resource (09 §4): times as UTC ms (floating and DATE values read as
 * UTC), instances and alarms inside `opts.window`.
 */
export function calendarIndex(ical: JCal, opts: IndexOptions, seams: IndexSeams = {}): CalendarIndex {
  const zones = opts.timeZones ?? intlTimeZones
  const window = opts.window
  const comps = ical[2].filter((c) => CALENDAR_COMPONENTS.includes(c[0].toUpperCase() as CalendarComponent))
  const kind = (comps[0]?.[0].toUpperCase() ?? 'VEVENT') as CalendarComponent
  const mine = comps.filter((c) => c[0].toUpperCase() === kind)
  const master = mine.find((c) => !prop(c, 'recurrence-id')) ?? mine[0]
  const overrides = mine.filter((c) => prop(c, 'recurrence-id') !== undefined)
  const masterStart = master ? prop(master, 'dtstart') : undefined
  const masterTz = masterStart ? dateValue(masterStart[3] as JCalValue, masterStart[2], masterStart[1]).tz : undefined
  const ridOf = (c: JCalComponent): string => {
    const r = prop(c, 'recurrence-id') as JCalProperty
    return inZone(dateValue(r[3] as JCalValue, r[2], r[1]), masterTz, zones)
  }
  const span = master ? spanOf(master, kind, zones) : null
  const rules = master ? props(master, 'rrule').map(icalValueText) : []
  const exdates = master ? props(master, 'exdate').flatMap((p) => p.slice(3).map((v) => ({ v, p }))) : []
  const rdates = master && span ? rdateSpans(master, masterTz, span.end - span.start, zones) : []
  const recurring = rules.length > 0 || rdates.length > 0
  const instances: InstanceSpan[] = []
  let end: number | null = span ? span.end : null
  let start: number | null = span ? span.start : null
  const overrideIds = overrides.map(ridOf)
  // once per component: each read scans its properties, and a series has an instance per hour for years
  const freeBusyTypes = new Map<JCalComponent, FreeBusyType>()
  const freeBusy = (c: JCalComponent): FreeBusyType => {
    let type = freeBusyTypes.get(c)
    if (type === undefined) {
      type = freeBusyOf(c, kind)
      freeBusyTypes.set(c, type)
    }
    return type
  }
  // reversed: of two overrides with one recurrence id, the first wins
  const overrideById = new Map(overrides.map((c, i) => [overrideIds[i] as string, c] as const).reverse())
  const placed: { c: JCalComponent; inst: InstanceSpan }[] = []
  const push = (c: JCalComponent, inst: InstanceSpan) => {
    if (!overlaps(inst.start, inst.end, window)) return
    instances.push(inst)
    placed.push({ c, inst })
  }

  if (!recurring) {
    for (const c of mine) {
      const sp = c === master ? span : spanOf(c, kind, zones)
      const own = prop(c, 'recurrence-id') !== undefined
      if (sp)
        push(c, {
          start: sp.start,
          end: sp.end,
          recurrenceId: own ? ridOf(c) : null,
          overridden: own,
          freeBusy: freeBusy(c),
        })
    }
  } else if (master && span) {
    const length = span.end - span.start
    const event =
      kind === 'VEVENT'
        ? seams.events?.find((e) => e.recurrenceId === undefined)
        : kind === 'VTODO' && seams.expander
          ? todoSeries(ical, zones)
          : undefined
    const excluded = new Set(
      exdates.map(({ v, p }) => utcOf(dateValue(v, p[2], p[1]).local, dateValue(v, p[2], p[1]).tz, zones)),
    )
    if (seams.expander && event) {
      for (const inst of seams.expander.expand(event, window, {
        floatingTimeZone: 'Etc/UTC',
        limit: COUNT_LIMIT,
        timeZones: zones,
      })) {
        const o = inst.recurrenceId === null ? undefined : overrideById.get(inst.recurrenceId)
        const patch = inst.recurrenceId === null ? undefined : event.recurrenceOverrides?.[inst.recurrenceId]
        push(o ?? master, {
          start: inst.utcStart,
          end: inst.utcEnd,
          recurrenceId: inst.recurrenceId,
          overridden: o !== undefined || (patch !== undefined && !isExclusion(patch) && Object.keys(patch).length > 0),
          freeBusy: freeBusy(o ?? master),
        })
      }
    } else {
      const firstId = masterStart
        ? inZone(dateValue(masterStart[3] as JCalValue, masterStart[2], masterStart[1]), masterTz, zones)
        : null
      const seeds: { utc: number; rid: string | null; len: number }[] = [{ utc: span.start, rid: firstId, len: length }]
      seeds.push(...rdateSpans(master, masterTz, length, zones))
      for (const seed of seeds) {
        if (excluded.has(seed.utc) || (seed.rid !== null && overrideById.has(seed.rid))) continue
        push(master, {
          start: seed.utc,
          end: seed.utc + seed.len,
          recurrenceId: seed.rid,
          overridden: false,
          freeBusy: freeBusy(master),
        })
      }
      for (const o of overrides) {
        const s = spanOf(o, kind, zones)
        if (s)
          push(o, {
            start: s.start,
            end: s.end,
            recurrenceId: ridOf(o),
            overridden: true,
            freeBusy: freeBusy(o),
          })
      }
    }
    end = lastEnd(master, rdates, span, seams, event, zones)
    for (const o of overrides) {
      const s = spanOf(o, kind, zones)
      if (!s) continue
      start = Math.min(start as number, s.start)
      if (end !== null) end = Math.max(end, s.end)
    }
  }
  instances.sort((a, b) => a.start - b.start)
  const alarms = alarmsOf(placed, window).sort((a, b) => a.at - b.at)

  const attendees = new Set<string>()
  const text = new Set<string>()
  const addText = (v: unknown) => {
    const s = String(v).trim().toLowerCase()
    if (s) text.add(s)
  }
  for (const c of mine) {
    for (const p of c[1]) {
      if (p[0] === 'attendee') {
        attendees.add(String(p[3]).toLowerCase())
        addText(p[3])
        if (p[1].cn !== undefined) addText(p[1].cn)
      } else if (p[0] === 'organizer') {
        addText(p[3])
        if (p[1].cn !== undefined) addText(p[1].cn)
      } else if (p[0] === 'summary' || p[0] === 'description' || p[0] === 'location' || p[0] === 'categories')
        for (const v of p.slice(3)) addText(v)
    }
  }
  const organizer = master ? prop(master, 'organizer') : undefined
  const status = String(master ? (prop(master, 'status')?.[3] ?? '') : '').toUpperCase()
  const recurrence: RecurrenceSummary | null =
    recurring || overrides.length > 0
      ? {
          rules,
          rdates: rdates.length,
          exdates: exdates.length,
          overrides: [...overrideIds, ...rdates.map((r) => r.rid)],
          until: end,
        }
      : null
  return {
    kind: 'calendar',
    uid: String(master ? (prop(master, 'uid')?.[3] ?? '') : ''),
    component: kind,
    floating: span?.floating ?? false,
    start,
    end: end === Number.POSITIVE_INFINITY ? null : end,
    recurrence,
    window,
    instances,
    alarms,
    organizer: organizer ? String(organizer[3]).toLowerCase() : null,
    attendees: [...attendees],
    sequence: Number(master ? (prop(master, 'sequence')?.[3] ?? 0) : 0),
    status: STATUSES.has(status) ? (status as CalendarIndex['status']) : null,
    scheduling: organizer !== undefined,
    text: [...text].join('\n'),
  }
}

/** End of the last instance: UNTIL plus the length (an upper bound), COUNT through the expander; null when unbounded. */
function lastEnd(
  master: JCalComponent,
  rdates: readonly { utc: number; len: number }[],
  span: { start: number; end: number },
  seams: IndexSeams,
  event: JSCalendarEvent | undefined,
  zones: TimeZoneSource,
): number | null {
  let end = span.end
  for (const p of props(master, 'rrule')) {
    const r = p[3] as Record<string, JCalValue>
    if (r.until !== undefined) {
      const u = String(r.until)
      // A floating or DATE UNTIL is read as UTC; a day either side covers every zone.
      end = Math.max(
        end,
        Date.parse(u.length === 10 ? `${u}T00:00:00Z` : u.endsWith('Z') ? u : `${u}Z`) + (span.end - span.start) + DAY,
      )
    } else if (r.count !== undefined && seams.expander && event) {
      const all = { start: span.start, end: 8.64e15 }
      try {
        for (const inst of seams.expander.expand(event, all, {
          floatingTimeZone: 'Etc/UTC',
          limit: COUNT_LIMIT,
          timeZones: zones,
        }))
          end = Math.max(end, inst.utcEnd)
      } catch (err) {
        // A COUNT too large to walk has no known end: unbounded is the safe upper bound.
        if (err instanceof GroupwareError && err.code === 'GW_LIMIT') return null
        throw err
      }
    } else return null
  }
  for (const r of rdates) end = Math.max(end, r.utc + r.len)
  return end
}
