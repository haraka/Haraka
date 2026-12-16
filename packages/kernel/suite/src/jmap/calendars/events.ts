import { randomUUID } from 'node:crypto'
import { type Cancellable, hasRights } from 'haraka/core'
import type { GroupwareView, PerUserEvent } from '#store'
import { isView, rightsOn } from '../share.ts'
import type { JCal } from '#groupware'
import {
  type Collection,
  type CollectionId,
  type Etag,
  GroupwareError,
  type GroupwareStore,
  type JSCalendarEvent,
  type ObjectId,
  type ParsedCalendar,
  type RecurrenceExpander,
  type StoredObject,
} from '#groupware'
import { type Args, isObject, optBool, optInt, optObject, optStr, optStrList, optUint, str } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import { blobBytes } from '../blob.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import type { JmapPrincipal } from '../protocol.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  patchedProperties,
  SetResult,
  setArgs,
} from '../standard.ts'
import {
  type EventJson,
  eventsOf,
  eventTexts,
  eventView,
  inRange,
  instanceId,
  isOrigin,
  isRecurring,
  matchesText,
  normalAddress,
  isRuleInstance,
  occurrenceOf,
  occurrences,
  parseEventId,
  type StoredEvent,
  withoutICalendar,
} from './event.ts'
import { type Groupware, gwChanges, gwState, gwTry, parseGwState, visibleCollections } from './gw.ts'
import {
  durationMs,
  formatDuration,
  isZone,
  LOCAL_DATE_TIME,
  localMs,
  parseDuration,
  span,
  toUtcDate,
  UTC_DATE_TIME,
  utcToZoned,
  zonedToUtc,
} from './time.ts'

/** draft-35 §5.4: what each sharee keeps for itself (`PerUserEvent`); the owner's values live in the event. */
const PER_USER = ['keywords', 'color', 'freeBusyStatus', 'useDefaultAlerts', 'alerts'] as const

/**
 * A sharee's view of an event: its own keywords, colour and free/busy status where it set them, else the
 * owner's; its own alerts only (the owner's alarms are not the sharee's).
 */
export function withPerUser(e: EventJson, mine: PerUserEvent | undefined): EventJson {
  const out: EventJson = { ...e, useDefaultAlerts: mine?.useDefaultAlerts ?? false }
  delete out.alerts
  if (mine?.alerts) out.alerts = mine.alerts
  for (const k of ['keywords', 'color', 'freeBusyStatus'] as const) if (mine?.[k] !== undefined) out[k] = mine[k]
  return out
}

const perUserOf = (e: EventJson): PerUserEvent =>
  Object.fromEntries(PER_USER.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])) as PerUserEvent

/** Instances one expandRecurrences query may return in all, as one event's expansion is limited to. */
export const MAX_EXPANDED_OCCURRENCES = 10_000
export const CALENDARS = 'urn:ietf:params:jmap:calendars'
export const CALENDARS_PARSE = 'urn:ietf:params:jmap:calendars:parse'
const CALENDAR_TYPE = 'text/calendar; charset=utf-8'

/** draft-35 §1.5.1 account limits. */
export interface CalendarLimits {
  readonly minDateTime: string
  readonly maxDateTime: string
  readonly maxExpandedQueryDuration: string
  readonly maxParticipantsPerEvent: number | null
}

export const DEFAULT_CALENDAR_LIMITS: CalendarLimits = {
  minDateTime: '1900-01-01T00:00:00Z',
  maxDateTime: '2199-12-31T23:59:59Z',
  maxExpandedQueryDuration: 'P400D',
  // CalDAV's MAX_EVENT_ATTENDEES, the owner not counted: invitations by either protocol are no way around the other's
  maxParticipantsPerEvent: 100,
}

/** A participants map as `[id, address]` pairs; an entry without a calendar address has none. */
const addressed = (participants: Readonly<Record<string, unknown>>): [string, string | null][] =>
  Object.entries(participants).map(([id, p]) => [
    id,
    isObject(p) && typeof p.calendarAddress === 'string' ? normalAddress(p.calendarAddress) : null,
  ])

const OVERRIDE_PARTICIPANT = /^participants\/([^/]+)(\/calendarAddress)?$/

/** The participants a recurrence override adds or replaces: its `participants` map or `participants/<id>` patches. */
function overrideParticipants(override: Readonly<Record<string, unknown>>): [string, string | null][] {
  const out: [string, string | null][] = []
  for (const [key, value] of Object.entries(override)) {
    if (key === 'participants' && isObject(value)) {
      for (const entry of addressed(value)) out.push(entry)
      continue
    }
    const m = OVERRIDE_PARTICIPANT.exec(key)
    if (!m) continue
    const address = m[2] ? value : isObject(value) ? value.calendarAddress : undefined
    out.push([m[1] as string, typeof address === 'string' ? normalAddress(address) : null])
  }
  return out
}

/**
 * The participants an event invites, as CalDAV counts attendees across the master and its overrides: each address
 * once, but one whose address is the organizer's or the account owner's. A client's `isOwner` or `roles.owner` decides
 * nothing: it could flag every participant. Entries of one map with the same address each count.
 */
