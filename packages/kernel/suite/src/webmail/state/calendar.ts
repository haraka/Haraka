import { collator, currentLocale } from 'haraka/i18n'
import { calendarText as cal } from '../cal/calendar.i18n.ts'
import { canonical, diff, type EventForm, eventProps, type VideoOffer } from '../cal/event-form.ts'
import {
  movedStart,
  occurrenceOf,
  type Occurrence,
  resizedDuration,
  viewRange,
  type CalendarView,
} from '../cal/layout.ts'
import { endBefore, shiftOverrides, splitOverrides } from '../cal/recurrence.ts'
import { fromOrganizer, type InviteSender } from '../cal/invite.ts'
import { type InviteCardState, inviteState, myParticipant, type Partstat } from '../cal/rsvp.ts'
import { DAY_MS, localMs, localZone, startOfDay, toDate, toLocal, toUtcDate, utcOf, wallOf } from '../cal/time.ts'
import type { Calendar, CalendarAlert, CalendarEvent, ParticipantIdentity, RecurrenceRule } from '../cal/types.ts'
import { type JmapClient, JmapError, setResponseError } from '../jmap/client.ts'
import {
  CAPABILITY,
  type GetResponse,
  type BookingCapability,
  type Id,
  type QueryResponse,
  type SetResponse,
  type StateChange,
} from '../jmap/types.ts'
import { formatRoute } from '../routes.ts'
import { Store } from './store.ts'

/** Which occurrences a change to one occurrence of a series applies to. */
export type Scope = 'this' | 'following' | 'all'

export interface FiredAlert {
  readonly key: string
  readonly alert: CalendarAlert
  readonly title: string
  /** When the occurrence starts, local ms in the display zone; null when unknown. */
  readonly start: number | null
  readonly allDay: boolean
}

export interface CalendarState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly calendars: readonly Calendar[]
  readonly identities: readonly ParticipantIdentity[]
  readonly view: CalendarView
  /** Local ms (midnight) of the day the view is around. */
  readonly anchor: number
  readonly occurrences: readonly Occurrence[]
  readonly alerts: readonly FiredAlert[]
}

/** Properties the views need; `utcStart`/`utcEnd` place timed occurrences in the display zone. */
export const LIST_PROPERTIES = [
  'calendarIds',
  'title',
  'start',
  'timeZone',
  'duration',
  'showWithoutTime',
  'utcStart',
  'utcEnd',
  'baseEventId',
  'recurrenceId',
  'recurrenceRule',
  'locations',
  'virtualLocations',
  // the popover shows it and finds a provider's join link in it; its size is the cost of the list
  'description',
  'participants',
  'status',
  // an invited user (not the organiser) answers Yes / Maybe / No from the event's popover and menu
  'isOrigin',
]

/** Not copied from a series to the series split off it (draft-35 §5.6.1). */
const SERIES_ONLY = [
  'id',
  'baseEventId',
  'uid',
  'created',
  'updated',
  'sequence',
  'isOrigin',
  'recurrenceId',
  'recurrenceIdTimeZone',
  'recurrenceOverrides',
  'relatedTo',
  'utcStart',
  'utcEnd',
  'method',
]

/** Not allowed in a single occurrence's change (draft-35 §5.9; one calendar per event). */
const NOT_PER_OCCURRENCE = ['calendarIds', 'recurrenceRule', 'recurrenceOverrides']

const without = (o: object, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))

/** The uid of the copy kept for an invitation of this uid from a sender who may not change the stored event. */
const copyUid = (uid: string, sender: InviteSender): string => `${uid}+${sender.from}`

/** The scopes the dialog offers for a change: a new calendar or rule cannot apply to one occurrence. */
export function scopesFor(changes: Readonly<Record<string, unknown>>): Scope[] {
  return Object.keys(changes).some((k) => NOT_PER_OCCURRENCE.includes(k))
    ? ['following', 'all']
    : ['this', 'following', 'all']
}

/**
 * The calendar view model (draft-ietf-jmap-calendars-35): calendars, the occurrences of the visible range expanded by
 * the server, and every change, including changes to one occurrence, to a series from one occurrence on (split, §5.6.1)
 * and to a whole series. Push reloads; alerts arrive as CalendarAlert events.
 */
