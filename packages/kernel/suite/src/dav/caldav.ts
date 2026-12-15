import {
  alarmReach,
  alarmTriggers,
  busyInstances,
  type BusyType,
  type CalendarComponent,
  type Collection,
  type GroupwareStore,
  GroupwareError,
  icalendarCodec,
  instancesOf,
  isIanaZone,
  type JCalComponent,
  type JCalProperty,
  type ParsedCalendar,
  type RecurrenceExpander,
} from '#groupware'
import {
  expandedOverlaps,
  icalText,
  indexOverlaps,
  limitError,
  propertyTime,
  ridKey,
  seriesOf,
  timeRange,
  zoneOfVtimezone,
} from './calendar-data.ts'
import { CAL, D, DavError, multistatus, propstatResponse, statusResponse } from './http.ts'
import { propstats } from './props.ts'
import type { DavRequest, Resource } from './resource.ts'
import { objectResource, reportProps, scopeCollections, scopeOf } from './reports.ts'
import { textMatch } from './vcard.ts'
import { child, elements, textOf, type XmlElement, x } from './xml.ts'

type Range = { start: number; end: number }

interface FilterCtx {
  /** The zone floating times are read in. */
  readonly zone: string | null
  readonly parsed: ParsedCalendar
  readonly expander: RecurrenceExpander | undefined
  readonly limit: number
}

type CompTest = (comp: JCalComponent, ctx: FilterCtx, depth: number) => boolean

const nameOf = (el: XmlElement) => {
  const name = el.attrs.name
  if (!name) throw new DavError(400)
  return name.toLowerCase()
}

/** RFC 4791 §9.7.3 CALDAV:param-filter. */
function paramFilter(el: XmlElement): (p: JCalProperty) => boolean {
  const name = nameOf(el)
  const notDefined = child(el, CAL('is-not-defined')) !== undefined
  const tm = child(el, CAL('text-match'))
  const test = tm && textMatch(tm, 'i;ascii-casemap')
  return (p) => {
    const raw = p[1][name]
    if (notDefined) return raw === undefined
    if (raw === undefined) return false
    return test === undefined || (typeof raw === 'string' ? [raw] : raw).some((v) => test(v))
  }
}

/** RFC 4791 §9.7.2 CALDAV:prop-filter: some instance of the property passes every test. */
function propFilter(el: XmlElement): (comp: JCalComponent, ctx: FilterCtx) => boolean {
  const name = nameOf(el)
  const notDefined = child(el, CAL('is-not-defined')) !== undefined
  const tr = child(el, CAL('time-range'))
  if (tr && !DATE_PROPS.has(name)) throw invalid()
  const range = tr && filterRange(tr)
  const tm = child(el, CAL('text-match'))
  const text = tm && textMatch(tm, 'i;ascii-casemap')
  const params = elements(el, CAL('param-filter')).map(paramFilter)
  return (comp, ctx) => {
    const props = comp[1].filter((p) => p[0] === name)
    if (notDefined) return props.length === 0
    return props.some((p) => {
      if (range) {
        const t = propertyTime(p, ctx.zone)
        if (t === null || !(t >= range.start && t < range.end)) return false
      }
      if (text && !text(icalText(p))) return false
      return params.every((f) => f(p))
    })
  }
}

/**
 * A component's time-range test (RFC 4791 §9.9) from the object's index: the instances for a top-level component,
 * the alarm triggers for VALARM. Other nested components have no index and pass.
 */
function componentInRange(comp: JCalComponent, range: Range, ctx: FilterCtx, depth: number): boolean {
  const index = ctx.parsed.index
  if (depth === 1) {
    // a master component answers for the instances no override replaces, an override for its own (RFC 4791 §9.9)
    const rid = comp[1].find((p) => p[0] === 'recurrence-id')
    const mine = (r: string | null, overridden: boolean) =>
      index.recurrence === null || (rid ? r === ridKey(String(rid[3])) : !overridden)
    const overrides = new Set<string | null>(index.recurrence?.overrides)
    const hit = indexOverlaps(
      { ...index, instances: index.instances.filter((i) => mine(i.recurrenceId, i.overridden)) },
      range.start,
      range.end,
      ctx.zone,
      ctx.expander !== undefined,
    )
    if (hit !== 'unknown') return hit
    return expandedOverlaps(ctx.parsed, range, ctx.zone, ctx.expander as RecurrenceExpander, ctx.limit, (i) =>
      mine(i.recurrenceId, overrides.has(i.recurrenceId)),
    )
  }
  if (comp[0] === 'valarm') {
    if (index.recurrence !== null && ctx.expander === undefined) return true
    if (!(range.start >= index.window.start && range.end <= index.window.end)) return expandedAlarmInRange(ctx, range)
    return index.alarms.some((a) => a.at >= range.start && a.at < range.end)
  }
  return true
}

