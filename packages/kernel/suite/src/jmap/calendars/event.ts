import {
  GroupwareError,
  intlTimeZones,
  type JSCalendarEvent,
  type RecurrenceExpander,
  type StoredObject,
} from '#groupware'
import { eventMeetingOf, VIDEO_PROPERTY } from '../../booking/video.ts'
import { calAddress } from '../../dav/scheduling/itip.ts'
import { isObject } from '../args.ts'
import { terms } from '../contacts.ts'
import { MethodError } from '../errors.ts'
import { applyPatch } from '../standard.ts'
import { LOCAL_DATE_TIME, span, zonedToUtc } from './time.ts'

/** A CalendarEvent or JSCalendar Event as JSON. */
export type EventJson = Record<string, unknown>

/**
 * Ids of single instances (draft-35 §5.11 synthetic ids, and stored stand-alone instances that share a resource):
 * `X` + base64url of `<object id>\n<recurrence id>`. Store object ids start with `O`, so the two never meet.
 */
export const instanceId = (base: string, rid: string) => `X${Buffer.from(`${base}\n${rid}`).toString('base64url')}`

export function parseEventId(id: string): { readonly base: string; readonly rid: string | null } {
  if (id.startsWith('X')) {
    const s = Buffer.from(id.slice(1), 'base64url').toString()
    const at = s.indexOf('\n')
    if (at > 0 && LOCAL_DATE_TIME.test(s.slice(at + 1))) return { base: s.slice(0, at), rid: s.slice(at + 1) }
  }
  return { base: id, rid: null }
}

export interface StoredEvent {
  /** The JMAP id: the object id, or an instance id for one of several stand-alone instances. */
  readonly id: string
  readonly object: StoredObject
  readonly event: EventJson
  /** Index in the resource's event list (`ParsedCalendar.events`). */
  readonly index: number
}

/**
 * The CalendarEvents of a stored calendar resource: its main event (the object id), or its stand-alone instances
 * (RFC 5545 §3.8.4.4 without a master: one keeps the object id, several get instance ids). VTODO and others have none.
 */
export function eventsOf(o: StoredObject): StoredEvent[] {
  if (o.parsed?.kind !== 'calendar') return []
  const events = o.parsed.events as unknown as EventJson[]
  const main = events.findIndex((e) => !e.recurrenceId)
  if (main >= 0) return [{ id: o.id, object: o, event: events[main] as EventJson, index: main }]
  if (events.length === 1) return [{ id: o.id, object: o, event: events[0] as EventJson, index: 0 }]
  return events.map((event, index) => ({ id: instanceId(o.id, String(event.recurrenceId)), object: o, event, index }))
}

/** The form calendar addresses compare in: DAV scheduling's `calAddress`, so one invitation matches in both protocols. */
export const normalAddress = (a: string) => calAddress(a)

/** draft-35 §5 `isOrigin`: no organizer, or one of the account's own addresses. */
export function isOrigin(event: EventJson, mine: ReadonlySet<string>): boolean {
  return typeof event.organizerCalendarAddress !== 'string' || mine.has(normalAddress(event.organizerCalendarAddress))
}

/** The CalendarEvent of a stored event (draft-35 §5): JSCalendar plus id, calendarIds and the server-set flags. */
export function eventView(e: StoredEvent, mine: ReadonlySet<string>): EventJson {
  return {
    id: e.id,
    calendarIds: { [e.object.collection]: true },
    ...e.event,
    ...(eventMeetingOf(e.event as unknown as JSCalendarEvent) === null ? {} : { [VIDEO_PROPERTY]: true }),
    isOrigin: isOrigin(e.event, mine),
    isDraft: e.event.isDraft ?? false,
    useDefaultAlerts: e.event.useDefaultAlerts ?? false,
  }
}

/** Drops every `iCalendar` conversion property (draft-35 §5.7: returned only when asked for). */
export function withoutICalendar(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutICalendar)
  if (!isObject(v)) return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) if (k !== 'iCalendar') out[k] = withoutICalendar(x)
  return out
}

/**
 * RFC 8984 §4.4.6: only the server that sends a scheduling message changes a participant's `scheduleStatus`, so a
 * client's is ignored and `stored`'s kept.
 */
