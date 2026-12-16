import { Address } from '@haraka/email-address'
import type { TimeZoneSource } from '../codec.ts'
import type { JCal, JCalComponent, JCalParameters, JCalProperty, JCalValue } from '../content-line.ts'
import type {
  Alert,
  ICalComponent,
  ICalProperty,
  JSCalendarEvent,
  Link,
  Location,
  NDay,
  PatchObject,
  RecurrenceRule,
  Relation,
  VirtualLocation,
  Weekday,
} from '../jscalendar.ts'
import { icalValueText } from './icalendar.ts'
import { pointer, setIfAbsent, setOwn } from './patch.ts'
import { formatDuration, uuidV5 } from './time.ts'
import { ianaZoneFor, intlTimeZones, localMs, toLocal } from './timezones.ts'

/** draft-ietf-calext-jscalendar-icalendar §2.1.4: the namespace of generated keys. */
export const JSCALENDAR_NS = '7f1e1965-ae73-4454-b088-232c90730ce2'

type Obj = Record<string, unknown>

export const param = (p: JCalParameters, name: string): string | undefined => {
  const v = p[name]
  return v === undefined ? undefined : Array.isArray(v) ? (v as string[]).join(',') : (v as string)
}
export const paramList = (p: JCalParameters, name: string): string[] => {
  const v = p[name]
  return v === undefined ? [] : Array.isArray(v) ? [...(v as string[])] : [v as string]
}
const without = (p: JCalParameters, names: readonly string[]): Record<string, string | readonly string[]> => {
  const out: Record<string, string | readonly string[]> = {}
  for (const [k, v] of Object.entries(p)) if (!names.includes(k)) out[k] = v
  return out
}
const set = (values: readonly string[]): Record<string, true> =>
  Object.fromEntries(values.map((v) => [v, true as const]))

/** A DATE or DATE-TIME property value in JSCalendar terms (§2.1.5, §2.1.6). */
export interface DateValue {
  readonly local: string
  /** IANA name, `Etc/UTC`, or the TZID as written when no IANA zone fits; undefined for floating and DATE. */
  readonly tz: string | undefined
  readonly isDate: boolean
}

export function dateValue(value: JCalValue, type: string, params: JCalParameters): DateValue {
  const v = String(value)
  if (type === 'date') return { local: `${v}T00:00:00`, tz: undefined, isDate: true }
  if (v.endsWith('Z')) return { local: v.slice(0, -1), tz: 'Etc/UTC', isDate: false }
  const tzid = param(params, 'tzid')
  return { local: v, tz: tzid === undefined ? undefined : (ianaZoneFor(tzid) ?? tzid), isDate: false }
}

const isUtc = (tz: string | undefined) => tz === 'Etc/UTC' || tz === 'UTC'

/** UTC ms of a local time in `tz`; floating and unknown zones are read as UTC. */
export function utcOf(local: string, tz: string | undefined, zones: TimeZoneSource): number {
  if (tz === undefined || isUtc(tz)) return localMs(local)
  return zones.toUtc(tz, local) ?? localMs(local)
}

/** The same instant as local time in `target`; floating values stay as written. */
export function inZone(d: DateValue, target: string | undefined, zones: TimeZoneSource): string {
  if (d.tz === target || d.tz === undefined || target === undefined) return d.local
  const utc = utcOf(d.local, d.tz, zones)
  const off = isUtc(target) ? 0 : (zones.offset(target, utc) ?? 0)
  return toLocal(utc + off)
}

const PARTSTAT: Readonly<Record<string, string>> = {
  'NEEDS-ACTION': 'needs-action',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  TENTATIVE: 'tentative',
  DELEGATED: 'delegated',
}
const ROLE: Readonly<Record<string, string>> = {
  CHAIR: 'chair',
  'REQ-PARTICIPANT': 'required',
  'OPT-PARTICIPANT': 'optional',
  'NON-PARTICIPANT': 'informational',
}
const CUTYPE: Readonly<Record<string, string>> = {
  INDIVIDUAL: 'individual',
  GROUP: 'group',
  RESOURCE: 'resource',
  ROOM: 'location',
}
const CLASS: Readonly<Record<string, string>> = { PUBLIC: 'public', PRIVATE: 'private', CONFIDENTIAL: 'secret' }
const LINK_REL: Readonly<Record<string, string>> = { attach: 'enclosure', image: 'icon', url: 'describedby' }

/** `s` is exactly one RFC 5321 mailbox (`user@domain`, no angle brackets). */
const isMailbox = (s: string): boolean => {
  try {
    return new Address(s).address === s
  } catch {
    return false
  }
}

/** RFC 6068 mailto with one addr-spec and no headers → the decoded address (§2.3.4); null otherwise. */
export function mailtoAddress(uri: string): string | null {
  const m = /^mailto:([^?,]+)$/i.exec(uri)
  if (!m) return null
  try {
    const addr = decodeURIComponent(m[1] as string)
    return isMailbox(addr) ? addr : null
  } catch {
    return null
  }
}

