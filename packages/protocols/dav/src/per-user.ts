import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  type Alert,
  type Etag,
  fromJSCalendar,
  type GroupwareParser,
  groupwareParser,
  icalendarCodec,
  type JCal,
  type JCalComponent,
  type JCalProperty,
  type JSCalendarEvent,
  type ParsedCalendar,
  type StoredObject,
  toJSCalendar,
} from 'haraka-suite/groupware'
import type { GroupwareView, PerUserEvent } from 'haraka-suite/store'

/**
 * Per-user calendar data over CalDAV (docs/reference/sharing.md §4). A sharee reads the owner's stored iCalendar
 * with the owner's VALARMs replaced by its own alerts and TRANSP from its own freeBusyStatus; a PUT that changes only
 * those parts is the sharee's per-user row, anything else is the event's.
 */

const SCHEDULED = new Set(['vevent', 'vtodo', 'vjournal'])
/** What a sharee's PUT may differ in and still be a per-user change: its alarms, its TRANSP and the stamp. */
const PER_USER_PROPS = new Set(['transp', 'dtstamp'])

type Json = unknown

/** Object keys sorted, arrays of properties and components in a stable order: equal content, equal value. */
function canonical(v: Json): Json {
  if (Array.isArray(v)) return v.map(canonical)
  if (v !== null && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, canonical(x)]),
    )
  return v
}

const sorted = (items: readonly Json[]) =>
  items.map((i) => JSON.stringify(canonical(i))).sort((a, b) => (a < b ? -1 : 1))

/** A component without what a sharee keeps for itself. */
function sharedPart(c: JCalComponent): Json {
  if (!SCHEDULED.has(c[0])) return [c[0], sorted(c[1]), sorted(c[2].map(sharedPart))]
  return [
    c[0],
    sorted(c[1].filter((p) => !PER_USER_PROPS.has(p[0]))),
    sorted(c[2].filter((s) => s[0] !== 'valarm').map(sharedPart)),
  ]
}

/** `next` differs from `before` only in alarms, TRANSP and DTSTAMP. */
export function perUserOnly(before: JCal, next: JCal): boolean {
  return isDeepStrictEqual(sorted(before[2].map(sharedPart)), sorted(next[2].map(sharedPart)))
}

const ridOf = (c: JCalComponent): string => String(c[1].find((p) => p[0] === 'recurrence-id')?.[3] ?? '')
const transpOf = (c: JCalComponent | undefined): string =>
  String(c?.[1].find((p) => p[0] === 'transp')?.[3] ?? 'OPAQUE').toUpperCase()
const scheduled = (ical: JCal) => ical[2].filter((c) => SCHEDULED.has(c[0]))
const UNSCHEDULED = new Set(['rrule', 'rdate', 'exdate', 'recurrence-id'])

/** RFC 5545 VALARMs as JSCalendar alerts (draft-ietf-calext-jscalendar-icalendar), through the groupware codec. */
export function alertsOf(c: JCalComponent): Record<string, Alert> {
  const alarms = c[2].filter((s) => s[0] === 'valarm')
  if (!alarms.length) return {}
  const event: JCalComponent = ['vevent', c[1].filter((p) => !UNSCHEDULED.has(p[0])), alarms]
  return { ...toJSCalendar(['vcalendar', [], [event]]).events[0]?.alerts }
}

/** JSCalendar alerts as VALARMs. */
export function alarmsOf(alerts: Readonly<Record<string, Alert>>): JCalComponent[] {
  if (!Object.keys(alerts).length) return []
  const event = { '@type': 'Event', uid: 'alerts', start: '2000-01-01T00:00:00', alerts } as unknown as JSCalendarEvent
  const comps = fromJSCalendar([event])[2]
  return comps.find((c) => c[0] === 'vevent')?.[2].filter((s) => s[0] === 'valarm') ?? []
}

/** The JSCalendar recurrence id of an override component (`recurrenceOverrides` key), as JMAP keys per-user overrides. */
function overrideKey(ical: JCal, override: JCalComponent): string {
  const master = scheduled(ical).find((c) => ridOf(c) === '' && c[0] === override[0])
  if (master) {
    const strip = (c: JCalComponent): JCalComponent => [c[0], c[1], []]
    const [event] = toJSCalendar(['vcalendar', [], [strip(master), strip(override)]]).events
    const keys = Object.keys(event?.recurrenceOverrides ?? {})
    if (event && keys.length === 1) return keys[0] as string
  }
  return ridOf(override).replace(/Z$/, '')
}

const freeBusyOf = (transp: string): 'free' | 'busy' => (transp === 'TRANSPARENT' ? 'free' : 'busy')
const transpFor = (fb: string): string => (fb === 'free' ? 'TRANSPARENT' : 'OPAQUE')

/**
 * The sharee's per-user row from the iCalendar it PUT: its alerts per component, and freeBusyStatus where its TRANSP
 * differs from the owner's (`before`).
 */
