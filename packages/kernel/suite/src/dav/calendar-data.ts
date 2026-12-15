import {
  type CalendarIndex,
  type ExpandedInstance,
  GroupwareError,
  icalendarCodec,
  ianaZoneFor,
  instancesOf,
  intlTimeZones,
  type JCalComponent,
  type JCalProperty,
  type JCalValue,
  overlaps,
  type ParsedCalendar,
  type RecurrenceExpander,
  type StoredObject,
  vtimezone,
  zoneOffset,
} from '#groupware'
import { CAL, DavError } from './http.ts'
import type { LiveProperty } from './props.ts'
import type { DavRequest } from './resource.ts'
import { child, elements, type XmlElement, x } from './xml.ts'

const decoder = new TextDecoder()
export const JCAL_TYPE = 'application/calendar+json'

/** RFC 4791 §9.9 time-range attributes: UTC date-times `YYYYMMDDThhmmssZ`. A missing bound is open. */
export function timeRange(el: XmlElement): { start: number; end: number } {
  const parse = (v: string | undefined, open: number) => {
    if (v === undefined) return open
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v)
    if (!m) throw new DavError(400)
    return Date.UTC(
      +(m[1] as string),
      +(m[2] as string) - 1,
      +(m[3] as string),
      +(m[4] as string),
      +(m[5] as string),
      +(m[6] as string),
    )
  }
  if (el.attrs.start === undefined && el.attrs.end === undefined) throw new DavError(400)
  const start = parse(el.attrs.start, Number.NEGATIVE_INFINITY)
  const end = parse(el.attrs.end, Number.POSITIVE_INFINITY)
  if (end <= start) throw new DavError(400)
  return { start, end }
}

/**
 * Whether an object's instances overlap `[start, end)`, from its index: the instance spans inside the index
 * window, the overall span of a non-recurring object outside it. Without the expander a recurring object is a candidate
 * from its first start to its UNTIL; with it, a recurring object the window does not cover is `unknown` and the caller
 * expands it.
 */
export function indexOverlaps(
  index: CalendarIndex,
  start: number,
  end: number,
  zone: string | null,
  expanded: boolean,
): boolean | 'unknown' {
  const local = (t: number) => (index.floating && Number.isFinite(t) ? t + zoneOffset(zone, t) : t)
  const s = local(start)
  const e = local(end)
  if (index.start === null) return true
  // without the expander a recurring object's index holds its first instance, RDATEs and overrides only
  if (index.recurrence !== null && !expanded)
    return e > index.start && (index.recurrence.until === null || s < index.recurrence.until)
  if (s >= index.window.start && e <= index.window.end)
    return index.instances.some((i) => overlaps(i.start, i.end, s, e))
  if (index.recurrence === null) return overlaps(index.start, index.end ?? Number.POSITIVE_INFINITY, s, e)
  return 'unknown'
}

/** An expansion past `max_instances` (GW_LIMIT) as 403 CALDAV:max-instances; anything else unchanged. */
export function limitError(err: unknown): unknown {
  return err instanceof GroupwareError && err.code === 'GW_LIMIT' ? new DavError(403, CAL('max-instances')) : err
}

/** Whether any instance `counts` overlaps; at the instance limit the object stays a candidate. */
export function expandedOverlaps(
  parsed: ParsedCalendar,
  range: { start: number; end: number },
  zone: string | null,
  expander: RecurrenceExpander,
  limit: number,
  counts: (i: ExpandedInstance) => boolean,
): boolean {
  if (parsed.events.length === 0) return true
  try {
    for (const i of instancesOf(parsed, range, zone, expander, limit)) if (counts(i)) return true
    return false
  } catch (err) {
    if (err instanceof GroupwareError && err.code === 'GW_LIMIT') return true
    throw err
  }
}

/** The UTC instant of a DATE or DATE-TIME property value (TZID by IANA name, floating in `zone`). */
export function propertyTime(p: JCalProperty, zone: string | null): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(Z)?)?$/.exec(String(p[3]))
  if (!m) return null
  const local = `${m[1]}T${m[2] ?? '00:00:00'}`
  const asUtc = Date.parse(`${local}Z`)
  if (m[3]) return asUtc
  const tzid = p[1].tzid
  const iana = typeof tzid === 'string' ? ianaZoneFor(tzid) : zone
  // a zone ianaZoneFor or the request accepted always converts
  return iana === null ? asUtc : (intlTimeZones.toUtc(iana, local) as number)
}