/** Collects the parts of the `iCalendar` property (§5.1) of one JSCalendar object. */
class IcalCollector {
  readonly properties: JCalProperty[] = []
  readonly components: JCalComponent[] = []
  readonly converted: Record<string, ICalProperty> = {}
  readonly name: string

  constructor(name: string) {
    this.name = name
  }

  keep(prop: JCalProperty): void {
    this.properties.push(prop)
  }

  /** Records the parameters a converted property had beyond `used`, and its name or value type when they matter. */
  converted_(path: string, prop: JCalProperty, used: readonly string[], always = false, valueType?: string): void {
    const rest = without(prop[1], used)
    if (!always && Object.keys(rest).length === 0 && valueType === undefined) return
    this.converted[path] = {
      '@type': 'ICalProperty',
      name: prop[0],
      ...(valueType ? { valueType } : {}),
      ...(Object.keys(rest).length > 0 ? { parameters: rest } : {}),
    }
  }

  build(): ICalComponent | undefined {
    if (this.properties.length + this.components.length + Object.keys(this.converted).length === 0) return undefined
    return {
      '@type': 'ICalComponent',
      name: this.name,
      ...(Object.keys(this.converted).length > 0 ? { convertedProperties: this.converted } : {}),
      ...(this.properties.length > 0 ? { properties: this.properties } : {}),
      ...(this.components.length > 0 ? { components: this.components } : {}),
    }
  }
}

const uuidKey = (prop: JCalProperty): string => param(prop[1], 'jsid') ?? uuidV5(JSCALENDAR_NS, icalValueText(prop))

const textOf = (prop: JCalProperty): string => String(prop[3])

function convertLink(prop: JCalProperty, ical: IcalCollector, pathPrefix: string): [string, Link] | null {
  const [name, params, type] = prop
  if (name === 'link' && type !== 'uri') return null
  const id = uuidKey(prop)
  const fmttype = param(params, 'fmttype')
  let href = textOf(prop)
  if (type === 'binary') href = `data:${fmttype ?? ''};base64,${href}`
  const link: Obj = { '@type': 'Link', href }
  const used = ['jsid', 'fmttype']
  if (fmttype) link.contentType = fmttype
  const rel = name === 'link' ? param(params, 'linkrel') : LINK_REL[name]
  if (rel) link.rel = rel
  if (name === 'link') used.push('linkrel')
  const title = param(params, name === 'link' ? 'label' : 'filename')
  if (title !== undefined && name !== 'url') {
    link.title = title
    used.push(name === 'link' ? 'label' : 'filename')
  }
  const size = param(params, 'size')
  if (size !== undefined && /^\d+$/.test(size) && name !== 'url' && name !== 'link') {
    link.size = Number(size)
    used.push('size')
  }
  if (name === 'image' && params.display !== undefined) {
    link.display = set(paramList(params, 'display').map((d) => d.toLowerCase()))
    used.push('display')
  }
  ical.converted_(
    `${pathPrefix}links/${id}`,
    prop,
    used,
    name === 'link' && rel === undefined,
    type === 'binary' ? 'binary' : undefined,
  )
  return [id, link as unknown as Link]
}

function convertRecur(
  v: { readonly [part: string]: JCalValue },
  startTz: string | undefined,
  zones: TimeZoneSource,
): RecurrenceRule | null {
  const rule: Obj = { '@type': 'RecurrenceRule' }
  const nums = (x: JCalValue): number[] => (Array.isArray(x) ? x.map(Number) : [Number(x)])
  for (const [k, raw] of Object.entries(v)) {
    switch (k) {
      case 'freq':
        rule.frequency = String(raw).toLowerCase()
        break
      case 'interval':
        rule.interval = Number(raw)
        break
      case 'count':
        rule.count = Number(raw)
        break
      case 'until': {
        const u = String(raw)
        rule.until = u.length === 10 ? `${u}T00:00:00` : inZone(dateValue(u, 'date-time', {}), startTz, zones)
        break
      }
      case 'wkst':
        rule.firstDayOfWeek = String(raw).toLowerCase()
        break
      case 'rscale':
      case 'skip':
        rule[k] = String(raw).toLowerCase()
        break
      case 'byday':
        rule.byDay = (Array.isArray(raw) ? raw : [raw]).map((d) => {
          const s = String(d)
          const n = s.slice(0, -2)
          const nday: Obj = { '@type': 'NDay', day: s.slice(-2).toLowerCase() as Weekday }
          if (n !== '') nday.nthOfPeriod = Number(n)
          return nday as unknown as NDay
        })
        break
      case 'bymonth':
        rule.byMonth = (Array.isArray(raw) ? raw : [raw]).map(String)
        break
      case 'bymonthday':
      case 'byyearday':
      case 'byweekno':
      case 'byhour':
      case 'byminute':
      case 'bysecond':
      case 'bysetpos': {
        const key = {
          bymonthday: 'byMonthDay',
          byyearday: 'byYearDay',
          byweekno: 'byWeekNo',
          byhour: 'byHour',
          byminute: 'byMinute',
          bysecond: 'bySecond',
          bysetpos: 'bySetPosition',
        }[k]
        rule[key] = nums(raw)
        break
      }
      default:
        return null
    }
  }
  return rule as unknown as RecurrenceRule
}

