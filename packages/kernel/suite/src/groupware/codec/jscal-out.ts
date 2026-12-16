import type { TimeZoneSource } from '../codec.ts'
import type { JCal, JCalComponent, JCalParameters, JCalProperty, JCalValue } from '../content-line.ts'
import type {
  Alert,
  ICalComponent,
  ICalProperty,
  JSCalendarEvent,
  Link,
  Location,
  Participant,
  PatchObject,
  RecurrenceRule,
  VirtualLocation,
} from '../jscalendar.ts'
import { isExclusion } from '../jscalendar.ts'
import { invalid } from './lines.ts'
import { applyPatch, ownValue, pointer } from './patch.ts'
import { JSCALENDAR_NS, utcOf } from './jscal-in.ts'
import { durationParts, uuidV5 } from './time.ts'
import { intlTimeZones, isIanaZone, localMs, toLocal } from './timezones.ts'
import { vtimezone } from './vtimezone.ts'

export const DEFAULT_PRODID = '-//Haraka//Haraka v4//EN'

type Obj = Record<string, unknown>
type Params = Record<string, string | readonly string[]>

export interface FromJSCalendarOptions {
  readonly method?: string
  readonly prodId?: string
  /**
   * True when `recurrenceId` is an instance of the event's `recurrenceRule`; decides RDATE versus override for a
   * `recurrenceOverrides` key with no `rdate` entry in `iCalendar.convertedProperties`. The recurrence expander supplies it;
   * without it such a key is taken as a rule instance.
   */
  readonly isRuleInstance?: (event: JSCalendarEvent, recurrenceId: string) => boolean
  readonly timeZones?: TimeZoneSource
}

const PARTSTAT: Readonly<Record<string, string>> = {
  'needs-action': 'NEEDS-ACTION',
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
  delegated: 'DELEGATED',
}
const ROLE: Readonly<Record<string, string>> = {
  chair: 'CHAIR',
  required: 'REQ-PARTICIPANT',
  optional: 'OPT-PARTICIPANT',
  informational: 'NON-PARTICIPANT',
}
const CUTYPE: Readonly<Record<string, string>> = {
  individual: 'INDIVIDUAL',
  group: 'GROUP',
  resource: 'RESOURCE',
  location: 'ROOM',
}
const CLASS: Readonly<Record<string, string>> = { public: 'PUBLIC', private: 'PRIVATE', secret: 'CONFIDENTIAL' }

const keys = (s: object | undefined): string[] => Object.keys(s ?? {})

/** The DTSTART form of draft-ietf-calext-jscalendar-icalendar §3.2. */
type Form = 'date' | 'utc' | 'floating' | 'zoned'

function formOf(ev: JSCalendarEvent): Form {
  const zeroTime = (v: string | undefined) => v === undefined || v.endsWith('T00:00:00')
  const zeroDuration = (d: string | undefined) => d === undefined || durationParts(d)?.seconds === 0
  if (
    ev.showWithoutTime === true &&
    ev.timeZone === undefined &&
    zeroTime(ev.start) &&
    zeroDuration(ev.duration) &&
    zeroTime(ev.recurrenceRule?.until) &&
    keys(ev.recurrenceOverrides).every((k) => zeroTime(k))
  )
    return 'date'
  if (
    (ev.timeZone === 'Etc/UTC' || ev.timeZone === 'UTC') &&
    (ev.endTimeZone === undefined || ev.endTimeZone === ev.timeZone)
  )
    return 'utc'
  return ev.timeZone === undefined ? 'floating' : 'zoned'
}

/** A converted property's extra parameters and value type, kept in `iCalendar.convertedProperties` (§5.1). */
const extra = (ic: ICalComponent | undefined, path: string): ICalProperty | undefined => ic?.convertedProperties?.[path]

class Writer {
  readonly props: JCalProperty[] = []
  readonly tzids = new Set<string>()
  readonly ic: ICalComponent | undefined
  readonly zones: TimeZoneSource