/**
 * A VALARM time-range beyond the index window: the triggers of the instances the expander finds around the range, each
 * from the component it comes from, widened by the longest trigger. At the instance limit the object stays a candidate.
 */
function expandedAlarmInRange(ctx: FilterCtx, range: Range): boolean {
  if (ctx.expander === undefined || ctx.parsed.events.length === 0) return true
  const { master, overrides } = seriesOf(ctx.parsed)
  const reach = alarmReach(ctx.parsed.ical)
  try {
    for (const i of instancesOf(
      ctx.parsed,
      { start: range.start - reach, end: range.end + reach },
      ctx.zone,
      ctx.expander,
      ctx.limit,
    )) {
      const source = (i.recurrenceId && overrides.get(ridKey(i.recurrenceId))) || master
      const at = { start: i.utcStart, end: i.utcEnd, recurrenceId: i.recurrenceId }
      if (source && alarmTriggers(source, at).some((a) => a.at >= range.start && a.at < range.end)) return true
    }
    return false
  } catch (err) {
    if (err instanceof GroupwareError && err.code === 'GW_LIMIT') return true
    throw err
  }
}

/** Which components may be nested in which (RFC 5545 §3.6, RFC 7953); x-components anywhere below VCALENDAR. */
const CHILDREN: Readonly<Record<string, readonly string[]>> = {
  '': ['vcalendar'],
  vcalendar: ['vevent', 'vtodo', 'vjournal', 'vfreebusy', 'vtimezone', 'vavailability'],
  vevent: ['valarm'],
  vtodo: ['valarm'],
  vtimezone: ['standard', 'daylight'],
  vavailability: ['available'],
}

/** Components a time-range applies to (RFC 4791 §9.9). */
const TIMED = new Set(['vevent', 'vtodo', 'vjournal', 'vfreebusy', 'valarm', 'vavailability', 'available'])

/** Properties whose values are dates or date-times, the only ones a prop-filter time-range applies to. */
const DATE_PROPS = new Set([
  'dtstart',
  'dtend',
  'due',
  'completed',
  'created',
  'dtstamp',
  'last-modified',
  'recurrence-id',
  'exdate',
  'rdate',
  'trigger',
])

const invalid = () => new DavError(403, CAL('valid-filter'))

/** A time-range of a filter: malformed is CALDAV:valid-filter, one without bounds a 400. */
function filterRange(el: XmlElement): Range {
  if (el.attrs.start === undefined && el.attrs.end === undefined) throw new DavError(400)
  try {
    return timeRange(el)
  } catch {
    throw invalid()
  }
}

/** RFC 4791 §9.7.1 CALDAV:comp-filter, tested against one component of its name; `parent` checks the nesting. */
function compFilter(el: XmlElement, parent = ''): { name: string; notDefined: boolean; test: CompTest } {
  const name = nameOf(el)
  if (!(CHILDREN[parent]?.includes(name) || (parent !== '' && name.startsWith('x-')))) throw invalid()
  const notDefined = child(el, CAL('is-not-defined')) !== undefined
  const tr = child(el, CAL('time-range'))
  if (tr && !TIMED.has(name)) throw invalid()
  const range = tr && filterRange(tr)
  const props = elements(el, CAL('prop-filter')).map(propFilter)
  const comps = elements(el, CAL('comp-filter')).map((c) => compFilter(c, name))
  const test: CompTest = (comp, ctx, depth) => {
    if (range && !componentInRange(comp, range, ctx, depth)) return false
    if (!props.every((p) => p(comp, ctx))) return false
    return comps.every((f) => {
      const subs = comp[2].filter((c) => c[0] === f.name)
      return f.notDefined ? subs.length === 0 : subs.some((c) => f.test(c, ctx, depth + 1))
    })
  }
  return { name, notDefined, test }
}

/** RFC 4791 §9.7 CALDAV:filter: one comp-filter on VCALENDAR. */
export function calendarFilter(el: XmlElement | undefined): (ical: JCalComponent, ctx: FilterCtx) => boolean {
  const top = el && elements(el, CAL('comp-filter'))
  if (top?.length !== 1) throw invalid()
  const f = compFilter(top[0] as XmlElement)
  // every stored object is a VCALENDAR
  return (ical, ctx) => !f.notDefined && f.test(ical, ctx, 0)
}