interface EventParts {
  readonly event: Obj
  readonly comp: JCalComponent
}

/** One VEVENT → one Event (draft-ietf-calext-jscalendar-icalendar §2.2.3), without its overrides. */
function convertEvent(comp: JCalComponent, ctx: Ctx): EventParts {
  const [, props, subs] = comp
  const ev: Obj = { '@type': 'Event' }
  const ical = new IcalCollector('vevent')
  const has = (n: string) => props.some((p) => p[0] === n)
  const dtstart = props.find((p) => p[0] === 'dtstart')
  const start = dtstart ? dateValue(dtstart[3] as JCalValue, dtstart[2], dtstart[1]) : undefined
  const participants: Record<string, Obj> = {}
  const byAddress = new Map<string, string>()
  const locations: Record<string, Obj> = {}
  const links: Record<string, Link> = {}
  const virtual: Record<string, VirtualLocation> = {}
  const keywords: string[] = []
  const categories: string[] = []
  const relatedTo: Record<string, Relation> = {}
  const overrides: Record<string, PatchObject> = {}
  const jsprops: [string, unknown][] = []
  const attendees = new Set<string>()
  let haveRule = false
  let haveDescription = false
  let haveLocation: string | null = null
  let geo: JCalProperty | null = null
  let derivedLocation: string | null = null
  const ownerAttendee = props.some((p) => p[0] === 'attendee' && param(p[1], 'owner')?.toUpperCase() === 'TRUE')
  const styled = props.some(
    (p) => p[0] === 'styled-description' && param(p[1], 'derived')?.toUpperCase() !== 'TRUE' && styledConverts(p),
  )

  const participantFor = (address: string, key: string): Obj => {
    const known = byAddress.get(address.toLowerCase())
    if (known) return participants[known] as Obj
    byAddress.set(address.toLowerCase(), key)
    const p: Obj = { '@type': 'Participant', calendarAddress: address }
    setOwn(participants, key, p)
    return p
  }

  for (const prop of props) {
    const [name, params, type] = prop
    const value = prop[3] as JCalValue
    switch (name) {
      case 'uid':
        ev.uid = String(value)
        break
      case 'dtstamp':
        if (type === 'date-time' && String(value).endsWith('Z')) ev.updated = String(value)
        else ical.keep(prop)
        break
      case 'last-modified':
        if (!has('dtstamp') && type === 'date-time' && String(value).endsWith('Z')) ev.updated = String(value)
        else if (ctx.method) ical.keep(prop)
        break
      case 'created':
        if (type === 'date-time' && String(value).endsWith('Z')) ev.created = String(value)
        else ical.keep(prop)
        break
      case 'sequence':
        if (type === 'integer') ev.sequence = Number(value)
        else ical.keep(prop)
        break
      case 'priority':
        if (type === 'integer') ev.priority = Number(value)
        else ical.keep(prop)
        break
      case 'summary':
        ev.title = String(value)
        if (params.language !== undefined) ev.locale = param(params, 'language')
        ical.converted_('title', prop, ['language'])
        break
      case 'description':
        if ((param(params, 'derived')?.toUpperCase() === 'TRUE' && styled) || haveDescription) ical.keep(prop)
        else {
          ev.description = String(value)
          haveDescription = true
          ical.converted_('description', prop, [])
        }
        break
      case 'styled-description':
        if (
          styledConverts(prop) &&
          !haveDescription &&
          (param(params, 'derived')?.toUpperCase() !== 'TRUE' || !has('description'))
        ) {
          ev.description = String(value)
          ev.descriptionContentType = param(params, 'fmttype') ?? 'text/plain'
          haveDescription = true
          ical.converted_('description', prop, ['fmttype'], true)
        } else ical.keep(prop)
        break
      case 'dtstart':
        if (start) {
          ev.start = start.local
          if (start.tz !== undefined) ev.timeZone = start.tz
          if (start.isDate) ev.showWithoutTime = true
          ical.converted_('start', prop, ['tzid'])
        }
        break
      case 'dtend': {
        const end = dateValue(value, type, params)
        if (!start) {
          ical.keep(prop)
          break
        }
        if (end.isDate && start.isDate) {
          const days = Math.max(0, Math.round((localMs(end.local) - localMs(start.local)) / 86400_000))
          ev.duration = formatDuration(days, 0)
        } else {
          const secs = Math.max(
            0,
            (utcOf(end.local, end.tz, ctx.zones) - utcOf(start.local, start.tz, ctx.zones)) / 1000,
          )
          ev.duration = formatDuration(0, Math.round(secs))
        }
        if (end.tz !== start.tz && end.tz !== undefined) {
          ev.endTimeZone = end.tz
          ical.converted_('duration', prop, ['tzid'])
        } else ical.converted_('duration', prop, ['tzid'], true)
        break
      }
      case 'duration':
        ev.duration = String(value)
        ical.converted_('duration', prop, [])
        break
      case 'rrule':
        if (!haveRule && type === 'recur') {
          const rule = convertRecur(value as { readonly [part: string]: JCalValue }, start?.tz, ctx.zones)
          if (rule) {
            ev.recurrenceRule = rule
            haveRule = true
            ical.converted_('recurrenceRule', prop, [])
            break
          }
        }
        ical.keep(prop)
        break
      case 'exdate':
      case 'rdate':
        for (const v of prop.slice(3)) {
          const startValue = type === 'period' ? (v as JCalValue[])[0] : v
          const d = dateValue(startValue as JCalValue, type === 'period' ? 'date-time' : type, params)
          const id = inZone(d, start?.tz, ctx.zones)
          if (name === 'exdate') overrides[id] = { excluded: true }
          else {
            const end = type === 'period' ? String((v as JCalValue[])[1]) : null
            overrides[id] =
              end === null
                ? {}
                : {
                    duration: end.startsWith('P')
                      ? end
                      : formatDuration(
                          0,
                          Math.max(
                            0,
                            (utcOf(end.replace(/Z$/, ''), end.endsWith('Z') ? 'Etc/UTC' : d.tz, ctx.zones) -
                              utcOf(d.local, d.tz, ctx.zones)) /
                              1000,
                          ),
                        ),
                  }
            ical.converted_(`recurrenceOverrides/${id}`, prop, ['tzid'], true, type === 'period' ? 'period' : undefined)
          }
        }
        break
      case 'recurrence-id': {
        const d = dateValue(value, type, params)
        ev.recurrenceId = d.local
        if (d.tz !== undefined) ev.recurrenceIdTimeZone = d.tz
        ical.converted_('recurrenceId', prop, ['tzid'])
        break
      }
      case 'organizer': {
        const address = String(value)
        ev.organizerCalendarAddress = address
        const sentBy = param(params, 'sent-by')
        const sentByAddr = sentBy === undefined ? null : mailtoAddress(sentBy)
        if (sentByAddr) ev.sentBy = sentByAddr
        const used = ['jsid']
        if (params.cn !== undefined || params.email !== undefined || sentByAddr || !ownerAttendee) {
          const p = participantFor(address, param(params, 'jsid') ?? uuidV5(JSCALENDAR_NS, address))
          p.isOwner = true
          if (params.cn !== undefined) p.name = param(params, 'cn')
          if (params.email !== undefined) p.email = param(params, 'email')
          if (sentByAddr) p.sentBy = sentByAddr
          used.push('cn', 'email')
        }
        if (sentByAddr) used.push('sent-by')
        ical.converted_('organizerCalendarAddress', prop, used)
        break
      }
      case 'attendee': {
        const address = String(value)
        const key = param(params, 'jsid') ?? uuidV5(JSCALENDAR_NS, address)
        const p = participantFor(address, key)
        const id = byAddress.get(address.toLowerCase()) as string
        const used = convertAttendeeParams(params, p)
        ical.converted_(`participants/${id}`, prop, used)
        attendees.add(address.toLowerCase())
        break
      }
      case 'categories':
        if (Object.keys(params).length === 0) keywords.push(...prop.slice(3).map(String))
        else ical.keep(prop)
        break
      case 'concept':
        if (Object.keys(params).length === 0) categories.push(String(value))
        else ical.keep(prop)
        break
      case 'class': {
        const v = String(value).toUpperCase()
        ev.privacy = CLASS[v] ?? 'private'
        if (CLASS[v] === undefined) ical.keep(prop)
        else ical.converted_('privacy', prop, [])
        break
      }
      case 'color':
        ev.color = String(value)
        ical.converted_('color', prop, [])
        break
      case 'status':
        ev.status = String(value).toLowerCase()
        ical.converted_('status', prop, [])
        break
      case 'transp': {
        const v = String(value).toUpperCase()
        if (v === 'OPAQUE' || v === 'TRANSPARENT') {
          ev.freeBusyStatus = v === 'OPAQUE' ? 'busy' : 'free'
          ical.converted_('freeBusyStatus', prop, [])
        } else ical.keep(prop)
        break
      }
      case 'show-without-time':
        if (value === true && !start?.isDate) {
          ev.showWithoutTime = true
          ical.converted_('showWithoutTime', prop, [])
        }
        break
      case 'related-to': {
        const relation = paramList(params, 'reltype').map((r) => r.toLowerCase())
        setOwn(relatedTo, String(value), { '@type': 'Relation', relation: set(relation) })
        ical.converted_(`relatedTo/${String(value)}`, prop, ['reltype'])
        break
      }
      case 'location':
        if (param(params, 'derived')?.toUpperCase() === 'TRUE' && subs.some((c) => c[0] === 'vlocation')) {
          derivedLocation = String(value)
          ical.keep(prop)
          break
        }
        if (haveLocation === null) {
          haveLocation = uuidKey(prop)
          const loc: Obj = { '@type': 'Location', name: String(value) }
          setOwn(locations, haveLocation, loc)
          ical.converted_(`locations/${haveLocation}`, prop, ['jsid'])
        } else ical.keep(prop)
        break
      case 'geo':
        if (geo === null && type === 'float') geo = prop
        else ical.keep(prop)
        break
      case 'conference': {
        const id = uuidKey(prop)
        const vl: Obj = { '@type': 'VirtualLocation', uri: String(value) }
        if (params.label !== undefined) vl.name = param(params, 'label')
        if (params.feature !== undefined) vl.features = set(paramList(params, 'feature').map((f) => f.toLowerCase()))
        setOwn(virtual, id, vl)
        ical.converted_(`virtualLocations/${id}`, prop, ['jsid', 'label', 'feature'])
        break
      }
      case 'attach':
      case 'image':
      case 'url':
      case 'link': {
        const l = convertLink(prop, ical, '')
        if (l) setOwn(links, l[0], l[1])
        else ical.keep(prop)
        break
      }
      case 'jsprop':
        jsprop(prop, ical, jsprops)
        break
      case 'jsid':
        break
      default:
        ical.keep(prop)
    }
  }

  if (geo) {
    const coords = geoUri(geo[3] as readonly number[])
    if (haveLocation !== null) {
      ;(locations[haveLocation] as Obj).coordinates = coords
      ical.converted_(`locations/${haveLocation}/coordinates`, geo, ['jsid'], true)
    } else {
      const id = uuidKey(geo)
      setOwn(locations, id, { '@type': 'Location', coordinates: coords })
      ical.converted_(`locations/${id}/coordinates`, geo, ['jsid'], true)
    }
  }
  if (start?.isDate && !has('dtend') && !has('duration')) ev.duration = 'P1D'
  const organizer = typeof ev.organizerCalendarAddress === 'string' ? ev.organizerCalendarAddress.toLowerCase() : null
  const organizerId = organizer === null ? undefined : byAddress.get(organizer)
  // The organizer listed as an attendee too: the marker keeps the ATTENDEE when converting back.
  if (organizer !== null && organizerId !== undefined && attendees.has(organizer))
    ical.converted[`participants/${organizerId}`] ??= { '@type': 'ICalProperty', name: 'attendee' }

  const alerts = convertAlarms(subs.filter((c) => c[0] === 'valarm'))
  for (const sub of subs) {
    if (sub[0] === 'valarm') continue
    if (sub[0] === 'participant') {
      convertParticipantComponent(sub, participants, byAddress)
      continue
    }
    if (sub[0] === 'vlocation') {
      const [id, loc] = convertVLocation(sub)
      setOwn(locations, id, loc)
      continue
    }
    ical.components.push(sub)
  }
  for (const tz of [ev.timeZone, ev.endTimeZone]) {
    const vtz = typeof tz === 'string' ? ctx.vtimezones.get(tz) : undefined
    if (vtz && !ical.components.includes(vtz)) ical.components.push(vtz)
  }
  if (haveLocation !== null && subs.some((c) => c[0] === 'vlocation')) ev.mainLocationId = haveLocation
  else if (derivedLocation !== null) {
    const main = Object.entries(locations).find(([, l]) => l.name === derivedLocation)
    if (main) ev.mainLocationId = main[0]
  }

  const put = (k: string, v: object) => {
    if (Object.keys(v).length > 0) ev[k] = v
  }
  put('participants', participants)
  put('locations', locations)
  put('virtualLocations', virtual)
  put('links', links)
  put('alerts', alerts)
  put('relatedTo', relatedTo)
  if (keywords.length > 0) ev.keywords = set(keywords)
  if (categories.length > 0) ev.categories = set(categories)
  put('recurrenceOverrides', overrides)
  const icalProp = ical.build()
  if (icalProp) ev.iCalendar = icalProp
  for (const [ptr, v] of jsprops) setIfAbsent(ev, ptr, v)
  return { event: ev, comp }
}