  constructor(ic: ICalComponent | undefined, zones: TimeZoneSource) {
    this.ic = ic
    this.zones = zones
  }

  add(name: string, params: Params, type: string, ...values: JCalValue[]): void {
    this.props.push([name, params, type, ...values])
  }

  /** Adds the parameters recorded for `path`. */
  addAt(path: string, name: string, params: Params, type: string, ...values: JCalValue[]): void {
    const x = extra(this.ic, path)
    this.add(name, { ...params, ...(x?.parameters ?? {}) }, type, ...values)
  }

  /** A LocalDateTime in `tz` as a DATE, UTC, floating or TZID value. */
  dateProp(path: string, name: string, local: string, tz: string | undefined, form: Form): void {
    if (form === 'date') this.addAt(path, name, {}, 'date', local.slice(0, 10))
    else if (form === 'utc') this.addAt(path, name, {}, 'date-time', `${toLocal(utcOf(local, tz, this.zones))}Z`)
    else if (tz === undefined) this.addAt(path, name, {}, 'date-time', local)
    else {
      this.tzids.add(tz)
      this.addAt(path, name, { tzid: tz }, 'date-time', local)
    }
  }
}

const set = (s: object | undefined): string[] => keys(s)

function linkProps(w: Writer, links: { readonly [id: string]: Link } | undefined, urlTaken = { v: false }): void {
  for (const [id, link] of Object.entries(links ?? {})) {
    const x = extra(w.ic, `links/${id}`)
    const name =
      link.rel === 'enclosure'
        ? 'attach'
        : link.rel === 'icon'
          ? 'image'
          : link.rel === 'describedby' && !urlTaken.v
            ? 'url'
            : 'link'
    if (name === 'url') urlTaken.v = true
    const data = x?.valueType === 'binary' ? /^data:[^,]*;base64,(.*)$/s.exec(link.href) : null
    const value = data ? (data[1] as string) : link.href
    const params: Params = {}
    if (uuidV5(JSCALENDAR_NS, value) !== id) params.jsid = id
    if (link.contentType) params.fmttype = link.contentType
    if (link.title !== undefined) params[name === 'link' ? 'label' : 'filename'] = link.title
    if (link.size !== undefined) params.size = String(link.size)
    if (link.display) params.display = set(link.display).map((d) => d.toUpperCase())
    if (name === 'link' && link.rel) params.linkrel = link.rel
    w.addAt(`links/${id}`, name, data ? { ...params, encoding: 'BASE64' } : params, data ? 'binary' : 'uri', value)
  }
}

const ORGANIZER_PARAMS = new Set(['@type', 'calendarAddress', 'isOwner', 'name', 'email', 'sentBy'])

function participantProps(w: Writer, ev: JSCalendarEvent): JCalComponent[] {
  const comps: JCalComponent[] = []
  const organizer = ev.organizerCalendarAddress
  for (const [id, p] of Object.entries(ev.participants ?? {})) {
    const isOrganizer = organizer !== undefined && p.calendarAddress === organizer
    const componentOnly = extra(p.iCalendar, 'calendarAddress')?.name === 'calendar-address'
    const organizerOnly =
      isOrganizer &&
      Object.keys(p).every((k) => ORGANIZER_PARAMS.has(k) || PARTICIPANT_ONLY.has(k)) &&
      !extra(w.ic, `participants/${id}`)
    const asAttendee = p.calendarAddress !== undefined && !componentOnly && !organizerOnly
    if (asAttendee) {
      const params: Params = {}
      if (uuidV5(JSCALENDAR_NS, p.calendarAddress as string) !== id) params.jsid = id
      if (p.name !== undefined) params.cn = p.name
      if (p.kind !== undefined) params.cutype = ownValue(CUTYPE, p.kind) ?? p.kind.toUpperCase()
      if (p.participationStatus !== undefined)
        params.partstat = ownValue(PARTSTAT, p.participationStatus) ?? p.participationStatus.toUpperCase()
      if (p.role !== undefined) params.role = ownValue(ROLE, p.role) ?? p.role.toUpperCase()
      if (p.expectReply !== undefined) params.rsvp = p.expectReply ? 'TRUE' : 'FALSE'
      if (p.isOwner !== undefined && !isOrganizer) params.owner = p.isOwner ? 'TRUE' : 'FALSE'
      if (p.email !== undefined) params.email = p.email
      if (p.delegatedTo) params['delegated-to'] = set(p.delegatedTo)
      if (p.delegatedFrom) params['delegated-from'] = set(p.delegatedFrom)
      if (p.memberOf) params.member = set(p.memberOf)
      if (p.sentBy !== undefined) params['sent-by'] = `mailto:${p.sentBy}`
      w.addAt(`participants/${id}`, 'attendee', params, 'cal-address', p.calendarAddress as string)
    }
    const nameInComponent = p.name !== undefined && !asAttendee && !isOrganizer
    if (p.description !== undefined || p.links !== undefined || nameInComponent || p.iCalendar?.name === 'participant')
      comps.push(participantComponent(id, p, nameInComponent))
  }
  return comps
}