export function perUserRow(before: JCal | null, next: JCal): PerUserEvent {
  let row: { alerts?: Record<string, Alert>; freeBusyStatus?: 'free' | 'busy' } = {}
  const overrides: Record<string, { alerts: Record<string, Alert>; freeBusyStatus?: 'free' | 'busy' }> = {}
  const old = before ? scheduled(before) : []
  for (const c of scheduled(next)) {
    const was = old.find((o) => o[0] === c[0] && ridOf(o) === ridOf(c))
    const own = {
      alerts: alertsOf(c),
      ...(was !== undefined && transpOf(was) !== transpOf(c) && { freeBusyStatus: freeBusyOf(transpOf(c)) }),
    }
    if (ridOf(c) === '') row = own
    else overrides[overrideKey(next, c)] = own
  }
  return {
    useDefaultAlerts: false,
    ...row,
    ...(Object.keys(overrides).length && { overrides: overrides as PerUserEvent['overrides'] }),
  } as PerUserEvent
}

/** A row that keeps something: alerts, a freeBusyStatus or an override. */
export const hasPerUserData = (row: PerUserEvent): boolean =>
  Object.keys(row.alerts ?? {}).length > 0 || row.freeBusyStatus !== undefined || row.overrides !== undefined

/**
 * What a sharee's change writes into the owner's event: its content with the owner's alarms and TRANSP kept from
 * `before` (none on a new event: a sharee's alarms are its own).
 */
export function ownerPart(before: JCal | null, next: JCal): JCal {
  const old = before ? scheduled(before) : []
  const comps = next[2].map((c): JCalComponent => {
    if (!SCHEDULED.has(c[0])) return c
    const was = old.find((o) => o[0] === c[0] && ridOf(o) === ridOf(c))
    const transp = was?.[1].find((p) => p[0] === 'transp')
    const props = c[1].filter((p) => p[0] !== 'transp')
    return [
      c[0],
      transp ? [...props, transp] : was ? props : c[1],
      [...c[2].filter((s) => s[0] !== 'valarm'), ...(was?.[2].filter((s) => s[0] === 'valarm') ?? [])],
    ]
  })
  return [next[0], next[1], comps]
}

/** The owner's iCalendar as a sharee sees it: the sharee's alarms and TRANSP in place of the owner's. */
export function withPerUser(ical: JCal, row: PerUserEvent | undefined): JCal {
  const comps = ical[2].map((c): JCalComponent => {
    if (!SCHEDULED.has(c[0])) return c
    const own = ridOf(c) === '' ? row : row?.overrides?.[overrideKey(ical, c)]
    const fb = own?.freeBusyStatus ?? (ridOf(c) === '' ? undefined : row?.freeBusyStatus)
    const props: JCalProperty[] = fb
      ? [...c[1].filter((p) => p[0] !== 'transp'), ['transp', {}, 'text', transpFor(fb)] as JCalProperty]
      : [...c[1]]
    return [c[0], props, [...c[2].filter((s) => s[0] !== 'valarm'), ...alarmsOf(own?.alerts ?? {})]]
  })
  return [ical[0], ical[1], comps]
}

const originals = new WeakMap<StoredObject, StoredObject>()

/** The object as stored, under a sharee's overlaid copy: its ETag for If-Match on writes, the owner's alarms. */
export const original = (o: StoredObject): StoredObject => originals.get(o) ?? o

const isCalendar = (o: StoredObject) => o.contentType.toLowerCase().startsWith('text/calendar')

function overlaid<T extends StoredObject>(o: T, row: PerUserEvent | undefined, parser: GroupwareParser): T {
  const etag = `${o.etag}-${createHash('sha256')
    .update(JSON.stringify(canonical(row ?? null)))
    .digest('base64url')
    .slice(0, 12)}` as Etag
  let out: T = { ...o, etag }
  const ical = (o.parsed as ParsedCalendar | undefined)?.ical ?? (o.data ? icalendarCodec.parse(o.data) : undefined)
  if (ical) {
    const merged = withPerUser(ical, row)
    const data = icalendarCodec.serialize(merged)
    out = {
      ...out,
      size: data.byteLength,
      ...(o.data && { data }),
      // the events and the index carry alarms too: parsed again from the user's copy
      ...(o.parsed && {
        parsed: parser.parseObject('calendar', data, o.name, { window: (o.parsed as ParsedCalendar).index.window }),
      }),
    }
  }
  originals.set(out, o)
  return out
}

/** A sharee's view whose calendar objects carry the sharee's per-user data; the owner's view as it is. */
export function perUserOverlay(view: GroupwareView, parser: GroupwareParser = groupwareParser): GroupwareView {
  if (view.isOwner) return view
  const overlay = async <T extends StoredObject>(page: readonly T[]): Promise<T[]> => {
    const cal = page.filter(isCalendar)
    const rows = cal.length ? await view.perUser(cal.map((o) => o.id)) : new Map()
    return page.map((o) => (isCalendar(o) ? overlaid(o, rows.get(o.id), parser) : o))
  }
  return {
    ...view,
    async *get(collection, names, fields, signal) {
      for await (const page of view.get(collection, names, fields, signal)) yield await overlay(page)
    },
    async getById(ids, fields, signal) {
      return overlay(await view.getById(ids, fields, signal))
    },
    async *query(q, fields, signal) {
      for await (const page of view.query(q, fields, signal)) yield await overlay(page)
    },
  }
}