/** JSPROP (§4.2.5): a JSCalendar property as JSON; kept as iCalendar when it does not parse. */
function jsprop(prop: JCalProperty, ical: IcalCollector, out: [string, unknown][]): void {
  const ptr = param(prop[1], 'jsptr')
  try {
    if (ptr === undefined) throw new Error('no JSPTR')
    out.push([ptr, JSON.parse(String(prop[3]))])
  } catch {
    ical.keep(prop)
  }
}

const styledConverts = (p: JCalProperty): boolean => {
  const fmt = param(p[1], 'fmttype')
  return p[2] === 'text' && (fmt === undefined || fmt.toLowerCase().startsWith('text/'))
}

const geoUri = (v: readonly number[]): string => `geo:${String(v[0])},${String(v[1])}`

function convertAttendeeParams(params: JCalParameters, p: Obj): string[] {
  const used = ['jsid']
  const take = (name: string, f: (v: string) => void) => {
    const v = param(params, name)
    if (v === undefined) return
    f(v)
    used.push(name)
  }
  take('cn', (v) => {
    p.name = v
  })
  take('cutype', (v) => {
    const k = CUTYPE[v.toUpperCase()]
    if (k) p.kind = k
    else if (v.toUpperCase() !== 'UNKNOWN') p.kind = v.toLowerCase()
  })
  take('partstat', (v) => {
    p.participationStatus = PARTSTAT[v.toUpperCase()] ?? v.toLowerCase()
  })
  take('role', (v) => {
    p.role = ROLE[v.toUpperCase()] ?? v.toLowerCase()
  })
  take('rsvp', (v) => {
    p.expectReply = v.toUpperCase() === 'TRUE'
  })
  take('owner', (v) => {
    p.isOwner = v.toUpperCase() === 'TRUE'
  })
  take('email', (v) => {
    p.email = v
  })
  for (const [name, key] of [
    ['delegated-to', 'delegatedTo'],
    ['delegated-from', 'delegatedFrom'],
    ['member', 'memberOf'],
  ] as const) {
    if (params[name] === undefined) continue
    p[key] = set(paramList(params, name))
    used.push(name)
  }
  if (params['schedule-status'] !== undefined) {
    p.scheduleStatus = paramList(params, 'schedule-status').flatMap((v) => v.split(','))
    used.push('schedule-status')
  }
  const sentBy = param(params, 'sent-by')
  const sentByAddr = sentBy === undefined ? null : mailtoAddress(sentBy)
  if (sentByAddr) {
    p.sentBy = sentByAddr
    used.push('sent-by')
  }
  return used
}

