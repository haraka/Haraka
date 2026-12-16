import type {
  GroupwareParser,
  ICalendarCodec,
  IndexOptions,
  RecurrenceExpander,
  TimeZoneSource,
  VCardCodec,
} from '../codec.ts'
import type { JCal, JCalComponent, JCalProperty, VCardDocument, VCardVersion } from '../content-line.ts'
import { GroupwareError } from '../errors.ts'
import type { ItipMethodName, JSCalendarEvent } from '../jscalendar.ts'
import type { Card } from '../jscontact.ts'
import type { ParsedCalendar, ParsedCard, ParsedItip } from '../parsed.ts'
import { CALENDAR_COMPONENTS, calendarIndex } from './cal-index.ts'
import { cardIndex } from './card-index.ts'
import { parseICalendar, serializeICalendar } from './icalendar.ts'
import { toJSCalendar } from './jscal-in.ts'
import { fromJSCalendar } from './jscal-out.ts'
import { fromJSContact } from './jscontact-out.ts'
import { toJSContact } from './jscontact-in.ts'
import { invalid } from './lines.ts'
import { recurrenceExpander } from '../expand/expander.ts'
import { withVTimezones } from '../expand/zones.ts'
import { ianaZoneFor, intlTimeZones, localMs } from './timezones.ts'
import { parseVCard, serializeVCard } from './vcard.ts'

export interface CodecOptions {
  /**
   * Recurring events index every instance in the window, and RDATEs are told from rule instances. Default: D2's
   * `recurrenceExpander`; null indexes the first instance, RDATEs and overrides only.
   */
  readonly expander?: RecurrenceExpander | null
}

/** The object's own VTIMEZONEs resolve the TZIDs no IANA zone names (RFC 7809 §3). */
const zonesOf = (ical: JCal, opts: IndexOptions): IndexOptions => ({
  ...opts,
  timeZones: withVTimezones(ical, opts.timeZones ?? intlTimeZones),
})

const ITIP_METHODS: ReadonlySet<string> = new Set([
  'PUBLISH',
  'REQUEST',
  'REPLY',
  'ADD',
  'CANCEL',
  'REFRESH',
  'COUNTER',
  'DECLINECOUNTER',
])

const expanderOf = (options: CodecOptions): RecurrenceExpander | null =>
  options.expander === undefined ? recurrenceExpander : options.expander

/** The JSCalendar events and the index of an object from one conversion: the index needs the events too. */
function indexed(ical: JCal, opts: IndexOptions, expander: RecurrenceExpander | null) {
  const o = zonesOf(ical, opts)
  const events = toJSCalendar(ical, o.timeZones).events
  return { events, index: calendarIndex(ical, o, { ...(expander ? { expander } : {}), events }) }
}

export function createICalendarCodec(options: CodecOptions = {}): ICalendarCodec {
  const expander = expanderOf(options)
  // One per event, asked once per override: its zones are built (and their budget spent) once, not per override.
  const series = new WeakMap<JSCalendarEvent, { timeZones: TimeZoneSource; ruleOnly: JSCalendarEvent }>()
  const seriesOf = (event: JSCalendarEvent) => {
    let s = series.get(event)
    if (s === undefined) {
      const { recurrenceOverrides: _o, iCalendar, ...rest } = event
      // The VTIMEZONEs go only into `timeZones`: left in the event, every expansion would build its own zones again.
      const { components, ...ical } = iCalendar ?? { name: 'vevent' }
      const ruleOnly: JSCalendarEvent = iCalendar ? { ...rest, iCalendar: ical } : rest
      s = { timeZones: withVTimezones(['vcalendar', [], components ?? []], intlTimeZones), ruleOnly }
      series.set(event, s)
    }
    return s
  }
  const isRuleInstance = expander
    ? (event: JSCalendarEvent, rid: string) => {
        const { timeZones, ruleOnly } = seriesOf(event)
        // The instance starts at the UTC instant of `rid`: an hour either side absorbs a DST gap, and the search
        // needs no instance limit, which a minutely rule would pass in a wider range.
        const at = (event.timeZone === undefined ? null : timeZones.toUtc(event.timeZone, rid)) ?? localMs(rid)
        for (const inst of expander.expand(
          ruleOnly,
          { start: at - 3600_000, end: at + 3600_000 },
          { floatingTimeZone: 'Etc/UTC', limit: Number.POSITIVE_INFINITY, timeZones },
        ))
          if (inst.recurrenceId === rid) return true
        return false
      }
    : undefined
  return {
    parse: parseICalendar,
    serialize: serializeICalendar,
    toJSCalendar: (ical) => toJSCalendar(ical, withVTimezones(ical, intlTimeZones)),
    fromJSCalendar: (events, opts = {}) =>
      fromJSCalendar(events, { ...opts, ...(isRuleInstance ? { isRuleInstance } : {}) }),
    index: (ical, opts) => indexed(ical, opts, expander).index,
  }
}