export function withStoredScheduleStatus(e: EventJson, stored: EventJson | null): EventJson {
  if (!isObject(e.participants)) return e
  const was = stored && isObject(stored.participants) ? stored.participants : {}
  const participants: Record<string, unknown> = {}
  for (const [id, p] of Object.entries(e.participants)) {
    if (!isObject(p)) {
      participants[id] = p
      continue
    }
    const kept = { ...p }
    delete kept.scheduleStatus
    const status = isObject(was[id]) ? was[id].scheduleStatus : undefined
    participants[id] = status === undefined ? kept : { ...kept, scheduleStatus: status }
  }
  return { ...e, participants }
}

export const isRecurring = (e: EventJson) =>
  isObject(e.recurrenceRule) || (isObject(e.recurrenceOverrides) && Object.keys(e.recurrenceOverrides).length > 0)

/** Applies a JSCalendar PatchObject; a patch that does not fit the event is ignored on read. */
function patched(e: EventJson, patch: Readonly<Record<string, unknown>>): EventJson {
  try {
    return applyPatch(e, patch)
  } catch {
    return e
  }
}

/**
 * One occurrence of a recurring event as draft-35 §5.7 shows a synthetic id: the override applied, `start` and
 * `recurrenceId` set, the rule and overrides null. Null for an excluded occurrence.
 */
export function occurrence(base: EventJson, rid: string): EventJson | null {
  const ov = isObject(base.recurrenceOverrides) ? base.recurrenceOverrides[rid] : undefined
  if (isObject(ov) && ov.excluded === true) return null
  const { recurrenceRule: _r, excludedRecurrenceRules: _x, recurrenceOverrides: _o, ...rest } = base
  const inst = patched(
    {
      ...rest,
      recurrenceId: rid,
      ...(typeof base.timeZone === 'string' ? { recurrenceIdTimeZone: base.timeZone } : {}),
      start: rid,
    },
    isObject(ov) ? ov : {},
  )
  return { ...inst, recurrenceRule: null, recurrenceOverrides: null }
}

export interface Occurrence {
  readonly rid: string | null
  readonly start: number
  readonly end: number
  readonly event: EventJson
}

const overlaps = (s: { start: number; end: number }, r: { start: number; end: number }) =>
  s.end > r.start && s.start < r.end

/** Instances overlapping `range` without the expander: the event itself and each override. */
function knownOccurrences(event: EventJson, range: { start: number; end: number }, floating: string): Occurrence[] {
  const zone = typeof event.timeZone === 'string' ? event.timeZone : floating
  const out: Occurrence[] = []
  const first = span(String(event.start), zone, event.duration)
  if (overlaps(first, range)) out.push({ rid: (event.recurrenceId as string) ?? null, ...first, event })
  if (isObject(event.recurrenceOverrides))
    for (const rid of Object.keys(event.recurrenceOverrides)) {
      const inst = occurrence(event, rid)
      if (!inst) continue
      const s = span(String(inst.start), zone, inst.duration)
      if (overlaps(s, range)) out.push({ rid, ...s, event: inst })
    }
  return out
}

const DAY = 86_400_000

const limitError = (err: unknown) =>
  err instanceof GroupwareError && err.code === 'GW_LIMIT' ? new MethodError('cannotCalculateOccurrences') : err

/**
 * The occurrences of an event overlapping `range` (UTC ms), ascending; floating times are read in `floating`. A
 * recurring event needs the expander; past `limit` instances, or without one, `cannotCalculateOccurrences`.
 */
export function occurrences(
  event: EventJson,
  range: { start: number; end: number },
  floating: string,
  expander: RecurrenceExpander | undefined,
  limit: number,
): Occurrence[] {
  if (!isRecurring(event) || (!expander && !isObject(event.recurrenceRule)))
    return knownOccurrences(event, range, floating).toSorted((a, b) => a.start - b.start)
  if (!expander) throw new MethodError('cannotCalculateOccurrences', 'recurrence expansion is not available')
  try {
    return [
      ...expander.expand(event as never, range, { floatingTimeZone: floating, limit, timeZones: intlTimeZones }),
    ].map((i) => ({
      rid: i.recurrenceId,
      start: i.utcStart,
      end: i.utcEnd,
      event: { ...(i.event as unknown as EventJson), recurrenceRule: null, recurrenceOverrides: null },
    }))
  } catch (err) {
    throw limitError(err)
  }
}

/**
 * Whether any occurrence overlaps `range` (draft-35 §5.11.1 `after`/`before`). The expander is lazy, so the first
 * instance answers. Without it a rule's own instances are unknown: then the event matches when a known instance
 * overlaps or it starts before the range ends.
 */