export class CalendarModel {
  readonly store: Store<CalendarState>
  readonly client: JmapClient
  readonly zone: string
  /** The first day of the week, 0 = Sunday. */
  firstDay: number
  readonly #now: () => number
  readonly #notify: (message: string, error?: boolean) => void
  #seq = 0
  #alertSeq = 0

  constructor(
    client: JmapClient,
    opts: {
      zone?: string
      firstDay?: number
      now?: () => number
      notify?: (message: string, error?: boolean) => void
    } = {},
  ) {
    this.client = client
    this.zone = opts.zone ?? localZone()
    this.firstDay = opts.firstDay ?? 1
    this.#now = opts.now ?? Date.now
    this.#notify = opts.notify ?? (() => {})
    this.store = new Store<CalendarState>({
      status: 'idle',
      calendars: [],
      identities: [],
      view: 'week',
      anchor: this.today(),
      occurrences: [],
      alerts: [],
    })
  }

  get state(): CalendarState {
    return this.store.get()
  }

  /** The session offers JMAP Calendars. */
  get available(): boolean {
    return this.client.hasCapability(CAPABILITY.calendars)
  }

  /** New events may get a video call: the server has a provider and the user's domain allows it. */
  get videoCalls(): boolean {
    const cap = this.client.session.capabilities[CAPABILITY.booking] as BookingCapability | undefined
    return cap?.videoCalls === true
  }

  /** What `eventProps` and the dialog need to offer a video call. */
  get videoOffer(): VideoOffer {
    return {
      available: this.videoCalls,
      own: this.state.identities.map((i) => i.calendarAddress.replace(/^mailto:/i, '')),
    }
  }