function invitees(e: EventJson, owners: ReadonlySet<string>): number {
  const organizer = typeof e.organizerCalendarAddress === 'string' ? normalAddress(e.organizerCalendarAddress) : null
  const known = new Set<string>()
  let count = 0
  let excluded = false
  const tally = (entries: readonly [string, string | null][]) => {
    const here: string[] = []
    for (const [id, address] of entries) {
      if (known.has(address ?? `#${id}`)) continue
      here.push(`#${id}`)
      if (address !== null) here.push(address)
      if (!excluded && address !== null && (address === organizer || owners.has(address))) excluded = true
      else count++
    }
    for (const k of here) known.add(k)
  }
  if (isObject(e.participants)) tally(addressed(e.participants))
  if (isObject(e.recurrenceOverrides))
    for (const override of Object.values(e.recurrenceOverrides))
      if (isObject(override)) tally(overrideParticipants(override))
  return count
}

/** Never stored in the iCalendar: the store or the request supplies them. */
const JMAP_ONLY = ['id', 'calendarIds', 'isOrigin', 'baseEventId', 'utcStart', 'utcEnd']
/** draft-35 §5.9: not allowed in a `recurrenceOverrides` PatchObject. */
const NOT_IN_OVERRIDES = [
  'id',
  'baseEventId',
  'calendarIds',
  'isOrigin',
  'isDraft',
  'utcStart',
  'utcEnd',
  'mayInviteSelf',
  'mayInviteOthers',
  'hideAttendees',
  'method',
]
/** draft-35 §5.4: changes to these alone do not raise `sequence`. */
const NOT_SCHEDULING = [
  'keywords',
  'color',
  'freeBusyStatus',
  'useDefaultAlerts',
  'alerts',
  'calendarIds',
  'isDraft',
  'updated',
  'sequence',
]
const BOOLEANS = ['showWithoutTime', 'isDraft', 'useDefaultAlerts', 'mayInviteSelf', 'mayInviteOthers', 'hideAttendees']
const MAPS = ['participants', 'locations', 'virtualLocations', 'links', 'alerts', 'keywords', 'categories', 'relatedTo']
const CONDITIONS = [
  'inCalendar',
  'after',
  'before',
  'text',
  'title',
  'description',
  'location',
  'owner',
  'participant',
  'uid',
]
const TEXT_CONDITIONS = ['text', 'title', 'description', 'location', 'owner', 'participant']
const SORTS = ['id', 'uid', 'start', 'created', 'updated']
/** draft-35 §5.13: null in a parsed event when asked for. */
const STORE_ONLY = ['id', 'baseEventId', 'calendarIds', 'isDraft', 'isOrigin']

/** The user's calendar addresses (draft-35 §3): every address the directory gives, wildcards aside. */
export const myAddresses = (p: JmapPrincipal) =>
  p.emails.filter((e) => !e.includes('*')).map((e) => `mailto:${e.toLowerCase()}`)

const resourceEvents = (o: StoredObject) => (o.parsed as ParsedCalendar).events as unknown as readonly EventJson[]

const pointerHead = (p: string) => (p.split('/')[0] as string).replaceAll('~1', '/').replaceAll('~0', '~')

interface Resolved {
  readonly stored: StoredEvent
  /** Set for an occurrence of a recurring event. */
  readonly rid: string | null
  readonly event: EventJson
}

/** An event id to its stored event, or to one occurrence of it (draft-35 §5.7 synthetic ids). */
function resolveId(
  id: string,
  objects: ReadonlyMap<string, StoredObject>,
  expander: RecurrenceExpander | undefined,
): Resolved | null {
  const { base, rid } = parseEventId(id)
  const o = objects.get(base)
  if (!o) return null
  const evs = eventsOf(o)
  const direct = evs.find((e) => e.id === id)
  if (direct) return { stored: direct, rid: null, event: direct.event }
  const main = evs.find((e) => e.id === base)
  if (rid === null || !main || !isRecurring(main.event)) return null
  const inst = occurrenceOf(main.event, rid, expander)
  return inst ? { stored: main, rid, event: inst } : null
}