export function inRange(
  event: EventJson,
  range: { start: number; end: number },
  floating: string,
  expander: RecurrenceExpander | undefined,
): boolean {
  if (!isRecurring(event)) return knownOccurrences(event, range, floating).length > 0
  if (!expander) {
    if (knownOccurrences(event, range, floating).length) return true
    const zone = typeof event.timeZone === 'string' ? event.timeZone : floating
    return isObject(event.recurrenceRule) && span(String(event.start), zone, event.duration).start < range.end
  }
  try {
    for (const _ of expander.expand(event as never, range, {
      floatingTimeZone: floating,
      limit: 100_000,
      timeZones: intlTimeZones,
    }))
      return true
    return false
  } catch (err) {
    throw limitError(err)
  }
}

/** Whether the event's rule (not an RDATE or override) produces `rid`; true without the expander when it has a rule. */
export function isRuleInstance(event: EventJson, rid: string, expander: RecurrenceExpander | undefined): boolean {
  if (!isObject(event.recurrenceRule)) return false
  if (!expander) return true
  const { recurrenceOverrides: _o, ...rule } = event
  return instanceAt(rule, rid, expander) !== null
}

function instanceAt(event: EventJson, rid: string, expander: RecurrenceExpander): EventJson | null {
  // the instance at its own recurrence id; floating ids read the same in any zone, so UTC serves
  const zone = typeof event.timeZone === 'string' ? event.timeZone : 'Etc/UTC'
  const t = zonedToUtc(rid, zone)
  for (const i of expander.expand(
    event as never,
    { start: t - DAY, end: t + DAY },
    {
      floatingTimeZone: zone,
      limit: 10_000,
      timeZones: intlTimeZones,
    },
  ))
    if (i.recurrenceId === rid) return i.event as unknown as EventJson
  return null
}

/**
 * The occurrence an instance id names (draft-35 §5.7). An overridden one comes from its override; otherwise the
 * expander must produce `rid` (so a made-up id is not found) and its instance is shown, THISANDFUTURE changes
 * included. Without the expander any `rid` of a rule is believed.
 */
export function occurrenceOf(base: EventJson, rid: string, expander: RecurrenceExpander | undefined): EventJson | null {
  const overridden = isObject(base.recurrenceOverrides) && rid in base.recurrenceOverrides
  if (overridden || !expander) return occurrence(base, rid)
  const inst = instanceAt(base, rid, expander)
  return inst ? { ...inst, recurrenceId: rid, recurrenceRule: null, recurrenceOverrides: null } : null
}

const strings = (v: unknown, keys: readonly string[] | null): string[] => {
  if (typeof v === 'string') return keys === null ? [v.toLowerCase()] : []
  if (Array.isArray(v)) return v.flatMap((x) => strings(x, keys))
  if (!isObject(v)) return []
  return Object.entries(v).flatMap(([k, x]) =>
    keys === null || keys.includes(k) ? strings(x, null) : isObject(x) ? strings(x, keys) : [],
  )
}

/** Values of `property` in the event and in each override (whole or by pointer), lower-cased. */
function texts(e: EventJson, property: string, keys: readonly string[] | null): string[] {
  const out = strings(e[property], keys)
  if (isObject(e.recurrenceOverrides))
    for (const ov of Object.values(e.recurrenceOverrides))
      if (isObject(ov))
        for (const [path, v] of Object.entries(ov))
          if (path === property || path.startsWith(`${property}/`)) out.push(...strings(v, keys))
  return out
}

const PEOPLE = ['name', 'email', 'calendarAddress']

function owners(e: EventJson): string[] {
  const all = [e.participants, ...(isObject(e.recurrenceOverrides) ? Object.values(e.recurrenceOverrides) : [])]
  return all.flatMap((p) =>
    isObject(p) ? Object.values(p).flatMap((x) => (isObject(x) && x.isOwner === true ? strings(x, PEOPLE) : [])) : [],
  )
}

/** The searchable text of each draft-35 §5.11.1 string condition. */
export function eventTexts(e: EventJson): Record<string, string[]> {
  const out: Record<string, string[]> = {
    title: texts(e, 'title', null),
    description: texts(e, 'description', null),
    location: [...texts(e, 'locations', ['name']), ...texts(e, 'virtualLocations', ['name'])],
    participant: texts(e, 'participants', PEOPLE),
    owner: owners(e),
  }
  out.text = [
    ...Object.values(out).flat(),
    ...Object.keys(isObject(e.keywords) ? e.keywords : {}).map((k) => k.toLowerCase()),
  ]
  return out
}

export const matchesText = (haystack: readonly string[], query: string) =>
  terms(query).every((t) => haystack.some((h) => h.includes(t)))