/** The text a CALDAV:text-match compares: values joined by `,`, structured parts by `;`. */
export function icalText(p: JCalProperty): string {
  const one = (v: JCalValue): string => {
    if (Array.isArray(v)) return v.map(one).join(';')
    if (v !== null && typeof v === 'object') return Object.values(v).map(one).join(';')
    return v === null ? '' : String(v)
  }
  return p
    .slice(3)
    .map((v) => one(v as JCalValue))
    .join(',')
}

/** The calendar-data a request asks for (RFC 4791 §9.6): 403 for a type this server cannot write. */
export function checkCalendarData(el: XmlElement): void {
  const type = el.attrs['content-type'] ?? 'text/calendar'
  const version = el.attrs.version ?? '2.0'
  if ((type !== 'text/calendar' && type !== JCAL_TYPE) || version !== '2.0')
    throw new DavError(403, CAL('supported-calendar-data'))
  for (const e of [
    child(el, CAL('expand')),
    child(el, CAL('limit-recurrence-set')),
    child(el, CAL('limit-freebusy-set')),
  ])
    if (e) timeRange(e)
}

/** RFC 4791 §9.6.1 CALDAV:comp: the properties and subcomponents a client asked for. */
function selectComponent(comp: JCalComponent, sel: XmlElement): JCalComponent {
  // an empty CALDAV:comp asks for the whole component, as RFC 4791 §7.8.3's examples read it
  if (elements(sel).length === 0) return comp
  // an empty CALDAV:comp asks for the whole component, as RFC 4791 §7.8.3's examples read it
  if (elements(sel).length === 0) return comp
  const allprop = child(sel, CAL('allprop')) !== undefined
  const wanted = new Map(
    elements(sel, CAL('prop')).map((p) => [(p.attrs.name ?? '').toLowerCase(), p.attrs.novalue === 'yes']),
  )
  const props = allprop
    ? comp[1]
    : comp[1]
        .filter((p) => wanted.has(p[0]))
        .map((p) => (wanted.get(p[0]) ? ([p[0], p[1], p[2], ''] as JCalProperty) : p))
  const allcomp = child(sel, CAL('allcomp')) !== undefined
  const subs = elements(sel, CAL('comp'))
  const comps = allcomp
    ? comp[2]
    : comp[2].flatMap((c) => {
        const s = subs.find((x) => (x.attrs.name ?? '').toLowerCase() === c[0])
        return s ? [selectComponent(c, s)] : []
      })
  return [comp[0], props, comps]
}

/** RFC 7809 §3.2 `CalDAV-Timezones: T`: VTIMEZONE components for every TZID the data names but does not define. */
export function withTimeZones(ical: JCalComponent, span: { start: number; end: number }): JCalComponent {
  const defined = new Set(
    ical[2].filter((c) => c[0] === 'vtimezone').map((c) => c[1].find((p) => p[0] === 'tzid')?.[3] as string),
  )
  const named = new Set<string>()
  const walk = (c: JCalComponent) => {
    for (const p of c[1]) if (typeof p[1].tzid === 'string') named.add(p[1].tzid)
    for (const s of c[2]) walk(s)
  }
  walk(ical)
  const added: JCalComponent[] = []
  for (const tzid of named) {
    const iana = defined.has(tzid) ? null : ianaZoneFor(tzid)
    if (iana) added.push(vtimezone(iana, span.start, span.end))
  }
  return added.length ? [ical[0], ical[1], [...added, ...ical[2]]] : ical
}

const stampUtc = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
const dateOf = (t: number) => new Date(t).toISOString().slice(0, 10)
const RULES = new Set(['rrule', 'rdate', 'exdate', 'exrule', 'recurrence-id', 'dtstart', 'dtend', 'duration'])

/** A RECURRENCE-ID or JSCalendar recurrence id as `YYYY-MM-DDThh:mm:ss`. */
export const ridKey = (value: string) => (value.length === 10 ? `${value}T00:00:00` : value.slice(0, 19))