export function eventMethods(
  resolve: AccountResolver,
  gw: Groupware,
  limits: CalendarLimits = DEFAULT_CALENDAR_LIMITS,
): [string, MethodSpec][] {
  const minMs = Date.parse(limits.minDateTime)
  const maxMs = Date.parse(limits.maxDateTime)
  const maxExpand = durationMs(
    parseDuration(limits.maxExpandedQueryDuration) as NonNullable<ReturnType<typeof parseDuration>>,
  )

  async function open(args: Args, ctx: MethodContext) {
    const account = await resolve(ctx, str(args, 'accountId'))
    const store = await gw.store(account, ctx.signal)
    const calendars = new Map((await visibleCollections(store, 'calendar', ctx.signal)).map((c) => [c.id as string, c]))
    return { account, store, calendars }
  }

  /** The objects behind `ids`, in visible calendars only. */
  async function objectsFor(
    store: GroupwareStore,
    ids: readonly string[],
    calendars: ReadonlyMap<string, Collection>,
    signal?: Cancellable,
  ): Promise<Map<string, StoredObject>> {
    const bases = [...new Set(ids.map((id) => parseEventId(id).base))]
    const found = await store.getById(bases as ObjectId[], { parsed: true }, signal)
    return new Map(found.filter((o) => calendars.has(o.collection)).map((o) => [o.id as string, o]))
  }

  async function allEvents(
    store: GroupwareStore,
    calendars: Iterable<Collection>,
    signal?: Cancellable,
  ): Promise<StoredEvent[]> {
    const out: StoredEvent[] = []
    for (const c of calendars)
      for await (const page of store.get(c.id, null, { parsed: true }, signal))
        for (const o of page) out.push(...eventsOf(o))
    return out
  }

  const zoneArg = (args: Args) => {
    const tz = optStr(args, 'timeZone') ?? 'Etc/UTC'
    if (!isZone(tz)) throw new MethodError('invalidArguments', `unknown time zone ${tz}`)
    return tz
  }

  /** The view of a resolved event: an occurrence gets its instance id and `baseEventId`. */
  function view(r: Resolved, id: string, mine: ReadonlySet<string>): EventJson {
    const v = eventView({ ...r.stored, event: r.event }, mine)
    return r.rid === null ? v : { ...v, id, baseEventId: r.stored.id }
  }

  async function get(args: Args, ctx: MethodContext) {
    const { account, store, calendars } = await open(args, ctx)
    const state = gwState(await store.token(ctx.signal))
    const asked = optStrList(args, 'ids')?.map((id) => ctx.resolveId(id)) ?? null
    if (asked && asked.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const properties = optStrList(args, 'properties')
    if (properties?.some((p) => p === 'utcStart' || p === 'utcEnd') && properties.includes('recurrenceOverrides'))
      throw new MethodError('invalidArguments', 'utcStart/utcEnd cannot be asked for with recurrenceOverrides')
    const tz = zoneArg(args)
    const before = optStr(args, 'recurrenceOverridesBefore')
    const after = optStr(args, 'recurrenceOverridesAfter')
    const reduce = optBool(args, 'reduceParticipants', false)
    const mine = new Set(myAddresses(ctx.principal))
    const found = new Map<string, EventJson>()
    if (asked === null) {
      const all = await allEvents(store, calendars.values(), ctx.signal)
      if (all.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
      for (const e of all) found.set(e.id, eventView(e, mine))
    } else {
      const objects = await objectsFor(store, asked, calendars, ctx.signal)
      for (const id of asked) {
        const r = resolveId(id, objects, gw.expander)
        if (r) found.set(id, view(r, id, mine))
      }
    }
    if (isView(store) && !store.isOwner && found.size) {
      const bases = [...new Set([...found.keys()].map((id) => parseEventId(id).base))] as ObjectId[]
      const own = await store.perUser(bases, ctx.signal)
      for (const [id, e] of found) found.set(id, withPerUser(e, own.get(parseEventId(id).base as ObjectId)))
    }
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of asked ?? found.keys()) {
      const e = found.get(id)
      if (!e) {
        notFound.push(id)
        continue
      }
      const zone = typeof e.timeZone === 'string' ? e.timeZone : tz
      if ((before || after) && isObject(e.recurrenceOverrides))
        e.recurrenceOverrides = Object.fromEntries(
          Object.entries(e.recurrenceOverrides).filter(([rid]) => {
            const t = zonedToUtc(rid, zone)
            return (!before || t < Date.parse(before)) && (!after || t >= Date.parse(after))
          }),
        )
      if (reduce && isObject(e.participants))
        e.participants = Object.fromEntries(
          Object.entries(e.participants).filter(
            ([, p]) =>
              isObject(p) &&
              (p.isOwner === true ||
                (typeof p.calendarAddress === 'string' && mine.has(normalAddress(p.calendarAddress)))),
          ),
        )
      if (!properties) {
        list.push(withoutICalendar(e) as Record<string, unknown>)
        continue
      }
      const out: Record<string, unknown> = { id }
      const s = properties.some((p) => p === 'utcStart' || p === 'utcEnd')
        ? span(String(e.start), zone, e.duration)
        : null
      for (const p of properties)
        if (p === 'utcStart') out.utcStart = toUtcDate((s as { start: number }).start)
        else if (p === 'utcEnd') out.utcEnd = toUtcDate((s as { end: number }).end)
        else if (p === 'iCalendar') {
          if (e.iCalendar !== undefined) out.iCalendar = e.iCalendar
        } else if (p in e) out[p] = withoutICalendar(e[p])
      list.push(out)
    }
    return { accountId: account.id, state, list, notFound }
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, maxChanges } = await changesArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const r = await gwChanges(store, 'calendar', 'objects', str(args, 'sinceState'), maxChanges, ctx.signal)
    return { accountId: account.id, ...r }
  }

  /**
   * Checks a CalendarEvent and returns the JSCalendar Event to store (draft-35 §5.9): `utcStart`/`utcEnd` become
   * `start`/`duration`, JMAP-only and null top-level properties go.
   */
  function toStored(
    o: Readonly<Record<string, unknown>>,
    calendar: Collection,
    explicitStart: boolean,
    owners: ReadonlySet<string>,
  ): EventJson {
    const bad: string[] = []
    const e: EventJson = {}
    for (const [k, v] of Object.entries(o)) if (v !== null && !JMAP_ONLY.includes(k)) e[k] = v
    if (e['@type'] !== undefined && e['@type'] !== 'Event') bad.push('@type')
    if ('method' in o) bad.push('method')
    if (e.timeZone !== undefined && !isZone(e.timeZone)) bad.push('timeZone')
    if (o.utcStart !== undefined && o.utcStart !== null) {
      if (explicitStart || typeof o.utcStart !== 'string' || !UTC_DATE_TIME.test(o.utcStart)) bad.push('utcStart')
      else {
        e.timeZone ??= calendar.timeZone ?? 'Etc/UTC'
        e.start = utcToZoned(Date.parse(o.utcStart), String(e.timeZone))
      }
    }
    if (typeof e.start !== 'string' || !LOCAL_DATE_TIME.test(e.start)) bad.push('start')
    else if (localMs(e.start) < minMs || localMs(e.start) > maxMs) bad.push('start')
    if (o.utcEnd !== undefined && o.utcEnd !== null) {
      if ('duration' in o && o.duration !== undefined && o.utcStart === undefined && explicitStart) bad.push('utcEnd')
      else if (typeof o.utcEnd !== 'string' || !UTC_DATE_TIME.test(o.utcEnd) || typeof e.start !== 'string')
        bad.push('utcEnd')
      else {
        const from = zonedToUtc(e.start, typeof e.timeZone === 'string' ? e.timeZone : 'Etc/UTC')
        const to = Date.parse(o.utcEnd)
        if (to < from) bad.push('utcEnd')
        else e.duration = formatDuration(to - from)
      }
    }
    if (e.duration !== undefined && (parseDuration(e.duration)?.negative ?? true)) bad.push('duration')
    for (const k of ['title', 'description', 'uid', 'organizerCalendarAddress'])
      if (e[k] !== undefined && typeof e[k] !== 'string') bad.push(k)
    for (const k of BOOLEANS) if (e[k] !== undefined && typeof e[k] !== 'boolean') bad.push(k)
    for (const k of MAPS) if (e[k] !== undefined && !isObject(e[k])) bad.push(k)
    if (e.recurrenceRule !== undefined && !isObject(e.recurrenceRule)) bad.push('recurrenceRule')
    if (isObject(e.participants) && !Object.values(e.participants).every(isObject)) bad.push('participants')
    if (limits.maxParticipantsPerEvent !== null && invitees(e, owners) > limits.maxParticipantsPerEvent)
      bad.push('participants')
    if (e.recurrenceOverrides !== undefined) {
      if (!isObject(e.recurrenceOverrides)) bad.push('recurrenceOverrides')
      else
        for (const [rid, ov] of Object.entries(e.recurrenceOverrides)) {
          if (!LOCAL_DATE_TIME.test(rid) || !isObject(ov)) bad.push(`recurrenceOverrides/${rid}`)
          else
            for (const k of Object.keys(ov))
              if (NOT_IN_OVERRIDES.includes(pointerHead(k))) bad.push(`recurrenceOverrides/${rid}/${k}`)
        }
    }
    if (bad.length) throw invalidProperties([...new Set(bad)])
    return e
  }

  /** draft-35 §5.10: one calendar per event (`maxCalendarsPerEvent` 1). */
  const calendarArg = (v: unknown, calendars: ReadonlyMap<string, Collection>, ctx: MethodContext): Collection => {
    if (!isObject(v) || !Object.values(v).every((x) => x === true)) throw invalidProperties(['calendarIds'])
    const ids = Object.keys(v).map((id) => ctx.resolveId(id))
    const c = calendars.get(ids[0] as string)
    if (ids.length !== 1 || !c) throw invalidProperties(['calendarIds'], 'an event is in exactly one existing calendar')
    return c
  }

  /** Writes a resource's events as iCalendar (what CalDAV clients read). */
  async function write(
    store: GroupwareStore,
    target: { collection: CollectionId; name: string },
    events: readonly EventJson[],
    precondition: Parameters<GroupwareStore['put']>[4]['precondition'],
    ctx: MethodContext,
    now: number,
  ) {
    const bytes = gw.codec.serialize(gw.codec.fromJSCalendar(events as unknown as JSCalendarEvent[]))
    let parsed: ParsedCalendar
    try {
      parsed = gw.parseCalendar(bytes, target.name, now)
    } catch (err) {
      // too many instances for the index window: the rule, not the account, is over a limit
      if (err instanceof GroupwareError && err.code === 'GW_LIMIT')
        throw invalidProperties(['recurrenceRule'], err.message)
      throw err
    }
    const r = await store.put(
      target.collection,
      target.name,
      bytes,
      parsed,
      { precondition, contentType: CALENDAR_TYPE, origin: gw.origin(ctx) },
      ctx.signal,
    )
    return { ...r, ical: parsed.ical }
  }

  /** Participants other than the user: `sendSchedulingMessages` would have to reach them. */
  const others = (e: EventJson, mine: ReadonlySet<string>) =>
    isObject(e.participants) &&
    Object.values(e.participants).some(
      (p) => isObject(p) && typeof p.calendarAddress === 'string' && !mine.has(normalAddress(p.calendarAddress)),
    )

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const calendars = new Map((await visibleCollections(store, 'calendar', ctx.signal)).map((c) => [c.id as string, c]))
    const oldState = gwState(await store.token(ctx.signal))
    checkState(ifInState, oldState)
    const schedule = optBool(args, 'sendSchedulingMessages', false)
    const mine = new Set(myAddresses(ctx.principal))
    const owners = new Set(myAddresses(account.owner))
    const now = account.now()
    const stamp = toUtcDate(now)
    const result = new SetResult()
    /**
     * Who a change schedules as: the user in its own account and for events it organizes; in another's
     * calendar the owner, with the user as SENT-BY.
     */
    const asOf = (e: EventJson) =>
      account.isOwn || isOrigin(e, mine)
        ? { principal: ctx.principal, mine, sentBy: null }
        : { principal: account.owner, mine: owners, sentBy: ctx.principal }
    // iTIP goes out through the scheduling service; without one, invitations cannot be sent (draft-35 §5.9)
    const scheduling = async (e: EventJson) => {
      const as = asOf(e)
      if (!schedule || !others(e, as.mine)) return false
      if (!gw.schedule) throw new SetError('noSupportedScheduleMethods', 'no scheduling service on this server')
      // a delegate invites as the organizer with the owner's template `iw`, replies with `1` (DESIGN §1)
      const letters = isOrigin(e, as.mine) ? 'iw' : '1'
      if (as.sentBy && !hasRights(await (store as GroupwareView).accountRights('calendar', ctx.signal), letters))
        throw new SetError('forbidden', `scheduling for the owner needs ${letters} in its calendar template`)
      return true
    }
    const send = (e: EventJson, before: JCal | null, after: JCal | null) => {
      const as = asOf(e)
      return gw.schedule?.(as.principal, before, after, ctx.signal, as.sentBy)
    }
    /** The organizer's copy with the SCHEDULE-STATUS the scheduler recorded: CANCELs follow it. */
    const record = async (target: { collection: CollectionId; name: string }, etag: Etag, ical: JCal | null | void) => {
      if (!ical) return
      const bytes = gw.codec.serialize(ical)
      await gwTry(() =>
        store.put(
          target.collection,
          target.name,
          bytes,
          gw.parseCalendar(bytes, target.name, now),
          { precondition: { type: 'match', etag }, contentType: CALENDAR_TYPE, origin: gw.origin(ctx) },
          ctx.signal,
        ),
      )
    }

    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        for (const p of ['id', 'baseEventId', 'isOrigin']) if (p in obj) throw invalidProperties([p], 'server-set')
        const calendar = calendarArg(obj.calendarIds, calendars, ctx)
        // draft-35 §4: creating needs mayWriteAll
        if (!hasRights(rightsOn(calendar), 'iwte')) throw new SetError('forbidden', 'mayWriteAll is needed')
        const e = toStored(obj, calendar, obj.start !== undefined && obj.start !== null, owners)
        const serverSet: Record<string, unknown> = {}
        const fill = (k: string, v: unknown) => {
          if (e[k] !== undefined) return
          e[k] = v
          serverSet[k] = v
        }
        fill('@type', 'Event')
        fill('version', '2.0')
        fill('uid', randomUUID())
        fill('created', stamp)
        // in another's calendar the owner organizes what its delegate creates
        const organizer = myAddresses(account.isOwn ? ctx.principal : account.owner)[0]
        if (isObject(e.participants) && Object.keys(e.participants).length && organizer)
          fill('organizerCalendarAddress', organizer)
        const origin = isOrigin(e, asOf(e).mine)
        if (origin) {
          e.updated = stamp
          serverSet.updated = stamp
          if (String(e.created) > stamp) e.created = serverSet.created = stamp
        }
        if (obj.utcStart !== undefined && obj.timeZone === undefined) serverSet.timeZone = e.timeZone
        if (obj.utcStart !== undefined) serverSet.start = e.start
        if (obj.utcEnd !== undefined) serverSet.duration = e.duration
        const schedules = await scheduling(e)
        const target = { collection: calendar.id, name: `${randomUUID()}.ics` }
        const r = await gwTry(() => write(store, target, [e], { type: 'absent' }, ctx, now))
        if (schedules) await record(target, r.etag, await send(e, null, r.ical))
        ctx.createdIds.set(cid, r.id)
        result.created[cid] = {
          id: r.id,
          ...serverSet,
          isOrigin: origin,
          isDraft: e.isDraft ?? false,
          useDefaultAlerts: e.useDefaultAlerts ?? false,
        }
      })

    const objects = await objectsFor(
      store,
      [...Object.keys(update), ...destroy].map((id) => ctx.resolveId(id)),
      calendars,
      ctx.signal,
    )
    // several changes to one resource in one request: each starts from the last one's result
    const refresh = async (base: string) => {
      const [o] = await store.getById([base as ObjectId], { parsed: true }, ctx.signal)
      if (o) objects.set(base, o)
      else objects.delete(base)
    }

    for (const [rawId, patch] of Object.entries(update))
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const r = resolveId(id, objects, gw.expander)
        if (!r) throw new SetError('notFound')
        const stored = r.stored
        const base = eventView(stored, mine)
        const sharee = isView(store) && !store.isOwner
        const own = sharee ? (await store.perUser([stored.object.id], ctx.signal)).get(stored.object.id) : undefined
        const current = sharee ? withPerUser(base, own) : base
        let basePatch = patch
        if (r.rid !== null) {
          // an occurrence: the change becomes its override on the base event (draft-35 §5.9)
          const bad = patchedProperties(patch).filter(
            (k) => NOT_IN_OVERRIDES.includes(k) || k === 'recurrenceRule' || k === 'recurrenceOverrides',
          )
          if (bad.length) throw invalidProperties(bad)
          const overrides = isObject(current.recurrenceOverrides) ? current.recurrenceOverrides : null
          const ov = { ...((overrides?.[r.rid] as Record<string, unknown> | undefined) ?? {}), ...patch }
          basePatch = overrides ? { [`recurrenceOverrides/${r.rid}`]: ov } : { recurrenceOverrides: { [r.rid]: ov } }
        }
        const asked = applyPatch(current, basePatch)
        // a sharee's per-user properties go to its own row (`s`); the event keeps the owner's (draft-35 §5.4)
        const perUser = sharee && JSON.stringify(perUserOf(asked)) !== JSON.stringify(perUserOf(current))
        const next: EventJson = { ...asked }
        if (sharee)
          for (const k of PER_USER) {
            if (base[k] === undefined) delete next[k]
            else next[k] = base[k]
          }
        const changedServerSet = ['id', 'baseEventId', 'isOrigin'].filter(
          (k) => k in basePatch && JSON.stringify(next[k]) !== JSON.stringify(current[k]),
        )
        if (changedServerSet.length) throw invalidProperties(changedServerSet, 'server-set')
        if (patchedProperties(basePatch).includes('method')) throw invalidProperties(['method'])
        if (next.uid !== current.uid) throw invalidProperties(['uid'], 'immutable')
        if (next.isDraft === true && current.isDraft === false) throw invalidProperties(['isDraft'])
        const calendar = calendarArg(next.calendarIds, calendars, ctx)
        const touched = patchedProperties(basePatch)
        const e = toStored(next, calendar, touched.includes('start'), owners)
        const before = toStored(base, calendar, false, owners)
        // the default `isDraft: false` of the JMAP view is not written into an event that never had it
        if (stored.event.isDraft === undefined) {
          if (e.isDraft === false) delete e.isDraft
          delete before.isDraft
        }
        const serverSet: Record<string, unknown> = {}
        const changed = [...new Set([...Object.keys(e), ...Object.keys(before)])].filter(
          (k) => k !== 'updated' && k !== 'sequence' && JSON.stringify(e[k]) !== JSON.stringify(before[k]),
        )
        const writePerUser = () =>
          gwTry(() =>
            (store as GroupwareView).setPerUser(stored.object.id, perUserOf(asked), gw.origin(ctx), ctx.signal),
          )
        if (sharee && !changed.length && calendar.id === stored.object.collection) {
          if (perUser) await writePerUser()
          await refresh(stored.object.id)
          result.updated[rawId] = null
          return
        }
        // draft-35 §4: mayWriteAll, or mayWriteOwn for events the user organizes, or mayRSVP for its owner's reply
        const rights = rightsOn(calendars.get(stored.object.collection) as Collection)
        const allowed =
          hasRights(rights, 'iwte') ||
          (rights.includes('2') && isOrigin(base, mine) && isOrigin(e, mine)) ||
          (rights.includes('1') && changed.every((k) => k === 'participants'))
        if (!allowed) throw new SetError('forbidden', 'this change needs mayWriteAll')
        if (perUser) await writePerUser()
        if (isOrigin(e, asOf(e).mine)) {
          const significant = [...new Set([...Object.keys(e), ...Object.keys(before)])].some(
            (k) => !NOT_SCHEDULING.includes(k) && JSON.stringify(e[k]) !== JSON.stringify(before[k]),
          )
          const seq = Number(before.sequence ?? 0)
          if (significant && !(typeof e.sequence === 'number' && e.sequence > seq))
            e.sequence = serverSet.sequence = seq + 1
          e.updated = serverSet.updated = stamp
        }
        const schedules = await scheduling(e)
        const events = resourceEvents(stored.object).map((x, i) => (i === stored.index ? e : x))
        let etag = stored.object.etag
        if (calendar.id !== stored.object.collection)
          etag = (
            await gwTry(() =>
              store.move(
                stored.object.collection,
                stored.object.name,
                calendar.id,
                stored.object.name,
                { precondition: { type: 'match', etag }, overwrite: false, origin: gw.origin(ctx) },
                ctx.signal,
              ),
            )
          ).etag
        const written = await gwTry(() =>
          write(
            store,
            { collection: calendar.id, name: stored.object.name },
            events,
            { type: 'match', etag },
            ctx,
            now,
          ),
        )
        if (schedules)
          await record(
            { collection: calendar.id, name: stored.object.name },
            written.etag,
            await send(e, (stored.object.parsed as ParsedCalendar).ical, written.ical),
          )
        await refresh(stored.object.id)
        result.updated[rawId] = Object.keys(serverSet).length ? serverSet : null
      })

    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const r = resolveId(id, objects, gw.expander)
        if (!r) throw new SetError('notFound')
        const o = r.stored.object
        const rights = rightsOn(calendars.get(o.collection) as Collection)
        if (!hasRights(rights, 'iwte') && !(rights.includes('2') && isOrigin(r.stored.event, mine)))
          throw new SetError('forbidden', 'destroying needs mayWriteAll')
        const events = resourceEvents(o)
        const schedules = await scheduling(r.stored.event)
        const before = (o.parsed as ParsedCalendar).ical
        if (r.rid === null && events.length === 1) {
          await gwTry(() =>
            store.delete(o.collection, o.name, { type: 'match', etag: o.etag }, gw.origin(ctx), ctx.signal),
          )
          if (schedules) await send(r.stored.event, before, null)
        } else {
          let rest = events.filter((_, i) => i !== r.stored.index)
          if (r.rid !== null) {
            // one occurrence: an exclusion for a rule instance, or the added instance removed (draft-35 §5.9)
            const base = r.stored.event
            const overrides = { ...(base.recurrenceOverrides as Record<string, unknown> | undefined) }
            if (isRuleInstance(base, r.rid, gw.expander)) overrides[r.rid] = { excluded: true }
            else delete overrides[r.rid]
            const next: EventJson = { ...base, recurrenceOverrides: overrides }
            if (isOrigin(base, mine)) {
              next.sequence = Number(base.sequence ?? 0) + 1
              next.updated = stamp
            }
            rest = events.map((x, i) => (i === r.stored.index ? next : x))
          }
          const written = await gwTry(() =>
            write(store, { collection: o.collection, name: o.name }, rest, { type: 'match', etag: o.etag }, ctx, now),
          )
          if (schedules)
            await record(
              { collection: o.collection, name: o.name },
              written.etag,
              await send(r.stored.event, before, written.ical),
            )
        }
        await refresh(o.id)
        result.destroyed.push(rawId)
      })
    return result.toJSON(account.id, oldState, gwState(await store.token(ctx.signal)))
  }

  function validateFilter(f: Readonly<Record<string, unknown>>): void {
    if ('operator' in f) {
      if (!['AND', 'OR', 'NOT'].includes(f.operator as string))
        throw new MethodError('unsupportedFilter', `operator ${String(f.operator)}`)
      if (!Array.isArray(f.conditions) || !f.conditions.every(isObject))
        throw new MethodError('invalidArguments', 'conditions must be a list of filters')
      for (const c of f.conditions as Record<string, unknown>[]) validateFilter(c)
      return
    }
    for (const [k, v] of Object.entries(f)) {
      if (!CONDITIONS.includes(k)) throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
      if (typeof v !== 'string') throw new MethodError('invalidArguments', `${k} must be a string`)
      if ((k === 'after' || k === 'before') && !LOCAL_DATE_TIME.test(v))
        throw new MethodError('invalidArguments', `${k} must be a LocalDateTime`)
    }
  }

  function matches(e: EventJson, f: Readonly<Record<string, unknown>>, tz: string, timeless: boolean): boolean {
    if ('operator' in f) {
      const conds = f.conditions as Record<string, unknown>[]
      if (f.operator === 'AND') return conds.every((x) => matches(e, x, tz, timeless))
      if (f.operator === 'OR') return conds.some((x) => matches(e, x, tz, timeless))
      return !conds.some((x) => matches(e, x, tz, timeless))
    }
    const texts = TEXT_CONDITIONS.some((k) => k in f) ? eventTexts(e) : {}
    if (f.inCalendar !== undefined && !(isObject(e.calendarIds) && e.calendarIds[f.inCalendar as string])) return false
    if (f.uid !== undefined && e.uid !== f.uid) return false
    for (const k of TEXT_CONDITIONS)
      if (f[k] !== undefined && !matchesText(texts[k] as string[], f[k] as string)) return false
    if (!timeless && (f.after !== undefined || f.before !== undefined)) {
      const range = {
        start: f.after === undefined ? minMs : zonedToUtc(f.after as string, tz),
        end: f.before === undefined ? maxMs : zonedToUtc(f.before as string, tz),
      }
      if (!inRange(e, range, tz, gw.expander)) return false
    }
    return true
  }

  interface Hit {
    readonly id: string
    readonly event: EventJson
    readonly start: number
  }

  async function results(args: Args, ctx: MethodContext) {
    const { account, store, calendars } = await open(args, ctx)
    const queryState = gwState(await store.token(ctx.signal))
    const filter = optObject(args, 'filter') ?? {}
    validateFilter(filter)
    const tz = zoneArg(args)
    const expand = optBool(args, 'expandRecurrences', false)
    const sort = (args.sort ?? [{ property: 'start', isAscending: true }]) as unknown
    if (!Array.isArray(sort)) throw new MethodError('invalidArguments', 'sort must be a list')
    for (const s of sort as Record<string, unknown>[])
      if (!isObject(s) || !SORTS.includes(s.property as string))
        throw new MethodError('unsupportedSort', `cannot sort by ${String((s as Record<string, unknown>)?.property)}`)
    const inCalendar = 'operator' in filter ? undefined : (filter.inCalendar as string | undefined)
    const scope =
      inCalendar === undefined ? [...calendars.values()] : [calendars.get(inCalendar)].filter((c) => c !== undefined)
    const mine = new Set(myAddresses(ctx.principal))
    const stored = await allEvents(store, scope, ctx.signal)
    const startOf = (e: EventJson) =>
      span(String(e.start), typeof e.timeZone === 'string' ? e.timeZone : tz, 'PT0S').start
    let hits: Hit[] = []
    if (!expand) {
      for (const s of stored) {
        const e = eventView(s, mine)
        if (matches(e, filter, tz, false)) hits.push({ id: s.id, event: e, start: startOf(e) })
      }
    } else {
      // draft-35 §5.11: one condition with both bounds, so the expansion is finite
      if ('operator' in filter || filter.after === undefined || filter.before === undefined)
        throw new MethodError('invalidArguments', 'expandRecurrences needs one condition with after and before')
      const range = { start: zonedToUtc(filter.after as string, tz), end: zonedToUtc(filter.before as string, tz) }
      if (range.end - range.start > maxExpand) throw new MethodError('expandDurationTooLarge')
      for (const s of stored) {
        const e = eventView(s, mine)
        // the other conditions may match any occurrence; an event none can match is not expanded
        if (!matches(e, filter, tz, true)) continue
        for (const occ of occurrences(e, range, tz, gw.expander, MAX_EXPANDED_OCCURRENCES)) {
          const inst = { ...e, ...occ.event, calendarIds: e.calendarIds }
          if (!matches(inst, filter, tz, true)) continue
          const id = occ.rid !== null && isRecurring(s.event) ? instanceId(s.id, occ.rid) : s.id
          hits.push({ id, event: inst, start: occ.start })
          if (hits.length > MAX_EXPANDED_OCCURRENCES)
            throw new MethodError('cannotCalculateOccurrences', `more than ${MAX_EXPANDED_OCCURRENCES} instances`)
        }
      }
    }
    const value = (h: Hit, p: string): string | number =>
      p === 'start' ? h.start : p === 'id' ? h.id : String(h.event[p] ?? '')
    hits = hits.toSorted((a, b) => {
      for (const s of sort as { property: string; isAscending?: boolean }[]) {
        const x = value(a, s.property)
        const y = value(b, s.property)
        if (x !== y) return (x < y ? -1 : 1) * (s.isAscending === false ? -1 : 1)
      }
      return a.id < b.id ? -1 : 1
    })
    return { account, store, queryState, hits, expand }
  }

  async function query(args: Args, ctx: MethodContext) {
    const { account, queryState, hits, expand } = await results(args, ctx)
    let position = optInt(args, 'position') ?? 0
    const anchor = optStr(args, 'anchor')
    if (anchor !== null) {
      const at = hits.findIndex((h) => h.id === anchor)
      if (at < 0) throw new MethodError('anchorNotFound')
      position = Math.max(0, at + (optInt(args, 'anchorOffset') ?? 0))
    } else if (position < 0) position = Math.max(0, hits.length + position)
    const limit = optUint(args, 'limit') ?? hits.length
    return {
      accountId: account.id,
      queryState,
      // synthetic ids are not in the change log (draft-35 §5.8)
      canCalculateChanges: !expand,
      position,
      ids: hits.slice(position, position + limit).map((h) => h.id),
      ...(optBool(args, 'calculateTotal', false) ? { total: hits.length } : {}),
    }
  }

  /** As Email/queryChanges: every event changed since the old state is removed, then added back where it now sits. */
  async function queryChanges(args: Args, ctx: MethodContext) {
    const since = str(args, 'sinceQueryState')
    if (parseGwState(since) === null || optBool(args, 'expandRecurrences', false))
      throw new MethodError('cannotCalculateChanges')
    const { account, store, hits } = await results(args, ctx)
    const ch = await gwChanges(store, 'calendar', 'objects', since, null, ctx.signal)
    const changed = new Set([...ch.created, ...ch.updated, ...ch.destroyed])
    const added = hits.flatMap((h, index) => (changed.has(parseEventId(h.id).base) ? [{ id: h.id, index }] : []))
    const removed = [...ch.updated, ...ch.destroyed]
    const max = optUint(args, 'maxChanges')
    if (max !== null && removed.length + added.length > max) throw new MethodError('tooManyChanges')
    return {
      accountId: account.id,
      oldQueryState: since,
      newQueryState: ch.newState,
      removed,
      added,
      ...(optBool(args, 'calculateTotal', false) ? { total: hits.length } : {}),
    }
  }

  async function copy(args: Args, ctx: MethodContext): Promise<Record<string, unknown>> {
    const accountId = str(args, 'accountId')
    const fromId = str(args, 'fromAccountId')
    if (fromId === accountId) throw new MethodError('invalidArguments', 'fromAccountId must differ from accountId')
    await resolve(ctx, fromId).catch((err) => {
      throw err instanceof MethodError && err.type === 'accountNotFound' ? new MethodError('fromAccountNotFound') : err
    })
    // with one account per user a second account is never reachable here
    throw new MethodError('accountNotFound')
  }

  /** draft-35 §5.13: iCalendar blobs to JSCalendar Events, `method` lower-cased as in its Figure 19. */
  async function parse(args: Args, ctx: MethodContext) {
    const account: JmapAccount = await resolve(ctx, str(args, 'accountId'))
    const blobIds = [...new Set(optStrList(args, 'blobIds') ?? [])]
    if (blobIds.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const properties = optStrList(args, 'properties')
    const parsed: Record<string, Record<string, unknown>[]> = {}
    const notFound: string[] = []
    const notParsable: string[] = []
    for (const raw of blobIds) {
      const id = ctx.resolveId(raw)
      const bytes = await blobBytes(account, id, ctx)
      if (!bytes) {
        notFound.push(raw)
        continue
      }
      let events: EventJson[]
      try {
        const r = gw.codec.toJSCalendar(gw.codec.parse(bytes))
        events = (r.events as unknown as EventJson[]).map((e) => ({
          ...e,
          ...(r.method ? { method: r.method.toLowerCase() } : {}),
        }))
      } catch {
        events = []
      }
      if (!events.length) {
        notParsable.push(raw)
        continue
      }
      parsed[raw] = events.map((e) => {
        if (!properties) return withoutICalendar(e) as Record<string, unknown>
        const out: Record<string, unknown> = {}
        for (const p of properties)
          if (STORE_ONLY.includes(p)) out[p] = null
          else if (p === 'iCalendar') out[p] = e[p] ?? null
          else if (p in e) out[p] = withoutICalendar(e[p])
        return out
      })
    }
    const orNull = <T>(x: T[] | Record<string, T>) => (Object.keys(x).length ? x : null)
    return {
      accountId: account.id,
      parsed: orNull(parsed),
      notFound: orNull(notFound),
      notParsable: orNull(notParsable),
    }
  }

  return [
    ['CalendarEvent/get', { capability: CALENDARS, handler: get }],
    ['CalendarEvent/changes', { capability: CALENDARS, handler: changes }],
    ['CalendarEvent/set', { capability: CALENDARS, handler: set }],
    ['CalendarEvent/copy', { capability: CALENDARS, handler: copy }],
    ['CalendarEvent/query', { capability: CALENDARS, handler: query }],
    ['CalendarEvent/queryChanges', { capability: CALENDARS, handler: queryChanges }],
    ['CalendarEvent/parse', { capability: CALENDARS_PARSE, handler: parse }],
  ]
}