/** Participant properties only a PARTICIPANT component carries (§3.6, Table 29). */
const PARTICIPANT_ONLY = new Set(['description', 'descriptionContentType', 'links', 'iCalendar'])

function participantComponent(id: string, p: Participant, withName: boolean): JCalComponent {
  const ic = p.iCalendar
  const w = new Writer(ic, intlTimeZones)
  const preserved = ic?.properties ?? []
  const uid = preserved.find((q) => q[0] === 'uid')
  if (!uid) w.add('uid', {}, 'text', id)
  else if (
    String(uid[3]) !== id &&
    (p.calendarAddress === undefined || uuidV5(JSCALENDAR_NS, p.calendarAddress) !== id)
  )
    w.add('jsid', {}, 'text', id)
  if (p.calendarAddress !== undefined) w.add('calendar-address', {}, 'cal-address', p.calendarAddress)
  if (withName) w.add('summary', {}, 'text', p.name as string)
  if (p.description !== undefined) {
    if ((p.descriptionContentType ?? 'text/plain') === 'text/plain') w.add('description', {}, 'text', p.description)
    else w.add('styled-description', { fmttype: p.descriptionContentType as string }, 'text', p.description)
  }
  linkProps(w, p.links)
  return ['participant', [...w.props, ...preserved], [...(ic?.components ?? [])]]
}

function alarmComponent(id: string, a: Alert, zones: TimeZoneSource): JCalComponent {
  const ic = a.iCalendar
  const w = new Writer(ic, zones)
  const preserved = ic?.properties ?? []
  const uid = preserved.find((q) => q[0] === 'uid')
  // A UID keeps the alert id stable through iCalendar (RFC 9074 §4); JSID only when the UID differs (§2.2.2).
  if (!uid) w.add('uid', {}, 'text', id)
  else if (String(uid[3]) !== id) w.add('jsid', {}, 'text', id)
  const t = a.trigger as Obj
  if (t['@type'] === 'AbsoluteTrigger') w.addAt('trigger', 'trigger', {}, 'date-time', String(t.when))
  else
    w.addAt(
      'trigger',
      'trigger',
      t.relativeTo === 'end' ? { related: 'END' } : {},
      'duration',
      String(t.offset ?? 'PT0S'),
    )
  if (!preserved.some((q) => q[0] === 'action'))
    w.addAt('action', 'action', {}, 'text', (a.action ?? 'display').toUpperCase())
  if (a.acknowledged !== undefined) w.addAt('acknowledged', 'acknowledged', {}, 'date-time', a.acknowledged)
  for (const [key, rel] of Object.entries(a.relatedTo ?? {})) relatedProp(w, key, rel.relation)
  // RFC 5545 §3.6.6: DISPLAY and EMAIL alarms need a DESCRIPTION, EMAIL also a SUMMARY.
  if (!ic) {
    w.add('description', {}, 'text', 'Reminder')
    if (a.action === 'email') w.add('summary', {}, 'text', 'Reminder')
  }
  jsprops(w, a as unknown as Obj, ALERT_KEYS, '')
  return ['valarm', [...w.props, ...preserved], [...(ic?.components ?? [])]]
}