/** The top-level component and time range a filter names, to narrow the candidates through the store's index. */
function narrowing(filter: XmlElement | undefined): { component?: CalendarComponent; timeRange?: Range } {
  const top = filter && child(filter, CAL('comp-filter'))
  const comp = top && child(top, CAL('comp-filter'))
  if (!comp || comp.attrs.name === undefined || child(comp, CAL('is-not-defined'))) return {}
  const component = comp.attrs.name.toUpperCase() as CalendarComponent
  const tr = child(comp, CAL('time-range'))
  return { component, ...(tr && { timeRange: timeRange(tr) }) }
}

/** The zone a query reads floating times in: CALDAV:timezone-id or CALDAV:timezone (RFC 7809 §5.3), else the calendar's. */
function queryZone(body: XmlElement, collection: Collection): string | null {
  const id = child(body, CAL('timezone-id'))
  if (id) {
    const zone = textOf(id).trim()
    if (!isIanaZone(zone)) throw new DavError(403, CAL('valid-timezone'))
    return zone
  }
  const tz = child(body, CAL('timezone'))
  if (tz) return zoneOfVtimezone(textOf(tz))
  return collection.timeZone
}

/** RFC 4791 §7.8: the calendar object resources matching CALDAV:filter. */
export async function calendarQuery(req: DavRequest, r: Resource, body: XmlElement): Promise<Response> {
  const scope = scopeOf(r)
  const pr = reportProps(body)
  const filterEl = child(body, CAL('filter'))
  const matches = calendarFilter(filterEl)
  const narrow = narrowing(filterEl)
  const store = await req.store(scope.account)
  const fields = { data: pr.fields.data === true, parsed: true }
  const responses: XmlElement[] = []
  let truncated = false
  const limit = req.config.limits.max_results
  scan: for (const collection of await scopeCollections(req, r, scope)) {
    const zone = queryZone(body, collection)
    const pages =
      scope.only === null && narrow.component
        ? // the index narrows by component and (widened for floating times) time range; each hit is re-checked
          store.query(
            {
              kind: 'calendar',
              collections: [collection.id],
              component: narrow.component,
              // without the expander the store's index misses recurrences, so it narrows by component only
              ...(narrow.timeRange && req.expander && { timeRange: widened(narrow.timeRange) }),
            },
            fields,
            req.signal,
          )
        : store.get(collection.id, scope.only === null ? null : [scope.only], fields, req.signal)
    for await (const page of pages)
      for (const o of [...page].sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const parsed = o.parsed as ParsedCalendar
        if (!matches(parsed.ical, { zone, parsed, expander: req.expander, limit: req.config.limits.max_instances }))
          continue
        if (responses.length === limit) {
          truncated = true
          break scan
        }
        const m = objectResource(r, scope, collection, o)
        responses.push(propstatResponse(m.href, await propstats(m, { ...req, floatingZone: zone }, pr.request)))
      }
  }
  if (truncated) responses.push(statusResponse(r.href, 507, x(D('number-of-matches-within-limits'))))
  return multistatus(responses)
}

const FLOATING_SLACK = 14 * 3600_000

/** A range widened by the largest UTC offset, so floating times indexed as UTC are candidates; open bounds stay open. */
const widened = (range: Range) => ({
  start: Number.isFinite(range.start) ? range.start - FLOATING_SLACK : null,
  end: Number.isFinite(range.end) ? range.end + FLOATING_SLACK : null,
})

/** RFC 5545 §3.3.6 durations (`PT1H30M`, `P1D`, `P2W`) in ms; 0 for anything else. */
function durationMs(value: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value)
  if (!m) return 0
  const [, sign, w = 0, d = 0, h = 0, min = 0, s = 0] = m
  return (sign === '-' ? -1 : 1) * ((((+w * 7 + +d) * 24 + +h) * 60 + +min) * 60 + +s) * 1000
}

/** The FREEBUSY periods of a stored VFREEBUSY (RFC 5545 §3.8.2.6), FBTYPE BUSY by default; FREE ones are left out. */
function* freeBusyPeriods(ical: JCalComponent): Generator<[BusyType, number, number]> {
  for (const c of ical[2])
    for (const p of c[0] === 'vfreebusy' ? c[1] : [])
      if (p[0] === 'freebusy') {
        const type = String(p[1].fbtype ?? 'BUSY').toUpperCase()
        if (type === 'FREE') continue
        for (const v of p.slice(3)) {
          const [start, end] = v as [string, string]
          const s = Date.parse(start)
          const e = end.startsWith('P') || end.startsWith('-') ? s + durationMs(end) : Date.parse(end)
          yield [type as BusyType, s, e]
        }
      }
}

const stamp = (t: number) => `${new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')}`

/**
 * RFC 4791 §7.10 free-busy-query: one VFREEBUSY over the busy instances (FBTYPE per instance from the index) in
 * the range, merged per type and clipped to it.
 */