export const icalendarCodec: ICalendarCodec = createICalendarCodec()

export const vcardCodec: VCardCodec = {
  parse: parseVCard,
  serialize: (doc: VCardDocument, version?: VCardVersion) => serializeVCard(doc, version),
  toJSContact,
  fromJSContact: (card: Card, version: VCardVersion) => fromJSContact(card, version),
  index: cardIndex,
}

const prop = (c: JCalComponent, name: string): JCalProperty | undefined => c[1].find((p) => p[0] === name)

/** The object-resource rules of RFC 4791 §4.1 and RFC 5545 §3.6; `itip` relaxes those RFC 5546 relaxes. */
function validateCalendar(ical: JCal, itip: boolean): JCalComponent[] {
  const comps = ical[2].filter((c) => c[0] !== 'vtimezone')
  if (comps.length === 0) throw invalid('required', 'no calendar component')
  const kind = (comps[0] as JCalComponent)[0]
  if (comps.some((c) => c[0] !== kind))
    throw invalid('mixed-components', 'more than one component type in one resource')
  if (!CALENDAR_COMPONENTS.includes(kind.toUpperCase() as (typeof CALENDAR_COMPONENTS)[number]))
    throw new GroupwareError('GW_UNSUPPORTED', `component ${kind.toUpperCase()} is not supported`)
  const uids = new Set(comps.map((c) => prop(c, 'uid')?.[3]))
  if (uids.has(undefined)) throw invalid('required', `${kind.toUpperCase()} without UID`)
  if (comps.some((c) => c[1].filter((p) => p[0] === 'uid').length > 1))
    throw invalid('uid', `${kind.toUpperCase()} with more than one UID`)
  if (uids.size > 1) throw invalid('uid', 'more than one UID in one resource')
  const rids = comps.map((c) => {
    const r = prop(c, 'recurrence-id')
    return r ? String(r[3]) : null
  })
  if (new Set(rids).size !== rids.length) throw invalid('recurrence', 'two components with the same RECURRENCE-ID')
  for (const c of comps) {
    if (kind === 'vevent' && !itip && !prop(c, 'dtstart')) throw invalid('required', 'VEVENT without DTSTART')
    if (prop(c, 'dtend') && prop(c, 'duration'))
      throw invalid('date', `${kind.toUpperCase()} with both DTEND and DURATION`)
    if (kind === 'vtodo' && prop(c, 'due') && prop(c, 'duration'))
      throw invalid('date', 'VTODO with both DUE and DURATION')
  }
  const defined = new Set(ical[2].filter((c) => c[0] === 'vtimezone').map((c) => String(prop(c, 'tzid')?.[3])))
  const check = (c: JCalComponent) => {
    for (const p of c[1]) {
      const tzid = p[1].tzid
      if (typeof tzid === 'string' && !defined.has(tzid) && ianaZoneFor(tzid) === null)
        throw invalid('timezone', `TZID ${tzid} is neither an IANA zone nor defined by a VTIMEZONE`)
    }
    for (const sub of c[2]) check(sub)
  }
  for (const c of comps) check(c)
  return comps
}

/** The parse-and-validate entry DAV and JMAP call before `GroupwareStore.put`. */
export function createGroupwareParser(options: CodecOptions = {}): GroupwareParser {
  const expander = expanderOf(options)
  function parseObject(kind: 'calendar', bytes: Uint8Array, name: string, opts: IndexOptions): ParsedCalendar
  function parseObject(kind: 'addressbook', bytes: Uint8Array, name: string, opts: IndexOptions): ParsedCard
  function parseObject(
    kind: 'calendar' | 'addressbook',
    bytes: Uint8Array,
    name: string,
    opts: IndexOptions,
  ): ParsedCalendar | ParsedCard {
    if (kind === 'addressbook') {
      const vcard = parseVCard(bytes)
      if (vcard.card[1].filter((p) => p[0] === 'uid').length > 1) throw invalid('uid', 'vCard with more than one UID')
      return { kind, index: cardIndex(vcard, name), vcard, card: toJSContact(vcard) }
    }
    const ical = parseICalendar(bytes)
    if (ical[1].some((p) => p[0] === 'method')) throw invalid('method', 'a stored calendar object has no METHOD')
    validateCalendar(ical, false)
    return { kind, ical, ...indexed(ical, opts, expander) }
  }
  return {
    parseObject,
    parseItip(bytes, opts): ParsedItip {
      const ical = parseICalendar(bytes)
      const method = String(ical[1].find((p) => p[0] === 'method')?.[3] ?? '').toUpperCase()
      if (!method) throw invalid('method', 'an iTIP message needs METHOD')
      if (!ITIP_METHODS.has(method))
        throw new GroupwareError('GW_UNSUPPORTED', `iTIP method ${method} is not supported`)
      validateCalendar(ical, true)
      return { method: method as ItipMethodName, ical, ...indexed(ical, opts, expander) }
    },
  }
}

export const groupwareParser: GroupwareParser = createGroupwareParser()