function relatedProp(w: Writer, key: string, relation: object | undefined): void {
  const reltype = set(relation).map((r) => r.toUpperCase())
  w.addAt(
    `relatedTo/${key}`,
    'related-to',
    reltype.length > 0 ? { reltype: reltype.length === 1 ? (reltype[0] as string) : reltype } : {},
    'text',
    key,
  )
}

function locationProps(w: Writer, ev: JSCalendarEvent): JCalComponent[] {
  const comps: JCalComponent[] = []
  let haveLocation = false
  let haveGeo = false
  for (const [id, loc] of Object.entries(ev.locations ?? {})) {
    const geo = /^geo:([-+]?[\d.]+),([-+]?[\d.]+)$/.exec(loc.coordinates ?? '')
    const geoMarked = extra(w.ic, `locations/${id}/coordinates`)?.name === 'geo'
    const asLocation =
      !loc.iCalendar && !haveLocation && loc.name !== undefined && (!loc.coordinates || (geo && !haveGeo))
    const asGeo = !loc.iCalendar && loc.name === undefined && geo && geoMarked && !haveGeo
    if (!asLocation && !asGeo) {
      comps.push(vlocation(id, loc))
      continue
    }
    if (asLocation) {
      haveLocation = true
      w.addAt(
        `locations/${id}`,
        'location',
        uuidV5(JSCALENDAR_NS, loc.name as string) === id ? {} : { jsid: id },
        'text',
        loc.name as string,
      )
    }
    if (geo) {
      haveGeo = true
      const own = asGeo && uuidV5(JSCALENDAR_NS, `${geo[1]};${geo[2]}`) !== id
      w.addAt(`locations/${id}/coordinates`, 'geo', own ? { jsid: id } : {}, 'float', [Number(geo[1]), Number(geo[2])])
    }
  }
  return comps
}

function vlocation(id: string, loc: Location): JCalComponent {
  const ic = loc.iCalendar
  const w = new Writer(ic, intlTimeZones)
  const preserved = ic?.properties ?? []
  const uid = preserved.find((q) => q[0] === 'uid')
  if (!uid) w.add('uid', {}, 'text', id)
  else if (String(uid[3]) !== id) w.add('jsid', {}, 'text', id)
  if (loc.name !== undefined) w.add('name', {}, 'text', loc.name)
  if (loc.locationTypes) w.add('location-type', {}, 'text', ...set(loc.locationTypes))
  if (loc.coordinates !== undefined) {
    const geo = /^geo:([-+]?[\d.]+),([-+]?[\d.]+)$/.exec(loc.coordinates)
    if (extra(ic, 'coordinates')?.name === 'geo' && geo) w.add('geo', {}, 'float', [Number(geo[1]), Number(geo[2])])
    else w.add('coordinates', {}, 'uri', loc.coordinates)
  }
  linkProps(w, loc.links)
  return ['vlocation', [...w.props, ...preserved], [...(ic?.components ?? [])]]
}

const EVENT_KEYS = new Set([
  '@type',
  'uid',
  'version',
  'relatedTo',
  'prodId',
  'created',
  'updated',
  'sequence',
  'method',
  'title',
  'description',
  'descriptionContentType',
  'showWithoutTime',
  'locations',
  'mainLocationId',
  'virtualLocations',
  'links',
  'locale',
  'keywords',
  'categories',
  'color',
  'recurrenceId',
  'recurrenceIdTimeZone',
  'recurrenceRule',
  'recurrenceOverrides',
  'priority',
  'freeBusyStatus',
  'privacy',
  'organizerCalendarAddress',
  'sentBy',
  'participants',
  'alerts',
  'start',
  'timeZone',
  'duration',
  'endTimeZone',
  'status',
  'iCalendar',
])
const ALERT_KEYS = new Set(['@type', 'trigger', 'acknowledged', 'relatedTo', 'action', 'iCalendar'])
const LINK_KEYS = new Set(['@type', 'href', 'contentType', 'size', 'rel', 'display', 'title', 'blobId'])