/** The master component of an object's component type and its overrides by RECURRENCE-ID (`ridKey`). */
export function seriesOf(parsed: ParsedCalendar): {
  master: JCalComponent | undefined
  overrides: Map<string, JCalComponent>
} {
  const name = parsed.index.component.toLowerCase()
  const comps = parsed.ical[2].filter((c) => c[0] === name)
  const master = comps.find((c) => !c[1].some((p) => p[0] === 'recurrence-id')) ?? comps[0]
  const overrides = new Map<string, JCalComponent>()
  for (const c of comps) {
    const rid = c[1].find((p) => p[0] === 'recurrence-id')
    if (rid) overrides.set(ridKey(String(rid[3])), c)
  }
  return { master, overrides }
}

/**
 * RFC 4791 §9.6.5 CALDAV:expand: each instance in the range as its own component, in UTC, with a RECURRENCE-ID when the
 * object recurs and without recurrence properties. VTODO and VJOURNAL (no JSCalendar view) come back unexpanded.
 */
function expandCalendar(
  req: DavRequest,
  parsed: ParsedCalendar,
  range: { start: number; end: number },
  zone: string | null,
): JCalComponent {
  const ical = parsed.ical
  if (parsed.events.length === 0 || req.expander === undefined) return ical
  const { master: found, overrides } = seriesOf(parsed)
  const master = found as JCalComponent
  const recurring = parsed.index.recurrence !== null
  const start = master[1].find((p) => p[0] === 'dtstart')
  const allDay = start?.[2] === 'date'
  const out: JCalComponent[] = []
  try {
    for (const i of instancesOf(parsed, range, zone, req.expander, req.config.limits.max_instances)) {
      const source = (i.recurrenceId && overrides.get(ridKey(i.recurrenceId))) || master
      const duration = source[1].find((p) => p[0] === 'duration')
      const props: JCalProperty[] = allDay
        ? [
            ['dtstart', {}, 'date', i.event.start.slice(0, 10)],
            [
              'dtend',
              {},
              'date',
              dateOf(Date.parse(`${i.event.start.slice(0, 10)}T00:00:00Z`) + (i.utcEnd - i.utcStart)),
            ],
          ]
        : [
            ['dtstart', {}, 'date-time', stampUtc(i.utcStart)],
            duration ?? ['dtend', {}, 'date-time', stampUtc(i.utcEnd)],
          ]
      // RFC 4791 §7.8.3's example: the instance at the master's own DTSTART carries no RECURRENCE-ID
      const first = source === master && i.recurrenceId === ridKey(String(start?.[3]))
      if (recurring && i.recurrenceId && !first) {
        const original =
          start &&
          propertyTime(
            [start[0], start[1], start[2], `${i.recurrenceId}${String(start[3]).endsWith('Z') ? 'Z' : ''}`],
            zone,
          )
        props.push(
          allDay
            ? ['recurrence-id', {}, 'date', i.recurrenceId.slice(0, 10)]
            : ['recurrence-id', {}, 'date-time', stampUtc(original ?? i.utcStart)],
        )
      }
      out.push([source[0], [...props, ...source[1].filter((p) => !RULES.has(p[0]))], source[2]])
    }
  } catch (err) {
    throw limitError(err)
  }
  return [ical[0], ical[1], out]
}

/**
 * RFC 4791 §9.6.6 CALDAV:limit-recurrence-set: the master and the overrides whose RECURRENCE-ID or start is in the
 * range; §9.6.7 CALDAV:limit-freebusy-set: the FREEBUSY periods overlapping it.
 */
function limitCalendar(
  ical: JCalComponent,
  recurrence: XmlElement | undefined,
  freebusy: XmlElement | undefined,
  zone: string | null,
): JCalComponent {
  const rr = recurrence && timeRange(recurrence)
  const fb = freebusy && timeRange(freebusy)
  const inRange = (r: { start: number; end: number }, p: JCalProperty | undefined) => {
    const t = p && propertyTime(p, zone)
    return t !== undefined && t !== null && t >= r.start && t < r.end
  }
  const comps = ical[2].flatMap((c): JCalComponent[] => {
    const rid = c[1].find((p) => p[0] === 'recurrence-id')
    if (
      rr &&
      rid &&
      !inRange(rr, rid) &&
      !inRange(
        rr,
        c[1].find((p) => p[0] === 'dtstart'),
      )
    )
      return []
    if (fb && c[0] === 'vfreebusy') {
      const props = c[1].flatMap((p): JCalProperty[] => {
        if (p[0] !== 'freebusy') return [p]
        const periods = p.slice(3).filter((v) => {
          const [s, e] = v as [string, string]
          return Date.parse(s) < fb.end && Date.parse(e) > fb.start
        })
        return periods.length ? [[p[0], p[1], p[2], ...periods] as JCalProperty] : []
      })
      return [[c[0], props, c[2]]]
    }
    return [c]
  })
  return [ical[0], ical[1], comps]
}

