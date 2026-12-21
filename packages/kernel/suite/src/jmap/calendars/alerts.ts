import type { CalendarAlert, Collection, CollectionId, JSCalendarEvent, ObjectId, StoredObject } from '#groupware'
import type { GroupwareView } from '#store'
import type { JmapAccount } from '../account.ts'
import { isObject } from '../args.ts'
import { isView } from '../share.ts'
import { type EventJson, eventsOf, type StoredEvent } from './event.ts'
import { withPerUser } from './events.ts'
import type { Groupware } from './gw.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

type Alarm = { readonly at: number; readonly recurrenceId: string | null; readonly alertId: string }

/** An alert and what it fires for: the trigger time and the event (or occurrence override) that carries it. */
export interface Due {
  readonly at: number
  readonly alert: CalendarAlert
  readonly event: EventJson
}

export interface WatchOptions {
  /** Alerts that triggered up to this long before the watch started also fire (a restart's gap). */
  readonly catchUpMs?: number
  /** Delays the first read so many watches started together do not read together. */
  readonly delayMs?: number
}

/**
 * draft-35 §6.4 CalendarAlert push: fires each alert of the account's subscribed calendars when its trigger time
 * passes, from the index's alarm triggers; in another's account, the user's own alerts on its
 * subscribed, visible calendars. Drafts (§5 `isDraft`) and acknowledged alerts (§6.2) are
 * skipped. Each watch re-arms on the account's groupware beacons and at least hourly.
 */
export class CalendarAlerts {
  readonly #gw: Groupware
  readonly #now: () => number

  constructor(gw: Groupware, now: () => number) {
    this.#gw = gw
    this.#now = now
  }

  async #due(account: JmapAccount, start: number, end: number): Promise<Due[]> {
    const store = await this.#gw.store(account)
    // in another's account only the user's subscribed, visible calendars, and only its own alerts
    const calendars = (await store.collections('calendar')).filter(
      (c) => c.isSubscribed && c.role !== 'inbox' && (account.isOwn || c.isVisible),
    )
    if (!calendars.length) return []
    const out: Due[] = []
    const add = (events: readonly StoredEvent[], alarms: readonly Alarm[]) => {
      for (const a of alarms) {
        if (a.at < start || a.at >= end) continue
        const e = events.find((x) => x.event.recurrenceId === a.recurrenceId) ?? events[0]
        if (!e || e.event.isDraft === true) continue
        const alert = isObject(e.event.alerts) ? e.event.alerts[a.alertId] : undefined
        if (isObject(alert) && typeof alert.acknowledged === 'string' && Date.parse(alert.acknowledged) >= a.at)
          continue
        out.push({
          at: a.at,
          alert: {
            '@type': 'CalendarAlert',
            accountId: account.id,
            calendarEventId: e.id,
            uid: String(e.event.uid),
            recurrenceId: a.recurrenceId,
            alertId: a.alertId,
          },
          event: e.event,
        })
      }
    }
    if (isView(store) && !store.isOwner) {
      for (const o of await this.#withOwnAlerts(store, calendars)) {
        const events = eventsOf(o)
        const parsed = this.#gw.parseCalendar(
          this.#gw.codec.serialize(
            this.#gw.codec.fromJSCalendar(events.map((e) => e.event) as unknown as JSCalendarEvent[]),
          ),
          o.name,
          this.#now(),
        )
        add(eventsOf({ ...o, parsed }), parsed.index.alarms)
      }
      return out.toSorted((x, y) => x.at - y.at)
    }
    for await (const page of store.query(
      { kind: 'calendar', collections: calendars.map((c) => c.id as CollectionId), alarms: { start, end } },
      { parsed: true },
    ))
      for (const o of page) if (o.parsed?.kind === 'calendar') add(eventsOf(o), o.parsed.index.alarms)
    return out.toSorted((x, y) => x.at - y.at)
  }

  /**
   * A sharee's events that carry its own alerts, with the owner's alerts replaced by them (the index holds only the
   * owner's alarms, so these are indexed again here).
   */
  async #withOwnAlerts(store: GroupwareView, calendars: readonly Collection[]): Promise<StoredObject[]> {
    const objects: StoredObject[] = []
    for (const c of calendars) for await (const page of store.get(c.id, null, { parsed: true })) objects.push(...page)
    const mine = await store.perUser(objects.map((o) => o.id as ObjectId))
    return objects.flatMap((o) => {
      const own = mine.get(o.id)
      if (!own?.alerts || o.parsed?.kind !== 'calendar') return []
      const events = eventsOf(o).map((e) => withPerUser(e.event, own))
      return [{ ...o, parsed: { ...o.parsed, events: events as unknown as JSCalendarEvent[] } }]
    })
  }

  /** Calls `emit` for each alert that triggers from now on; returns the stop function. */
  watch(
    account: JmapAccount,
    emit: (alert: CalendarAlert, due: Due) => void,
    onError: (err: Error) => void,
    opts: WatchOptions = {},
  ): () => void {
    let from = this.#now() - (opts.catchUpMs ?? 0)
    let timer: NodeJS.Timeout | undefined
    let stopped = false
    let running: Promise<void> = Promise.resolve()
    const tick = async () => {
      if (stopped) return
      clearTimeout(timer)
      const now = this.#now()
      // one read serves both: the alerts due by now (the clock may be fractional, so before now + 1) and the next one
      const due = await this.#due(account, from, now + 1 + DAY)
      from = now + 1
      for (const d of due) if (d.at < from && !stopped) emit(d.alert, d)
      const next = due.find((d) => d.at >= from)
      if (!stopped) timer = setTimeout(arm, Math.max(0, Math.min((next?.at ?? from + HOUR) - this.#now(), HOUR)))
    }
    const arm = () => {
      running = running.then(tick).catch(onError)
    }
    const unwatch = this.#gw.watch(account, arm)
    if (opts.delayMs) {
      timer = setTimeout(arm, opts.delayMs)
      timer.unref()
    } else arm()
    return () => {
      stopped = true
      clearTimeout(timer)
      unwatch()
    }
  }
}