/** The Alert id of a VALARM (§2.2.2): JSID, UID, or a UUIDv5 of its content. */
export function alarmKey(c: JCalComponent): string {
  const prop = (n: string) => c[1].find((p) => p[0] === n)
  const jsid = prop('jsid')
  const uid = prop('uid')
  return jsid ? String(jsid[3]) : uid ? String(uid[3]) : uuidV5(JSCALENDAR_NS, alarmText(c))
}

function convertAlarms(alarms: readonly JCalComponent[]): Record<string, Alert> {
  const keyOf = alarmKey
  const uidToKey = new Map<string, string>()
  for (const c of alarms) {
    const uid = c[1].find((p) => p[0] === 'uid')
    if (uid) uidToKey.set(String(uid[3]), keyOf(c))
  }
  const out: Record<string, Alert> = {}
  for (const c of alarms) {
    const alert: Obj = { '@type': 'Alert' }
    const ical = new IcalCollector('valarm')
    const relatedTo: Record<string, Relation> = {}
    const jsprops: [string, unknown][] = []
    for (const prop of c[1]) {
      const [name, params, type] = prop
      const value = prop[3] as JCalValue
      if (name === 'action') {
        const a = String(value).toUpperCase()
        if (a === 'DISPLAY' || a === 'EMAIL') {
          alert.action = a.toLowerCase()
          ical.converted_('action', prop, [])
        } else ical.keep(prop)
      } else if (name === 'trigger' && type === 'duration') {
        const t: Obj = { '@type': 'OffsetTrigger', offset: String(value) }
        if (param(params, 'related')?.toUpperCase() === 'END') t.relativeTo = 'end'
        alert.trigger = t
        ical.converted_('trigger', prop, ['related'])
      } else if (name === 'trigger' && type === 'date-time') {
        // RFC 5545 §3.8.6.3 requires UTC; a floating absolute trigger is read as UTC.
        alert.trigger = { '@type': 'AbsoluteTrigger', when: String(value).replace(/Z?$/, 'Z') }
        ical.converted_('trigger', prop, [])
      } else if (name === 'acknowledged' && type === 'date-time' && String(value).endsWith('Z')) {
        alert.acknowledged = String(value)
        ical.converted_('acknowledged', prop, [])
      } else if (name === 'related-to') {
        const key = uidToKey.get(String(value)) ?? String(value)
        setOwn(relatedTo, key, {
          '@type': 'Relation',
          relation: set(paramList(params, 'reltype').map((r) => r.toLowerCase())),
        })
        ical.converted_(`relatedTo/${key}`, prop, ['reltype'])
      } else if (name === 'jsprop') jsprop(prop, ical, jsprops)
      else if (name !== 'jsid') ical.keep(prop)
    }
    for (const sub of c[2]) ical.components.push(sub)
    if (Object.keys(relatedTo).length > 0) alert.relatedTo = relatedTo
    const ic = ical.build()
    if (ic) alert.iCalendar = ic
    alert.trigger ??= { '@type': 'OffsetTrigger', offset: 'PT0S' }
    for (const [ptr, v] of jsprops) setIfAbsent(alert, ptr, v)
    setOwn(out, keyOf(c), alert)
  }
  return out
}