/**
 * The calendar data of an object as asked: the stored bytes unless expansion, limits, a selection, jCal or added time
 * zones need a new one. `zone` reads floating times (the calendar's time zone).
 */
export function calendarBytes(
  req: DavRequest,
  o: StoredObject,
  requested: XmlElement | null,
  zone: string | null = null,
): { text: string; type: string; stored: boolean } {
  const data = o.data as Uint8Array
  const parsed = o.parsed as ParsedCalendar | undefined
  const sel = requested && child(requested, CAL('comp'))
  const expand = requested && child(requested, CAL('expand'))
  const recurrence = (requested && child(requested, CAL('limit-recurrence-set'))) ?? undefined
  const freebusy = (requested && child(requested, CAL('limit-freebusy-set'))) ?? undefined
  const json = requested?.attrs['content-type'] === JCAL_TYPE
  const zones = req.request.headers.get('caldav-timezones')?.trim().toUpperCase() === 'T'
  if ((!sel && !json && !zones && !expand && !recurrence && !freebusy) || parsed === undefined)
    return { text: decoder.decode(data), type: o.contentType, stored: true }
  let ical = parsed.ical
  if (expand) ical = expandCalendar(req, parsed, timeRange(expand), zone)
  else if (recurrence || freebusy) ical = limitCalendar(ical, recurrence, freebusy, zone)
  if (zones && !expand)
    ical = withTimeZones(ical, {
      start: parsed.index.start ?? parsed.index.window.start,
      end: parsed.index.end ?? parsed.index.window.end,
    })
  if (sel) ical = selectComponent(ical, sel)
  if (json) return { text: JSON.stringify(ical), type: JCAL_TYPE, stored: false }
  return { text: decoder.decode(icalendarCodec.serialize(ical)), type: 'text/calendar; charset=utf-8', stored: false }
}

/** RFC 4791 §9.6 CALDAV:calendar-data in a REPORT's DAV:prop. */
export const calendarDataProperty: LiveProperty = {
  name: CAL('calendar-data'),
  applies: (r) => r.type === 'calendar-object',
  needs: { data: true, parsed: true },
  value(r, req, requested) {
    checkCalendarData(requested)
    const zone = req.floatingZone !== undefined ? req.floatingZone : (r.collection?.timeZone ?? null)
    return [calendarBytes(req, r.object as StoredObject, requested, zone).text]
  },
}

/** The IANA zone a CALDAV:timezone property's VCALENDAR/VTIMEZONE text names; 403 valid-calendar-data otherwise. */
export function zoneOfVtimezone(text: string): string {
  let tzid: unknown
  try {
    const ical = icalendarCodec.parse(new TextEncoder().encode(text))
    // RFC 4791 §5.2.2: a valid VCALENDAR (RFC 5545 §3.6 VERSION and PRODID) with exactly one VTIMEZONE
    const valid = ['version', 'prodid'].every((n) => ical[1].some((p) => p[0] === n))
    if (valid && ical[2].length === 1 && ical[2][0]?.[0] === 'vtimezone')
      tzid = ical[2][0][1].find((p) => p[0] === 'tzid')?.[3]
  } catch {
    throw new DavError(403, CAL('valid-calendar-data'))
  }
  const zone = typeof tzid === 'string' ? ianaZoneFor(tzid) : null
  if (zone === null) throw new DavError(403, CAL('valid-calendar-data'))
  return zone
}

/** GET of a calendar object: `Accept: application/calendar+json` gives jCal (RFC 7265); CalDAV-Timezones applies. */
export function getCalendarObject(req: DavRequest, o: StoredObject): { body: Uint8Array; contentType: string } {
  const json = req.request.headers.get('accept')?.includes(JCAL_TYPE) === true
  const { text, type, stored } = calendarBytes(
    req,
    o,
    json ? x(CAL('calendar-data'), { 'content-type': JCAL_TYPE }) : null,
  )
  return { body: stored ? (o.data as Uint8Array) : new TextEncoder().encode(text), contentType: type }
}