  /** Today's midnight in the display zone, local ms. */
  today(): number {
    return startOfDay(wallOf(this.#now(), this.zone))
  }

  defaultCalendar(): Calendar | undefined {
    const c = this.state.calendars
    return c.find((x) => x.isDefault) ?? c[0]
  }

  /** Loads the first view; after a failure the next call (opening the screen again, a reconnect) tries again. */
  async start(): Promise<void> {
    if (this.state.status === 'loading' || this.state.status === 'ready') return
    this.store.set({ status: 'loading' })
    try {
      await Promise.all([this.loadCalendars(), this.loadIdentities()])
      await this.load()
      this.store.set({ status: 'ready' })
    } catch (err) {
      this.store.set({ status: 'error' })
      throw err
    }
  }

  async loadCalendars(): Promise<void> {
    const res = await this.client.call<GetResponse<Calendar>>('Calendar/get', { ids: null })
    this.store.set({
      calendars: sortCalendars(res.list),
    })
  }

  async loadIdentities(): Promise<void> {
    const res = await this.client
      .call<GetResponse<ParticipantIdentity>>('ParticipantIdentity/get', { ids: null })
      .catch(() => ({ list: [] as ParticipantIdentity[] }))
    this.store.set({ identities: res.list })
  }

  async setFirstDay(day: number): Promise<void> {
    this.firstDay = day
    await this.load()
  }

  async setView(view: CalendarView, anchor = this.state.anchor): Promise<void> {
    this.store.set({ view, anchor: startOfDay(anchor) })
    await this.load()
  }

  /** The occurrences of `[start, end)` (local ms in the display zone), expanded by the server. */
  async occurrences(start: number, end: number, also: Record<string, string> = {}): Promise<Occurrence[]> {
    const q = await this.client.call<QueryResponse>('CalendarEvent/query', {
      // one condition: the server expands repeating events only for a single after/before condition
      filter: { after: toLocal(start), before: toLocal(end), ...also },
      expandRecurrences: true,
      timeZone: this.zone,
    })
    return this.#listed(q.ids)
  }

  /** The events with these ids, as occurrences at their first start, in as many gets as `maxObjectsInGet` needs. */
  async #listed(ids: readonly Id[]): Promise<Occurrence[]> {
    const max = Math.max(1, this.client.core.maxObjectsInGet)
    const chunks: Promise<GetResponse<CalendarEvent>>[] = []
    for (let i = 0; i < ids.length; i += max)
      chunks.push(
        this.client.call<GetResponse<CalendarEvent>>('CalendarEvent/get', {
          ids: ids.slice(i, i + max),
          properties: LIST_PROPERTIES,
          timeZone: this.zone,
        }),
      )
    return (await Promise.all(chunks)).flatMap((r) => r.list.map((e) => occurrenceOf(e, this.zone)))
  }

  /** The next occurrences (within `days`) of events with any of these people as participants, earliest first. */
  async upcomingWith(addresses: readonly string[], limit = 5, days = 90): Promise<Occurrence[]> {
    if (addresses.length === 0) return []
    const from = this.today()
    const lists = await Promise.all(
      addresses.map((participant) => this.occurrences(from, from + days * DAY_MS, { participant })),
    )
    const byId = new Map(lists.flat().map((o) => [o.id, o]))
    return [...byId.values()]
      .filter((o) => o.end > wallOf(this.#now(), this.zone))
      .toSorted((a, b) => a.start - b.start)
      .slice(0, limit)
  }

  /** Events whose text matches `text` (the server's text filter), each at its first start, earliest first. */
  async search(text: string): Promise<Occurrence[]> {
    const q = await this.client.call<QueryResponse>('CalendarEvent/query', {
      filter: { text },
      sort: [{ property: 'start' }],
      timeZone: this.zone,
    })
    return (await this.#listed(q.ids)).toSorted((a, b) => a.start - b.start)
  }

  /** Reloads the visible range; an older load finishing late is dropped. */
  async load(): Promise<void> {
    const seq = ++this.#seq
    const { start, end } = viewRange(this.state.view, this.state.anchor, this.firstDay)
    const occurrences = await this.occurrences(start, end)
    if (seq === this.#seq) this.store.set({ occurrences })
  }

  /** Visible occurrences: those of calendars shown (`isVisible`). */
  visible(): Occurrence[] {
    const shown = new Set(this.state.calendars.filter((c) => c.isVisible).map((c) => c.id))
    return this.state.occurrences.filter((o) => shown.has(o.calendarId))
  }

  async #get(ids: readonly Id[]): Promise<Map<Id, CalendarEvent>> {
    const res = await this.client.call<GetResponse<CalendarEvent>>('CalendarEvent/get', { ids })
    return new Map(res.list.map((e) => [e.id, e]))
  }

  /** The whole event behind an occurrence (an occurrence id gives the occurrence with its override applied). */
  async event(id: Id): Promise<CalendarEvent> {
    const e = (await this.#get([id])).get(id)
    if (e === undefined) throw new JmapError('notFound', cal.t('event.gone'))
    return e
  }

  /**
   * CalendarEvent/set. `schedule` sends iTIP to the other participants (draft-35 §5.9.2: REQUEST/CANCEL as organizer,
   * REPLY as attendee); the server sends nothing for an event without others.
   */
  async #set(args: Record<string, unknown>, schedule = true): Promise<SetResponse<{ id: Id }>> {
    const res = await this.client.call<SetResponse<{ id: Id }>>('CalendarEvent/set', {
      ...args,
      sendSchedulingMessages: schedule,
    })
    const err = setResponseError(res)
    if (err !== null) throw err
    return res
  }

  async #after<T>(write: Promise<T>): Promise<T> {
    try {
      return await write
    } finally {
      await this.load().catch(() => {})
    }
  }

  /** Creates an event from the dialog; returns its id. */
  async create(form: EventForm, schedule = true): Promise<Id> {
    const props = Object.fromEntries(
      Object.entries(eventProps(form, undefined, this.videoOffer)).filter(([, v]) => v !== null),
    )
    const res = await this.#after(this.#set({ create: { e: props } }, schedule))
    return String(res.created?.e?.id)
  }

  /** Saves the dialog for `occ`; `scope` matters only for an occurrence of a series. */
  async save(occ: Occurrence, form: EventForm, scope: Scope = 'all', schedule = true): Promise<void> {
    const current = await this.event(occ.id)
    await this.change(occ, diff(current, eventProps(form, current, this.videoOffer)), scope, current, schedule)
  }

  /** Moves an occurrence so it starts at `displayStart` (local ms in the display zone), keeping its length. */
  async move(occ: Occurrence, displayStart: number, scope: Scope = 'all'): Promise<void> {
    this.#place(occ, displayStart, displayStart + occ.end - occ.start)
    await this.change(occ, { start: movedStart(occ.event, displayStart, this.zone) }, scope)
  }

  /** Changes an occurrence's end to `displayEnd` (local ms in the display zone). */
  async resize(occ: Occurrence, displayEnd: number, scope: Scope = 'all'): Promise<void> {
    this.#place(occ, occ.start, Math.max(displayEnd, occ.start + 15 * 60_000))
    await this.change(occ, { duration: resizedDuration(occ, displayEnd, this.zone) }, scope)
  }

  /** Shows a drag's result at once; the reload after the write replaces it. */
  #place(occ: Occurrence, start: number, end: number): void {
    this.store.set((s) => ({ occurrences: s.occurrences.map((o) => (o.id === occ.id ? { ...o, start, end } : o)) }))
  }

  /**
   * Applies `changes` (top-level properties, relative to the occurrence as shown) to one event, one occurrence, the
   * series from this occurrence on, or the whole series.
   */
  async change(
    occ: Occurrence,
    changes: Readonly<Record<string, unknown>>,
    scope: Scope,
    current?: CalendarEvent,
    schedule = true,
  ): Promise<void> {
    if (Object.keys(changes).length === 0) return
    if (!occ.recurring) return void (await this.#after(this.#set({ update: { [occ.id]: changes } }, schedule)))
    if (scope === 'this')
      return void (await this.#after(
        this.#set({ update: { [occ.id]: without(changes, NOT_PER_OCCURRENCE) } }, schedule),
      ))
    const events = await this.#get([...new Set([occ.id, occ.baseId])])
    const base = events.get(occ.baseId)
    const instance = current ?? events.get(occ.id)
    if (base === undefined || instance === undefined) throw new JmapError('notFound', cal.t('event.gone'))
    const rid = instance.recurrenceId ?? base.start
    if (scope === 'all' || localMs(rid) <= localMs(base.start))
      return void (await this.#after(
        this.#set({ update: { [base.id]: seriesPatch(base, instance, changes) } }, schedule),
      ))
    await this.#after(this.#set(await this.#split(base, instance, rid, changes), schedule))
  }

  /** draft-35 §5.6.1: the series ends before `rid`; a copy with the changes starts there, linked by `relatedTo`. */
  async #split(
    base: CalendarEvent,
    instance: CalendarEvent,
    rid: string,
    changes: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const rule = base.recurrenceRule as RecurrenceRule
    const uid = crypto.randomUUID()
    const { before, from } = splitOverrides(base.recurrenceOverrides, rid)
    delete from[rid]
    const start = (changes.start as string | undefined) ?? instance.start
    let nextRule = (changes.recurrenceRule as RecurrenceRule | null | undefined) ?? rule
    if (nextRule?.count !== undefined && canonical(nextRule) === canonical(rule))
      nextRule = { ...nextRule, count: Math.max(1, nextRule.count - (await this.#countBefore(base, rid))) }
    const copy: Record<string, unknown> = {
      ...without({ ...instance, ...changes }, SERIES_ONLY),
      uid,
      start,
      recurrenceRule: nextRule,
      relatedTo: { [String(base.uid)]: { '@type': 'Relation', relation: { first: true } } },
    }
    const overrides = shiftOverrides(from, localMs(start) - localMs(rid))
    if (Object.keys(overrides).length) copy.recurrenceOverrides = overrides
    return {
      update: {
        [base.id]: {
          recurrenceRule: endBefore(rule, rid),
          recurrenceOverrides: Object.keys(before).length ? before : null,
          relatedTo: { ...base.relatedTo, [uid]: { '@type': 'Relation', relation: { next: true } } },
        },
      },
      create: { split: Object.fromEntries(Object.entries(copy).filter(([, v]) => v !== null && v !== undefined)) },
    }
  }

  /** How many occurrences of a series start before `rid`, counted by the server (in steps of the expansion limit). */
  async #countBefore(base: CalendarEvent, rid: string): Promise<number> {
    const step = 366 * DAY_MS
    const zone = base.timeZone ?? this.zone
    let n = 0
    for (let from = localMs(base.start); from < localMs(rid); from += step) {
      const q = await this.client.call<QueryResponse>('CalendarEvent/query', {
        filter: { uid: base.uid, after: toLocal(from), before: toLocal(Math.min(from + step, localMs(rid))) },
        expandRecurrences: true,
        timeZone: zone,
      })
      // an occurrence that overlaps a step boundary is returned by both steps; count it where it starts
      const got = await this.client.call<GetResponse<CalendarEvent>>('CalendarEvent/get', {
        ids: q.ids,
        properties: ['start', 'recurrenceId'],
      })
      n += got.list.filter((e) => {
        const at = localMs(e.recurrenceId ?? e.start)
        return at >= from && at < Math.min(from + step, localMs(rid))
      }).length
    }
    return n
  }

  /** Deletes an event, one occurrence, the series from an occurrence on, or the whole series. */
  async remove(occ: Occurrence, scope: Scope = 'all'): Promise<void> {
    this.store.set((s) => ({ occurrences: s.occurrences.filter((o) => o.id !== occ.id) }))
    if (!occ.recurring || scope === 'this') return void (await this.#after(this.#set({ destroy: [occ.id] })))
    if (scope === 'all') return void (await this.#after(this.#set({ destroy: [occ.baseId] })))
    const events = await this.#get([...new Set([occ.id, occ.baseId])])
    const base = events.get(occ.baseId)
    const rid = events.get(occ.id)?.recurrenceId
    if (base === undefined) throw new JmapError('notFound', cal.t('event.gone'))
    if (!rid || localMs(rid) <= localMs(base.start) || !base.recurrenceRule)
      return void (await this.#after(this.#set({ destroy: [base.id] })))
    const { before } = splitOverrides(base.recurrenceOverrides, rid)
    await this.#after(
      this.#set({
        update: {
          [base.id]: {
            recurrenceRule: endBefore(base.recurrenceRule, rid),
            recurrenceOverrides: Object.keys(before).length ? before : null,
          },
        },
      }),
    )
  }

  // Calendars

  async createCalendar(name: string, color: string): Promise<Id> {
    const res = await this.client.call<SetResponse<{ id: Id }>>('Calendar/set', {
      create: { c: { name, color, isVisible: true, isSubscribed: true } },
    })
    const err = setResponseError(res)
    if (err !== null) throw err
    await this.loadCalendars()
    return String(res.created?.c?.id)
  }

  async updateCalendar(id: Id, patch: Partial<Pick<Calendar, 'name' | 'color' | 'isVisible'>>): Promise<void> {
    this.store.set((s) => ({ calendars: s.calendars.map((c) => (c.id === id ? { ...c, ...patch } : c)) }))
    try {
      const res = await this.client.call<SetResponse<unknown>>('Calendar/set', { update: { [id]: patch } })
      const err = setResponseError(res)
      if (err !== null) throw err
    } finally {
      await this.loadCalendars().catch(() => {})
    }
  }

  /** Deletes a calendar with its events (`onDestroyRemoveEvents`); the default calendar cannot go. */
  async destroyCalendar(id: Id): Promise<void> {
    const res = await this.client.call<SetResponse<unknown>>('Calendar/set', {
      destroy: [id],
      onDestroyRemoveEvents: true,
    })
    const err = setResponseError(res)
    if (err !== null) throw err
    await this.loadCalendars()
    await this.load()
  }

  // Invitations

  /** draft-35 §5.13: the events of an iCalendar blob (an invitation attached to a message). */
  async parse(blobId: Id): Promise<CalendarEvent[]> {
    if (!this.client.hasCapability(CAPABILITY.calendarsParse)) return []
    const res = await this.client.call<{ parsed: Record<Id, CalendarEvent[]> | null }>('CalendarEvent/parse', {
      blobIds: [blobId],
    })
    return res.parsed?.[blobId] ?? []
  }

  /** The id of an event with this uid in the account, if any. */
  async findUid(uid: string): Promise<Id | null> {
    const q = await this.client.call<QueryResponse>('CalendarEvent/query', { filter: { uid }, limit: 1 })
    return q.ids[0] ?? null
  }

  /**
   * Adds a parsed invitation's event to a calendar as it is (organizer and participants kept); no scheduling message
   * is sent. An event with the same uid already there is updated instead when its organizer sent the invitation; an
   * invitation from anyone else is added beside it, under a uid of its own that the same sender's later ones reuse.
   */
  async addParsed(event: CalendarEvent, sender: InviteSender, calendarId?: Id): Promise<Id> {
    if (calendarId === undefined && this.state.calendars.length === 0) await this.loadCalendars()
    const props = Object.fromEntries(
      Object.entries(without(event, ['id', 'baseEventId', 'calendarIds', 'isOrigin', 'isDraft', 'method'])).filter(
        ([, v]) => v !== null && v !== undefined,
      ),
    )
    const existing = event.uid === undefined ? null : await this.findUid(event.uid)
    if (existing !== null) {
      if (fromOrganizer(await this.event(existing), sender)) {
        const { uid: _u, ...rest } = props
        await this.#after(this.#set({ update: { [existing]: rest } }, false))
        return existing
      }
      const uid = copyUid(event.uid as string, sender)
      props.uid = uid
      const copy = await this.findUid(uid)
      if (copy !== null) {
        const { uid: _u, ...rest } = props
        await this.#after(this.#set({ update: { [copy]: rest } }, false))
        return copy
      }
    }
    const target = calendarId ?? this.defaultCalendar()?.id ?? ''
    const res = await this.#after(this.#set({ create: { e: { ...props, calendarIds: { [target]: true } } } }, false))
    return String(res.created?.e?.id)
  }

  // Replies (RFC 5546 REPLY through the server's scheduler)

  /** The user's ParticipantIdentities, loaded when first needed (the mail view may ask before the calendar started). */
  async identities(): Promise<readonly ParticipantIdentity[]> {
    if (this.state.identities.length === 0) await this.loadIdentities()
    return this.state.identities
  }

  /** Answers an invitation in the calendar: the user's participationStatus, sent to the organizer. */
  async rsvp(id: Id, status: Partstat): Promise<void> {
    const event = await this.event(id)
    const me = myParticipant(event, await this.identities())
    if (me === null) throw new JmapError('forbidden', cal.t('event.notParticipant'))
    await this.#after(this.#set({ update: { [id]: { [`participants/${me[0]}/participationStatus`]: status } } }))
  }

  /**
   * The copy in the calendar of a parsed invitation, if any, and how the invitation compares to it. An update its
   * organizer did not send is shown as an invitation of its own, never against the stored event; an update already
   * added beside it is its copy. A cancel is `unverified` unless its authenticated sender is the organizer.
   */
  async invitation(
    parsed: CalendarEvent,
    sender: InviteSender,
  ): Promise<{ stored: CalendarEvent | null; state: InviteCardState }> {
    const id = parsed.uid === undefined ? null : await this.findUid(parsed.uid)
    const stored = id === null ? null : await this.event(id)
    const state = inviteState(parsed, stored)
    if (state === 'cancelled' && !fromOrganizer(stored ?? parsed, sender)) return { stored: null, state: 'unverified' }
    if (stored !== null && state === 'updated' && !fromOrganizer(stored, sender)) {
      const copyId = await this.findUid(copyUid(stored.uid as string, sender))
      const copy = copyId === null ? null : await this.event(copyId)
      return { stored: copy, state: inviteState(parsed, copy) }
    }
    return { stored, state }
  }

  /** Accepts, declines or says maybe to an invitation from a message, adding it to the calendar first if needed. */
  async answer(parsed: CalendarEvent, status: Partstat, sender: InviteSender): Promise<Id> {
    const { stored, state } = await this.invitation(parsed, sender)
    const id = stored === null || state === 'updated' ? await this.addParsed(parsed, sender) : stored.id
    await this.rsvp(id, status)
    return id
  }

  /** Removes a cancelled event from the calendar without telling anyone (the organizer cancelled it). */
  async removeCancelled(id: Id): Promise<void> {
    await this.#after(this.#set({ destroy: [id] }, false))
  }

  // Push

  async applyChange(change: StateChange): Promise<void> {
    const types = change.changed[this.client.accountId] ?? {}
    if ('Calendar' in types) await this.resync()
    else if ('CalendarEvent' in types && this.state.status === 'ready') await this.load()
  }

  /** Reloads calendars and the visible range (after a push, or a reconnect). */
  async resync(): Promise<void> {
    if (this.state.status === 'error') return this.start()
    if (this.state.status !== 'ready') return
    await this.loadCalendars()
    await this.load()
  }

  /**
   * A CalendarAlert from the event source: kept until dismissed, with what the notification shows. Null for a cancelled
   * event or one the user declined, as with the server's push notification.
   */
  async alert(alert: CalendarAlert): Promise<FiredAlert | null> {
    const e = (
      await this.client.call<GetResponse<CalendarEvent>>('CalendarEvent/get', {
        accountId: alert.accountId,
        ids: [alert.calendarEventId],
        properties: ['title', 'start', 'timeZone', 'showWithoutTime', 'status', 'participants'],
      })
    ).list[0]
    if (
      e?.status === 'cancelled' ||
      myParticipant(e ?? {}, await this.identities())?.[1].participationStatus === 'declined'
    )
      return null
    const local = alert.recurrenceId ?? e?.start
    const allDay = e?.showWithoutTime === true
    let start: number | null = null
    if (local !== undefined) {
      const zoned = allDay || !e?.timeZone ? localMs(local) : wallOf(utcFrom(local, e.timeZone), this.zone)
      start = Number.isNaN(zoned) ? null : zoned
    }
    this.#alertSeq += 1
    const fired: FiredAlert = {
      key: `a${this.#alertSeq}`,
      alert,
      title: e?.title || cal.t('event.untitled'),
      start,
      allDay,
    }
    this.store.set((s) => ({ alerts: [...s.alerts, fired] }))
    return fired
  }

  /** Where the alert's notification leads: the day of the event, in the account that holds it. */
  alertHash(fired: FiredAlert): string {
    return formatRoute({
      kind: 'calendar',
      view: 'day',
      date: fired.start === null ? '' : toDate(fired.start),
      ...(fired.alert.accountId === this.client.accountId ? {} : { account: fired.alert.accountId }),
    })
  }

  /** Dismisses an alert and records it as acknowledged (draft-35 §6.2), so other clients stop showing it. */
  async dismissAlert(key: string): Promise<void> {
    const fired = this.state.alerts.find((a) => a.key === key)
    this.store.set((s) => ({ alerts: s.alerts.filter((a) => a.key !== key) }))
    if (fired === undefined) return
    await this.#set(
      {
        accountId: fired.alert.accountId,
        update: {
          [fired.alert.calendarEventId]: { [`alerts/${fired.alert.alertId}/acknowledged`]: toUtcDate(this.#now()) },
        },
      },
      false,
    ).catch((err: Error) => this.#notify(err.message, true))
  }
}

/** By the owner's order, then by name in the app's language (fr-CA puts `cote` before `côte` before `coté`). */
export const sortCalendars = (list: readonly Calendar[]): Calendar[] =>
  list.toSorted((a, b) => a.sortOrder - b.sortOrder || collator(currentLocale()).compare(a.name, b.name))

const utcFrom = (local: string, zone: string): number => utcOf(localMs(local), zone)

/**
 * The patch for a whole series from changes made to one occurrence: a moved start moves the series' start (and
 * re-keys its overrides) by the same wall-clock shift.
 */
export function seriesPatch(
  base: CalendarEvent,
  instance: CalendarEvent,
  changes: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = { ...changes }
  if (typeof changes.start === 'string') {
    const shift = localMs(changes.start) - localMs(instance.start)
    patch.start = toLocal(localMs(base.start) + shift)
    if (shift !== 0 && base.recurrenceOverrides && Object.keys(base.recurrenceOverrides).length)
      patch.recurrenceOverrides = shiftOverrides(base.recurrenceOverrides, shift)
  }
  return patch
}