const alarmText = (c: JCalComponent): string => c[1].map((p) => `${p[0]}:${icalValueText(p)}`).join('\n')

function convertParticipantComponent(
  c: JCalComponent,
  participants: Record<string, Obj>,
  byAddress: Map<string, string>,
): void {
  const prop = (n: string) => c[1].find((p) => p[0] === n)
  const address = prop('calendar-address')
  const jsid = prop('jsid')
  const uid = prop('uid')
  const existing = address ? byAddress.get(String(address[3]).toLowerCase()) : undefined
  const key =
    existing ??
    (jsid
      ? String(jsid[3])
      : address
        ? uuidV5(JSCALENDAR_NS, String(address[3]))
        : uid
          ? String(uid[3])
          : uuidV5(JSCALENDAR_NS, alarmText(c)))
  const p: Obj = (Object.hasOwn(participants, key) ? participants[key] : undefined) ?? { '@type': 'Participant' }
  setOwn(participants, key, p)
  const ical = new IcalCollector('participant')
  const links: Record<string, Link> = {}
  for (const pr of c[1]) {
    const [name] = pr
    if (name === 'calendar-address') {
      if (existing === undefined) {
        p.calendarAddress = String(pr[3])
        byAddress.set(String(pr[3]).toLowerCase(), key)
      }
      ical.converted_('calendarAddress', pr, [], existing === undefined)
    } else if (name === 'description' || (name === 'styled-description' && styledConverts(pr))) {
      p.description = String(pr[3])
      if (name === 'styled-description') p.descriptionContentType = param(pr[1], 'fmttype') ?? 'text/plain'
    } else if (name === 'summary') {
      if (p.name === undefined) p.name = String(pr[3])
      else ical.keep(pr)
    } else if (name === 'attach' || name === 'image' || name === 'url' || name === 'link') {
      const l = convertLink(pr, ical, '')
      if (l) setOwn(links, l[0], l[1])
      else ical.keep(pr)
    } else if (name !== 'jsid') ical.keep(pr)
  }
  for (const sub of c[2]) ical.components.push(sub)
  if (Object.keys(links).length > 0) p.links = links
  const ic = ical.build()
  if (ic) p.iCalendar = ic
}