/** Properties without an iCalendar form as JSPROP (§4.2.5), with pointers relative to the component. */
function jsprops(w: Writer, obj: Obj, known: ReadonlySet<string>, prefix: string): void {
  for (const [k, v] of Object.entries(obj))
    if (!known.has(k) && v !== undefined && v !== null)
      w.add('jsprop', { jsptr: `${prefix}${pointer(k)}` }, 'text', JSON.stringify(v))
}

const RULE_PART: ReadonlyArray<[keyof RecurrenceRule, string]> = [
  ['bySecond', 'bysecond'],
  ['byMinute', 'byminute'],
  ['byHour', 'byhour'],
  ['byMonthDay', 'bymonthday'],
  ['byYearDay', 'byyearday'],
  ['byWeekNo', 'byweekno'],
  ['bySetPosition', 'bysetpos'],
]

function recur(
  rule: RecurrenceRule,
  ev: JSCalendarEvent,
  form: Form,
  zones: TimeZoneSource,
): Record<string, JCalValue> {
  const r: Record<string, JCalValue> = { freq: rule.frequency.toUpperCase() }
  const one = (v: readonly JCalValue[]): JCalValue => (v.length === 1 ? (v[0] as JCalValue) : v)
  if (rule.until !== undefined) {
    if (form === 'date') r.until = rule.until.slice(0, 10)
    else if (form === 'floating') r.until = rule.until
    else r.until = `${toLocal(utcOf(rule.until, ev.timeZone, zones))}Z`
  }
  if (rule.count !== undefined) r.count = rule.count
  if (rule.interval !== undefined) r.interval = rule.interval
  for (const [key, part] of RULE_PART) {
    const v = rule[key] as readonly number[] | undefined
    if (v) r[part] = one(v)
  }
  if (rule.byDay) r.byday = one(rule.byDay.map((d) => `${d.nthOfPeriod ?? ''}${d.day.toUpperCase()}`))
  if (rule.byMonth) r.bymonth = one(rule.byMonth.map((m) => (/^\d+$/.test(m) ? Number(m) : m)))
  if (rule.firstDayOfWeek !== undefined) r.wkst = rule.firstDayOfWeek.toUpperCase()
  if (rule.rscale !== undefined) r.rscale = rule.rscale.toUpperCase()
  if (rule.skip !== undefined) r.skip = rule.skip.toUpperCase()
  return r
}

/** Local start plus a JSCalendar duration: days on the wall clock, the rest elapsed (RFC 5545 §3.3.6). */
export function endOf(start: string, tz: string | undefined, duration: string, zones: TimeZoneSource): number {
  const d = durationParts(duration) ?? { negative: false, days: 0, seconds: 0 }
  const sign = d.negative ? -1 : 1
  const dayShifted = toLocal(localMs(start) + sign * d.days * 86400_000)
  return utcOf(dayShifted, tz, zones) + sign * d.seconds * 1000
}

function toLocalIn(utc: number, tz: string | undefined, zones: TimeZoneSource): string {
  if (tz === undefined || tz === 'Etc/UTC' || tz === 'UTC') return toLocal(utc)
  return toLocal(utc + (zones.offset(tz, utc) ?? 0))
}

interface OverrideOf {
  readonly rid: string
  readonly tz: string | undefined
  readonly form: Form
}