export async function freeBusyQuery(req: DavRequest, r: Resource, body: XmlElement): Promise<Response> {
  const tr = child(body, CAL('time-range'))
  if (!tr) throw new DavError(400)
  const range = timeRange(tr)
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) throw new DavError(400)
  const scope = scopeOf(r)
  const store = await req.store(scope.account)
  // across a home, transparent calendars do not count (RFC 6638 §9.1 schedule-calendar-transp)
  const calendars = (await scopeCollections(req, r, scope)).filter(
    (c) => scope.collection !== null || c.includeInAvailability !== 'none',
  )
  // free/busy without `r`: the view's busy time, which reveals no event
  const busy =
    r.rights !== null && !r.rights.includes('r')
      ? viewBusy(await store.freeBusy(range, req.signal))
      : await busyPeriods(req, store, calendars, range)
  const ical = freeBusyCalendar(null, range, req.now, busy)
  return new Response(icalendarCodec.serialize(ical) as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: { 'content-type': 'text/calendar; charset=utf-8' },
  })
}

export type Busy = Map<BusyType, [number, number][]>

/** `GroupwareView.freeBusy` periods by FBTYPE. */
export function viewBusy(periods: readonly { start: number; end: number; freeBusy: string }[]): Busy {
  const busy: Busy = new Map()
  // the view leaves FREE time out
  for (const p of periods) addBusy(busy, p.freeBusy as BusyType, p.start, p.end)
  return busy
}

function addBusy(busy: Busy, type: BusyType, start: number, end: number): void {
  const list = busy.get(type)
  if (list) list.push([start, end])
  else busy.set(type, [[start, end]])
}

/** The busy periods of `calendars` in `range`, per FBTYPE (RFC 4791 §7.10), without the event `maskUid`. */
export async function busyPeriods(
  req: DavRequest,
  store: GroupwareStore,
  calendars: readonly Collection[],
  range: Range,
  maskUid?: string,
): Promise<Busy> {
  const busy: Busy = new Map()
  const add = (type: BusyType, start: number, end: number) => {
    const s = Math.max(start, range.start)
    const e = Math.min(end, range.end)
    if (e > s) addBusy(busy, type, s, e)
  }
  for (const collection of calendars)
    for await (const page of store.query(
      { kind: 'calendar', collections: [collection.id], timeRange: widened(range) },
      { parsed: true },
      req.signal,
    ))
      for (const o of page) {
        const parsed = o.parsed as ParsedCalendar
        if (parsed.index.uid === maskUid) continue
        if (parsed.index.component === 'VFREEBUSY') {
          for (const [type, s, e] of freeBusyPeriods(parsed.ical)) add(type, s, e)
          continue
        }
        try {
          for (const i of busyInstances(
            parsed,
            range,
            collection.timeZone,
            req.expander,
            req.config.limits.max_instances,
          ))
            add(i.freeBusy, i.start, i.end)
        } catch (err) {
          throw limitError(err)
        }
      }
  return busy
}

/**
 * A VCALENDAR with one VFREEBUSY over `range`: merged periods per FBTYPE. `reply` makes it an RFC 5546 §3.3.3
 * METHOD:REPLY for a scheduling outbox request (UID, ORGANIZER, ATTENDEE).
 */
export function freeBusyCalendar(
  reply: { readonly uid: string; readonly organizer: JCalProperty; readonly attendee: JCalProperty } | null,
  range: Range,
  now: number,
  busy: Busy,
): JCalComponent {
  const props: JCalProperty[] = [
    ['dtstamp', {}, 'date-time', stamp(now)],
    ['dtstart', {}, 'date-time', stamp(range.start)],
    ['dtend', {}, 'date-time', stamp(range.end)],
  ]
  if (reply) props.push(['uid', {}, 'text', reply.uid], reply.organizer, reply.attendee)
  for (const type of ['BUSY', 'BUSY-TENTATIVE', 'BUSY-UNAVAILABLE'] as const) {
    const merged: [number, number][] = []
    for (const [s, e] of (busy.get(type) ?? []).sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1)
      if (last && s <= last[1]) last[1] = Math.max(last[1], e)
      else merged.push([s, e])
    }
    if (merged.length)
      props.push([
        'freebusy',
        { fbtype: type },
        'period',
        ...merged.map(([s, e]) => [stamp(s), stamp(e)]),
      ] as JCalProperty)
  }
  return [
    'vcalendar',
    [
      ['version', {}, 'text', '2.0'],
      ['prodid', {}, 'text', '-//Haraka//DAV//EN'],
      ...(reply ? ([['method', {}, 'text', 'REPLY']] as JCalProperty[]) : []),
    ],
    [['vfreebusy', props, []]],
  ]
}