function convertVLocation(c: JCalComponent): [string, Location] {
  const prop = (n: string) => c[1].find((p) => p[0] === n)
  const jsid = prop('jsid')
  const uid = prop('uid')
  const key = jsid ? String(jsid[3]) : uid ? String(uid[3]) : uuidV5(JSCALENDAR_NS, alarmText(c))
  const loc: Obj = { '@type': 'Location' }
  const ical = new IcalCollector('vlocation')
  const links: Record<string, Link> = {}
  const types: string[] = []
  for (const pr of c[1]) {
    const [name] = pr
    if (name === 'name') loc.name = String(pr[3])
    else if (name === 'location-type') types.push(...pr.slice(3).map(String))
    else if (name === 'coordinates') loc.coordinates = String(pr[3])
    else if (name === 'geo' && pr[2] === 'float' && loc.coordinates === undefined) {
      loc.coordinates = geoUri(pr[3] as readonly number[])
      ical.converted_('coordinates', pr, [], true)
    } else if (name === 'attach' || name === 'image' || name === 'url' || name === 'link') {
      const l = convertLink(pr, ical, '')
      if (l) setOwn(links, l[0], l[1])
      else ical.keep(pr)
    } else if (name !== 'jsid') ical.keep(pr)
  }
  for (const sub of c[2]) ical.components.push(sub)
  if (types.length > 0) loc.locationTypes = set(types)
  if (Object.keys(links).length > 0) loc.links = links
  // §3.5: the iCalendar property names the component the Location came from, even when it holds nothing else.
  loc.iCalendar = ical.build() ?? { '@type': 'ICalComponent', name: 'vlocation' }
  return [key, loc as unknown as Location]
}

const NOT_PATCHED = new Set([
  '@type',
  'uid',
  'recurrenceId',
  'recurrenceIdTimeZone',
  'recurrenceRule',
  'recurrenceOverrides',
  'method',
  'prodId',
  'version',
])