/** One Event (main or override instance) → one VEVENT (§3.2). */
function eventComponent(
  ev: JSCalendarEvent,
  form: Form,
  opts: Ctx,
  override: OverrideOf | null,
): { comp: JCalComponent; tzids: Set<string> } {
  const ic = ev.iCalendar
  const w = new Writer(ic, opts.zones)
  const zones = opts.zones
  w.add('uid', {}, 'text', ev.uid)
  w.add('dtstamp', {}, 'date-time', ev.updated ?? opts.now)
  if (ev.created !== undefined) w.addAt('created', 'created', {}, 'date-time', ev.created)
  if (override !== null) w.dateProp('recurrenceId', 'recurrence-id', override.rid, override.tz, override.form)
  else if (ev.recurrenceId !== undefined)
    w.dateProp('recurrenceId', 'recurrence-id', ev.recurrenceId, ev.recurrenceIdTimeZone, form)
  if (ev.sequence !== undefined) w.addAt('sequence', 'sequence', {}, 'integer', ev.sequence)
  if (ev.title !== undefined)
    w.addAt('title', 'summary', ev.locale !== undefined ? { language: ev.locale } : {}, 'text', ev.title)
  if (ev.description !== undefined) {
    const styled =
      extra(ic, 'description')?.name === 'styled-description' ||
      (ev.descriptionContentType ?? 'text/plain') !== 'text/plain'
    if (styled)
      w.addAt(
        'description',
        'styled-description',
        { fmttype: ev.descriptionContentType ?? 'text/plain' },
        'text',
        ev.description,
      )
    else w.addAt('description', 'description', {}, 'text', ev.description)
  }
  w.dateProp('start', 'dtstart', ev.start, ev.timeZone, form)
  if (ev.duration !== undefined) {
    const viaEnd = extra(ic, 'duration')?.name === 'dtend'
    const endTz = ev.endTimeZone ?? ev.timeZone
    if (form === 'date') {
      const days = durationParts(ev.duration)?.days ?? 0
      if (viaEnd) w.addAt('duration', 'dtend', {}, 'date', toLocal(localMs(ev.start) + days * 86400_000).slice(0, 10))
      else if (ev.duration !== 'P1D') w.addAt('duration', 'duration', {}, 'duration', ev.duration)
    } else if (viaEnd || (ev.endTimeZone !== undefined && ev.endTimeZone !== ev.timeZone)) {
      const utcEnd = endOf(ev.start, ev.timeZone, ev.duration, zones)
      const endForm: Form = form === 'utc' ? 'utc' : form === 'floating' ? 'floating' : 'zoned'
      w.dateProp('duration', 'dtend', toLocalIn(utcEnd, endTz, zones), endTz, endForm)
    } else w.addAt('duration', 'duration', {}, 'duration', ev.duration)
  }
  if (ev.recurrenceRule && override === null)
    w.addAt('recurrenceRule', 'rrule', {}, 'recur', recur(ev.recurrenceRule, ev, form, zones))
  if (override === null) overrideDates(w, ev, form, opts)
  if (ev.organizerCalendarAddress !== undefined) {
    const owner = Object.entries(ev.participants ?? {}).find(
      ([, p]) => p.calendarAddress === ev.organizerCalendarAddress,
    )
    const params: Params = {}
    if (owner) {
      const [id, p] = owner
      if (uuidV5(JSCALENDAR_NS, ev.organizerCalendarAddress) !== id) params.jsid = id
      if (p.name !== undefined) params.cn = p.name
      if (p.email !== undefined) params.email = p.email
    }
    const sentBy = ev.sentBy ?? owner?.[1].sentBy
    if (sentBy !== undefined) params['sent-by'] = `mailto:${sentBy}`
    w.addAt('organizerCalendarAddress', 'organizer', params, 'cal-address', ev.organizerCalendarAddress)
  }
  const participantComps = participantProps(w, ev)
  if (ev.keywords) w.add('categories', {}, 'text', ...set(ev.keywords))
  for (const c of set(ev.categories)) w.add('concept', {}, 'uri', c)
  if (ev.privacy !== undefined && !(ic?.properties ?? []).some((q) => q[0] === 'class'))
    w.addAt('privacy', 'class', {}, 'text', ownValue(CLASS, ev.privacy) ?? 'PRIVATE')
  if (ev.color !== undefined) w.addAt('color', 'color', {}, 'text', ev.color)
  if (ev.priority !== undefined) w.addAt('priority', 'priority', {}, 'integer', ev.priority)
  if (ev.status !== undefined) w.addAt('status', 'status', {}, 'text', ev.status.toUpperCase())
  if (ev.freeBusyStatus !== undefined)
    w.addAt('freeBusyStatus', 'transp', {}, 'text', ev.freeBusyStatus === 'free' ? 'TRANSPARENT' : 'OPAQUE')
  if (ev.showWithoutTime === true && form !== 'date')
    w.addAt('showWithoutTime', 'show-without-time', {}, 'boolean', true)
  for (const [uid, rel] of Object.entries(ev.relatedTo ?? {})) relatedProp(w, uid, rel.relation)
  const locationComps = locationProps(w, ev)
  for (const [id, vl] of Object.entries(ev.virtualLocations ?? {}) as [string, VirtualLocation][]) {
    const params: Params = {}
    if (uuidV5(JSCALENDAR_NS, vl.uri) !== id) params.jsid = id
    if (vl.name !== undefined) params.label = vl.name
    if (vl.features) params.feature = set(vl.features).map((f) => f.toUpperCase())
    w.addAt(`virtualLocations/${id}`, 'conference', params, 'uri', vl.uri)
  }
  linkProps(w, ev.links)
  jsprops(w, ev as unknown as Obj, EVENT_KEYS, '')
  for (const [id, link] of Object.entries(ev.links ?? {}))
    jsprops(w, link as unknown as Obj, LINK_KEYS, `${pointer('links', id)}/`)
  const alarms = Object.entries(ev.alerts ?? {}).map(([id, a]) => alarmComponent(id, a, zones))
  const vtz = new Set((ic?.components ?? []).filter((c) => c[0] === 'vtimezone'))
  const comps = [...alarms, ...participantComps, ...locationComps, ...(ic?.components ?? []).filter((c) => !vtz.has(c))]
  return { comp: ['vevent', [...w.props, ...(ic?.properties ?? [])], comps], tzids: w.tzids }
}

function overrideDates(w: Writer, ev: JSCalendarEvent, form: Form, opts: Ctx): void {
  const ex: string[] = []
  const rdates: [string, PatchObject][] = []
  for (const [rid, patch] of Object.entries(ev.recurrenceOverrides ?? {})) {
    if (isExclusion(patch)) ex.push(rid)
    else if (isRdate(ev, rid, opts)) rdates.push([rid, patch])
  }
  const dateType = form === 'date' ? 'date' : 'date-time'
  const fmt = (rid: string): string =>
    form === 'date' ? rid.slice(0, 10) : form === 'utc' ? `${toLocal(utcOf(rid, ev.timeZone, opts.zones))}Z` : rid
  const tz: Params = form === 'zoned' ? { tzid: ev.timeZone as string } : {}
  if (form === 'zoned') w.tzids.add(ev.timeZone as string)
  if (ex.length > 0) w.add('exdate', tz, dateType, ...ex.map(fmt))
  for (const [rid, patch] of rdates) {
    const x = extra(w.ic, `recurrenceOverrides/${rid}`)
    const params = { ...tz, ...(x?.parameters ?? {}) }
    if (x?.valueType === 'period' && typeof patch.duration === 'string')
      w.add('rdate', params, 'period', [fmt(rid), patch.duration])
    else w.add('rdate', params, dateType, fmt(rid))
  }
}

/** An RDATE (§3.2 remarks): marked so in `convertedProperties`, without a rule, or not an instance of the rule. */
function isRdate(ev: JSCalendarEvent, rid: string, opts: Ctx): boolean {
  if (extra(ev.iCalendar, `recurrenceOverrides/${rid}`)?.name === 'rdate' || !ev.recurrenceRule) return true
  return opts.isRuleInstance ? !opts.isRuleInstance(ev, rid) : false
}

interface Ctx {
  readonly zones: TimeZoneSource
  readonly now: string
  readonly isRuleInstance?: (event: JSCalendarEvent, recurrenceId: string) => boolean
}