const isPlain = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A PatchObject turning `base` into `target`: whole values below the third level, null for removed keys. */
export function diffPatch(
  base: Obj,
  target: Obj,
  prefix = '',
  depth = 0,
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  const keys = new Set([...Object.keys(base), ...Object.keys(target)])
  for (const k of keys) {
    if (depth === 0 && NOT_PATCHED.has(k)) continue
    const a = base[k]
    const b = target[k]
    const path = `${prefix}${pointer(k)}`
    if (deepEqual(a, b)) continue
    if (b === undefined) out[path] = null
    else if (depth < 2 && isPlain(a) && isPlain(b)) diffPatch(a, b, `${path}/`, depth + 1, out)
    else out[path] = b
  }
  return out
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  return ka.length === kb.length && ka.every((k) => deepEqual((a as Obj)[k], (b as Obj)[k]))
}

/** A copy of an `iCalendar` property without the converted entries `drop` selects; undefined when nothing is left. */
function stripConverted(ic: unknown, drop: (key: string) => boolean): ICalComponent | undefined {
  if (!ic) return undefined
  const { convertedProperties, ...rest } = ic as ICalComponent
  const kept = Object.fromEntries(Object.entries(convertedProperties ?? {}).filter(([k]) => !drop(k)))
  const out: Obj = { ...rest }
  if (Object.keys(kept).length > 0) out.convertedProperties = kept
  return Object.keys(out).some((k) => k !== '@type' && k !== 'name') ? (out as unknown as ICalComponent) : undefined
}

interface Ctx {
  readonly zones: TimeZoneSource
  readonly method: string | null
  readonly vtimezones: ReadonlyMap<string, JCalComponent>
}

/**
 * iCalendar → JSCalendar Events (draft-ietf-calext-jscalendar-icalendar §2): a main VEVENT with RRULE or RDATE takes
 * the components sharing its UID as `recurrenceOverrides`; other RECURRENCE-ID components stand alone (§2.1.3).
 */
export function toJSCalendar(
  ical: JCal,
  zones: TimeZoneSource = intlTimeZones,
): { method: string | null; events: JSCalendarEvent[] } {
  const [, props, comps] = ical
  const methodProp = props.find((p) => p[0] === 'method')
  const method = methodProp ? String(methodProp[3]).toUpperCase() : null
  const prodId = props.find((p) => p[0] === 'prodid')
  const vtimezones = new Map<string, JCalComponent>()
  for (const c of comps) {
    if (c[0] !== 'vtimezone') continue
    const tzid = c[1].find((p) => p[0] === 'tzid')
    if (tzid && ianaZoneFor(String(tzid[3])) === null) vtimezones.set(String(tzid[3]), c)
  }
  const ctx: Ctx = { zones, method, vtimezones }
  const vevents = comps.filter((c) => c[0] === 'vevent')
  const uidOf = (c: JCalComponent) => String(c[1].find((p) => p[0] === 'uid')?.[3] ?? '')
  const hasProp = (c: JCalComponent, n: string) => c[1].some((p) => p[0] === n)
  const events: JSCalendarEvent[] = []
  const finish = (ev: Obj): JSCalendarEvent => {
    const out: Obj = { '@type': 'Event', version: '2.0', ...ev }
    if (prodId) out.prodId = String(prodId[3])
    if (method) out.method = method.toLowerCase()
    return out as unknown as JSCalendarEvent
  }
  const isSeries = (c: JCalComponent) => hasProp(c, 'rrule') || hasProp(c, 'rdate')
  const seriesUids = new Set<string>()
  const overridesByUid = new Map<string, JCalComponent[]>()
  for (const c of vevents) {
    if (!hasProp(c, 'recurrence-id')) {
      if (isSeries(c)) seriesUids.add(uidOf(c))
      continue
    }
    const list = overridesByUid.get(uidOf(c))
    if (list) list.push(c)
    else overridesByUid.set(uidOf(c), [c])
  }
  for (const c of vevents) {
    if (hasProp(c, 'recurrence-id')) {
      if (!seriesUids.has(uidOf(c))) events.push(finish(convertEvent(c, ctx).event))
      continue
    }
    const { event } = convertEvent(c, ctx)
    const overrides = (event.recurrenceOverrides ?? {}) as Record<string, PatchObject>
    if (isSeries(c)) {
      const mainOnly = stripConverted(
        event.iCalendar,
        (k) => k === 'recurrenceRule' || k.startsWith('recurrenceOverrides/'),
      )
      for (const o of overridesByUid.get(uidOf(c)) ?? []) {
        const oe = convertEvent(o, ctx).event
        const rid = o[1].find((p) => p[0] === 'recurrence-id') as JCalProperty
        const key = inZone(dateValue(rid[3] as JCalValue, rid[2], rid[1]), event.timeZone as string | undefined, zones)
        const base: Obj = { ...event, start: key }
        if (mainOnly) base.iCalendar = mainOnly
        else delete base.iCalendar
        const patch = diffPatch(base, oe)
        overrides[key] = { ...(overrides[key] ?? {}), ...patch }
      }
      if (Object.keys(overrides).length > 0) event.recurrenceOverrides = overrides
    }
    events.push(finish(event))
  }
  return { method, events }
}