/** JSCalendar Events → one VCALENDAR (§3): VTIMEZONEs for every TZID used, PRODID, METHOD for iTIP. */
export function fromJSCalendar(events: readonly JSCalendarEvent[], opts: FromJSCalendarOptions = {}): JCal {
  const zones = opts.timeZones ?? intlTimeZones
  const ctx: Ctx = {
    zones,
    now: `${new Date().toISOString().slice(0, 19)}Z`,
    ...(opts.isRuleInstance ? { isRuleInstance: opts.isRuleInstance } : {}),
  }
  const comps: JCalComponent[] = []
  const tzids = new Set<string>()
  const custom = new Map<string, JCalComponent>()
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  for (const ev of events) {
    for (const c of ev.iCalendar?.components ?? []) {
      if (c[0] !== 'vtimezone') continue
      const tzid = c[1].find((p) => p[0] === 'tzid')
      if (tzid) custom.set(String(tzid[3]), c)
    }
    const form = formOf(ev)
    const main = eventComponent(ev, form, ctx, null)
    comps.push(main.comp)
    for (const t of main.tzids) tzids.add(t)
    const startMs = localMs(ev.start)
    first = Math.min(first, startMs)
    last = Math.max(
      last,
      startMs,
      ev.recurrenceRule
        ? ev.recurrenceRule.until
          ? localMs(ev.recurrenceRule.until)
          : startMs + 10 * 365 * 86400_000
        : startMs,
    )
    const { recurrenceRule: _r, recurrenceOverrides, ...plain } = ev
    // applyPatch copies its base once per override: the series' sub-components stay out of that copy, and an override
    // whose patch leaves them alone shares them read-only. Its VEVENT carries no VTIMEZONE (they are the calendar's).
    const { components, ...ownIcal } = plain.iCalendar ?? { name: 'vevent' }
    const shared = components?.filter((c) => c[0] !== 'vtimezone') ?? []
    if (plain.iCalendar) plain.iCalendar = ownIcal
    for (const [rid, patch] of Object.entries(recurrenceOverrides ?? {})) {
      if (isExclusion(patch)) continue
      const periodOnly =
        extra(ev.iCalendar, `recurrenceOverrides/${rid}`)?.valueType === 'period' &&
        keys(patch).every((k) => k === 'duration')
      // An empty patch adds nothing beyond the instance itself: an RDATE, or a rule instance as it already is.
      if (keys(patch).length === 0 || (periodOnly && isRdate(ev, rid, ctx))) continue
      let instance = applyPatch({ ...(plain as JSCalendarEvent), start: rid }, patch)
      const ownComponents = keys(patch).some(
        (k) => k === 'iCalendar' || k === 'iCalendar/components' || k.startsWith('iCalendar/components/'),
      )
      if (!ownComponents && instance.iCalendar && shared.length > 0)
        instance = { ...instance, iCalendar: { ...instance.iCalendar, components: shared } }
      const o = eventComponent(instance, formOf(instance), ctx, { rid, tz: ev.timeZone, form })
      comps.push(o.comp)
      for (const t of o.tzids) tzids.add(t)
      first = Math.min(first, localMs(rid))
      last = Math.max(last, localMs(rid))
    }
  }
  const props: JCalProperty[] = [
    ['version', {}, 'text', '2.0'],
    ['prodid', {}, 'text', opts.prodId ?? events[0]?.prodId ?? DEFAULT_PRODID],
  ]
  const method = opts.method ?? events[0]?.method
  if (method) props.push(['method', {}, 'text', method.toUpperCase()])
  const timezones: JCalComponent[] = []
  for (const tzid of tzids) {
    const own = custom.get(tzid)
    if (own) timezones.push(own)
    else if (isIanaZone(tzid)) timezones.push(vtimezone(tzid, first, last))
    else throw invalid('timezone', `no VTIMEZONE for TZID ${tzid}`)
  }
  return ['vcalendar', props, [...timezones, ...comps]]
}

export type { JCalParameters }
