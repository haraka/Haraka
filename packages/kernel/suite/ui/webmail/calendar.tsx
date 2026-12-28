import type { JSX } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { calendarText as calText } from '../../src/webmail/cal/calendar.i18n.ts'
import { dateShort, dayFull, dayShort, hourText, timeText } from '../../src/webmail/cal/dates.ts'
import {
  type EventForm,
  formOf,
  newForm,
  participantEmail,
  withoutVideoLine,
} from '../../src/webmail/cal/event-form.ts'
import {
  agendaDays,
  type CalendarView,
  inAllDayRow,
  isCancelled,
  layoutDay,
  layoutRow,
  type Occurrence,
  overlaps,
  snap,
  stepAnchor,
  viewRange,
  viewTitle,
} from '../../src/webmail/cal/layout.ts'
import { joinCall } from '../../src/webmail/cal/join.ts'
import { clipLines } from '../../src/webmail/cal/link-text.ts'
import { DAY_MS, localMs, toDate, wallOf } from '../../src/webmail/cal/time.ts'
import type { CalendarEvent, Participant } from '../../src/webmail/cal/types.ts'
import type { Command } from '../../src/webmail/keys.ts'
import { formatRoute, parseRoute } from '../../src/webmail/routes.ts'
import type { Scope } from '../../src/webmail/state/calendar.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { myParticipant, type Partstat, statusWords } from '../../src/webmail/cal/rsvp.ts'
import { occurrenceLabel, searchHeading, titled, whenWords } from '../../src/webmail/cal/words.ts'
import { dateFormatter, localeTag } from '../../src/webmail/format.ts'
import { askConfirm } from './dialogs.tsx'
import { EventDialog, JoinCall, rsvpChoices, ScopeDialog } from './event-dialog.tsx'
import { type AppContext, useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { LinkedText } from './linked-text.tsx'
import { contextMenu, type MenuItem, shellEdges } from './menu.tsx'
import { useT } from './i18n.tsx'
import { dropdown } from './shell.tsx'
import { firstDayOfWeek, setWeekStartChoice, weekendDays, weekStartChoice } from './theme.ts'
import { Store } from '../../src/webmail/state/store.ts'

/** Pixels per hour in the day and week grids. */
const HOUR_PX = 48
const PX_PER_MIN = HOUR_PX / 60
const VIEW_KEYS: Readonly<Record<CalendarView, string>> = { day: 'd', week: 'w', month: 'm', agenda: 'a' }
/** Working hours: shaded outside, and the day and week views open at the hour before they start. */
const WORK_START = 9
const WORK_END = 17
const viewLabels = (): Readonly<Record<CalendarView, string>> => ({
  day: calText.t('view.day'),
  week: calText.t('view.week'),
  month: calText.t('view.month'),
  agenda: calText.t('view.agenda'),
})

interface NewEvent {
  readonly participants?: string
  readonly calendarId?: string
}

/** The next new event, asked for outside the calendar screen: "Invite to an event", a calendar's "New event". */
const asked = new Store<{ next: NewEvent | null }>({ next: null })

/** The top bar's calendar search; the calendar screen shows the matching events while it is not empty. */
export const calendarQuery = new Store<{ q: string }>({ q: '' })

const nextHour = (zone: string): number => Math.ceil(wallOf(Date.now(), zone) / 3_600_000) * 3_600_000

export function newEventFor(ctx: AppContext, next: NewEvent): void {
  asked.set({ next })
  if (parseRoute(location.hash).kind !== 'calendar')
    ctx.navigate(formatRoute({ kind: 'calendar', view: 'week', date: '' }))
}

export const colourOf = (c: { color?: string | null } | undefined): string => c?.color || 'var(--accent)'

interface Editing {
  readonly form: EventForm
  readonly occ: Occurrence | null
  readonly event: CalendarEvent | null
}

/** A change to an occurrence of a series waits for "this / following / all". */
interface PendingDrop {
  readonly occ: Occurrence
  readonly verb: 'move' | 'delete'
  readonly apply: (scope: Scope) => Promise<void>
}

export function CalendarScreen({ view, date }: { view: CalendarView; date: string }): JSX.Element {
  const t = useT(calText)
  const { calendar, model, navigate, screenKeys } = useApp()
  const status = useStore(calendar.store, (s) => s.status)
  const calendars = useStore(calendar.store, (s) => s.calendars)
  const occurrences = useStore(calendar.store, (s) => s.occurrences)
  const identities = useStore(calendar.store, (s) => s.identities)
  useEffect(() => {
    calendar.identities().catch(() => {})
  }, [calendar])
  const anchor = date ? localMs(date) : calendar.today()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [drop, setDrop] = useState<PendingDrop | null>(null)
  const [peek, setPeek] = useState<{ occ: Occurrence; el: HTMLElement } | null>(null)
  const show = useCallback((occ: Occurrence, el: HTMLElement) => setPeek({ occ, el }), [])

  useEffect(() => {
    calendar.start().catch((err) => model.notify(errorText(err), true))
  }, [calendar, model])
  useEffect(() => {
    if (status !== 'ready') return
    calendar.setView(view, anchor).catch((err) => model.notify(errorText(err), true))
  }, [calendar, model, status, view, anchor])

  const go = useCallback(
    (v: CalendarView, day: number) => navigate(formatRoute({ kind: 'calendar', view: v, date: toDate(day) })),
    [navigate],
  )
  const shown = useMemo(() => {
    const visible = new Set(calendars.filter((c) => c.isVisible).map((c) => c.id))
    return occurrences.filter((o) => visible.has(o.calendarId))
  }, [calendars, occurrences])
  const byId = useMemo(() => new Map(calendars.map((c) => [c.id, c])), [calendars])
  // a shared calendar: only what the owner allows (jmap-calendars §4 mayWriteAll)
  const writable = useMemo(() => calendars.filter((c) => c.myRights?.mayWriteAll !== false), [calendars])
  const mayWrite = (calendarId: string): boolean => byId.get(calendarId)?.myRights?.mayWriteAll !== false

  const create = useCallback(
    (start: number, allDay = false, calendarId?: string, participants = '') => {
      const cal = writable.find((c) => c.id === calendarId) ?? writable.find((c) => c.isDefault) ?? writable[0]
      if (cal === undefined) return
      setEditing({
        form: { ...newForm(start, { calendarId: cal.id, zone: calendar.zone, allDay }), participants },
        occ: null,
        event: null,
      })
    },
    [calendar, writable],
  )
  const next = useStore(asked, (s) => s.next)
  useEffect(() => {
    if (next === null || status !== 'ready' || writable.length === 0) return
    asked.set({ next: null })
    create(nextHour(calendar.zone), false, next.calendarId, next.participants)
  }, [next, status, writable, create, calendar])
  const open = useCallback(
    async (occ: Occurrence) => {
      try {
        await calendar.identities()
        const event = await calendar.event(occ.id)
        const base = occ.recurring ? await calendar.event(occ.baseId) : event
        // the occurrence's own times, the series' rule
        const form = formOf({ ...event, recurrenceRule: base.recurrenceRule }, calendar.zone)
        setEditing({ form, occ, event: { ...event, recurrenceRule: base.recurrenceRule } })
      } catch (err) {
        model.notify(errorText(err), true)
      }
    },
    [calendar, model],
  )
  const report = (p: Promise<void>): void => {
    p.catch((err) => {
      model.notify(errorText(err), true)
      calendar.load().catch(() => {})
    })
  }
  /** A drop on an occurrence of a series asks which occurrences move. */
  const dropped = (occ: Occurrence, apply: (scope: Scope) => Promise<void>): void => {
    if (!mayWrite(occ.calendarId)) {
      model.notify(t('event.readOnly'), true)
      calendar.load().catch(() => {})
    } else if (occ.recurring) setDrop({ occ, verb: 'move', apply })
    else report(apply('all'))
  }
  const duplicate = async (occ: Occurrence): Promise<void> => {
    const event = await calendar.event(occ.id)
    const base = occ.recurring ? await calendar.event(occ.baseId) : event
    const form = formOf({ ...event, recurrenceRule: base.recurrenceRule }, calendar.zone)
    const cal = writable.find((c) => c.id === form.calendarId) ?? writable.find((c) => c.isDefault) ?? writable[0]
    if (cal !== undefined)
      setEditing({
        form: {
          ...form,
          calendarId: cal.id,
          video: null,
          description: withoutVideoLine(form.description, event.virtualLocations?.video?.uri),
        },
        occ: null,
        event: null,
      })
  }
  const remove = async (occ: Occurrence): Promise<void> => {
    const apply = (scope: Scope): Promise<void> => calendar.remove(occ, scope)
    if (occ.recurring) return setDrop({ occ, verb: 'delete', apply })
    const sure = await askConfirm({
      title: t('event.deleteConfirm', { title: titled(occ.event.title) }),
      confirm: t('action.delete'),
      danger: true,
    })
    if (sure) report(apply('all'))
  }
  const rsvp = (occ: Occurrence, status: Partstat): Promise<boolean> =>
    calendar.rsvp(occ.baseId, status).then(
      () => {
        model.notify(t('rsvp.sent', { status: statusWords(status) }))
        return true
      },
      (err) => {
        model.notify(errorText(err), true)
        return false
      },
    )
  /** The user's own participant when they are invited (not the organiser): they answer Yes, Maybe or No. */
  const invited = (occ: Occurrence) => (occ.event.isOrigin === false ? myParticipant(occ.event, identities) : null)
  const eventMenu = (occ: Occurrence) =>
    contextMenu(titled(occ.event.title), () => [
      {
        label: mayWrite(occ.calendarId) ? t('action.edit') : t('action.open'),
        icon: 'drafts',
        hint: 'Enter',
        run: () => open(occ),
      },
      ...(invited(occ) === null
        ? []
        : [
            '-' as const,
            ...rsvpChoices().map(([status, label]) => ({
              label: t('rsvp.goingMenu', { answer: label }),
              checked: invited(occ)?.[1].participationStatus === status,
              run: () => rsvp(occ, status),
            })),
            '-' as const,
          ]),
      writable.length > 0 && {
        label: t('action.duplicate'),
        icon: 'plus',
        run: () => duplicate(occ).catch((err) => model.notify(errorText(err), true)),
      },
      mayWrite(occ.calendarId) && '-',
      mayWrite(occ.calendarId) && {
        label: t('action.deleteMenu'),
        icon: 'trash',
        danger: true,
        run: () => remove(occ),
      },
    ])

  // a layout effect: the keys must follow the view at once, before the next key press
  useLayoutEffect(() => {
    screenKeys.current = (command: Command): boolean => {
      // the address is ahead of the render when keys come quickly
      const r = parseRoute(location.hash)
      const v = r.kind === 'calendar' ? r.view : view
      const at = r.kind === 'calendar' && r.date ? localMs(r.date) : calendar.today()
      const run: Partial<Record<Command, () => void>> = {
        today: () => go(v, calendar.today()),
        nextPeriod: () => go(v, stepAnchor(v, at, 1)),
        prevPeriod: () => go(v, stepAnchor(v, at, -1)),
        dayView: () => go('day', at),
        weekView: () => go('week', at),
        monthView: () => go('month', at),
        agendaView: () => go('agenda', at),
        newEvent: () => create(at + 9 * 3_600_000),
      }
      if (command === 'back' && peek !== null) {
        setPeek(null)
        return true
      }
      const f = run[command]
      if (f === undefined || editing !== null || drop !== null) return false
      f()
      return true
    }
    return () => {
      screenKeys.current = null
    }
  }, [screenKeys, go, view, calendar, create, editing, drop, peek])

  const q = useStore(calendarQuery, (s) => s.q)
  const [found, setFound] = useState<readonly Occurrence[] | null>(null)
  useEffect(() => {
    if (q === '' || status !== 'ready') return setFound(null)
    let alive = true
    calendar.search(q).then(
      (list) => alive && setFound(list),
      (err) => model.notify(errorText(err), true),
    )
    return () => {
      alive = false
    }
  }, [q, status, calendar, model, occurrences])

  const { start, end } = viewRange(view, anchor, calendar.firstDay)
  const days = Array.from({ length: Math.round((end - start) / DAY_MS) }, (_, i) => start + i * DAY_MS)

  return (
    <section class="calendar" aria-label={t('calendar.label')} data-status={status}>
      <div class="cal-toolbar">
        <h2 class="cal-title" aria-live="polite">
          {viewTitle(view, anchor, calendar.firstDay, localeTag())}
        </h2>
        <fieldset class="segmented" aria-label={t('view.label')}>
          {(Object.keys(VIEW_KEYS) as CalendarView[]).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={v === view}
              aria-keyshortcuts={VIEW_KEYS[v]}
              title={`${viewLabels()[v]} (${VIEW_KEYS[v]})`}
              class={v === view ? 'current' : ''}
              onClick={() => go(v, anchor)}
            >
              {viewLabels()[v]}
            </button>
          ))}
        </fieldset>
        <button
          type="button"
          class="tool"
          aria-haspopup="menu"
          onClick={(e) => {
            const choice = weekStartChoice()
            const start = (label: string, day: number | null): MenuItem => ({
              label,
              checked: choice === day,
              run: () => {
                setWeekStartChoice(day)
                calendar.setFirstDay(firstDayOfWeek()).catch((err) => model.notify(errorText(err), true))
              },
            })
            dropdown(e, t('options.title'), [
              writable.length > 0 && {
                label: t('event.new'),
                icon: 'plus',
                hint: 'c',
                run: () => create(anchor + 9 * 3_600_000),
              },
              {
                label: t('options.weekStart'),
                items: [
                  start(t('options.weekStart.default'), null),
                  start(t('options.weekStart.monday'), 1),
                  start(t('options.weekStart.sunday'), 0),
                  start(t('options.weekStart.saturday'), 6),
                ],
              },
            ])
          }}
        >
          <Icon name="more" />
          <span class="tool-label">{t('options.label')}</span>
        </button>
        <span class="cal-nav">
          <button
            type="button"
            class="icon-btn"
            title={`${t('nav.previous')} (p)`}
            onClick={() => go(view, stepAnchor(view, anchor, -1))}
          >
            <Icon name="back" label={t('nav.previous')} />
          </button>
          <button type="button" onClick={() => go(view, calendar.today())} title={`${t('nav.today')} (t)`}>
            {t('nav.today')}
          </button>
          <button
            type="button"
            class="icon-btn flip"
            title={`${t('nav.next')} (n)`}
            onClick={() => go(view, stepAnchor(view, anchor, 1))}
          >
            <Icon name="back" label={t('nav.next')} />
          </button>
        </span>
      </div>
      {q !== '' ? (
        <SearchResults
          q={q}
          found={found}
          colour={(o) => colourOf(byId.get(o.calendarId))}
          onOpen={show}
          onMenu={eventMenu}
        />
      ) : null}
      {q === '' && (view === 'day' || view === 'week') ? (
        <TimeGrid
          days={days}
          occs={shown}
          today={calendar.today()}
          colour={(o) => colourOf(byId.get(o.calendarId))}
          onOpen={show}
          onMenu={eventMenu}
          onCreate={create}
          onDayClick={(d) => go('day', d)}
          onMove={(occ, s) => dropped(occ, (scope) => calendar.move(occ, s, scope))}
          onResize={(occ, e) => dropped(occ, (scope) => calendar.resize(occ, e, scope))}
        />
      ) : null}
      {q === '' && view === 'month' ? (
        <MonthGrid
          days={days}
          month={new Date(anchor).getUTCMonth()}
          occs={shown}
          today={calendar.today()}
          colour={(o) => colourOf(byId.get(o.calendarId))}
          onOpen={show}
          onMenu={eventMenu}
          onCreate={(d) => create(d + 9 * 3_600_000)}
          onDayClick={(d) => go('day', d)}
        />
      ) : null}
      {q === '' && view === 'agenda' ? (
        <Agenda
          occs={shown}
          start={start}
          end={end}
          colour={(o) => colourOf(byId.get(o.calendarId))}
          onOpen={show}
          onMenu={eventMenu}
        />
      ) : null}
      {peek !== null ? (
        <EventPopover
          key={peek.occ.id}
          occ={peek.occ}
          anchor={peek.el}
          calendarName={byId.get(peek.occ.calendarId)?.name ?? ''}
          colour={colourOf(byId.get(peek.occ.calendarId))}
          mayWrite={mayWrite(peek.occ.calendarId)}
          me={invited(peek.occ)}
          onRsvp={(status) => rsvp(peek.occ, status)}
          onEdit={() => {
            setPeek(null)
            open(peek.occ)
          }}
          onDuplicate={() => {
            setPeek(null)
            duplicate(peek.occ).catch((err) => model.notify(errorText(err), true))
          }}
          onDelete={() => {
            setPeek(null)
            remove(peek.occ)
          }}
          onClose={() => setPeek(null)}
        />
      ) : null}
      {editing !== null ? (
        <EventDialog
          initial={editing.form}
          existing={editing.event}
          recurring={editing.occ?.recurring ?? false}
          onClose={() => setEditing(null)}
          onSave={async (form, scope, send) => {
            if (editing.occ === null) await calendar.create(form, send)
            else await calendar.save(editing.occ, form, scope, send)
          }}
          readOnly={editing.occ !== null && !mayWrite(editing.occ.calendarId)}
          onDelete={
            editing.occ === null || !mayWrite(editing.occ.calendarId)
              ? null
              : (scope) => calendar.remove(editing.occ as Occurrence, scope)
          }
          onRsvp={
            editing.occ === null
              ? null
              : async (status) => {
                  await calendar.rsvp((editing.occ as Occurrence).baseId, status)
                  model.notify(t('rsvp.sent', { status: statusWords(status) }))
                }
          }
        />
      ) : null}
      {drop !== null ? (
        <ScopeDialog
          verb={drop.verb}
          scopes={['this', 'following', 'all']}
          onPick={(scope) => {
            setDrop(null)
            report(drop.apply(scope))
          }}
          onClose={() => {
            setDrop(null)
            calendar.load().catch(() => {})
          }}
        />
      ) : null}
    </section>
  )
}

type EventMenu = (o: Occurrence) => (e: MouseEvent) => void

interface Drag {
  readonly occ: Occurrence
  readonly mode: 'move' | 'resize'
  readonly x: number
  readonly y: number
  /** Minutes moved, snapped. */
  readonly minutes: number
  readonly days: number
  readonly moved: boolean
  /** The pressed box, for opening its popover on release. */
  readonly box: HTMLElement
}

/** Day and week views: an all-day row, then a time grid with drag to move and resize. */
function TimeGrid({
  days,
  occs,
  today,
  colour,
  onOpen,
  onMenu,
  onCreate,
  onDayClick,
  onMove,
  onResize,
}: {
  days: readonly number[]
  occs: readonly Occurrence[]
  today: number
  colour: (o: Occurrence) => string
  onOpen: (o: Occurrence, el: HTMLElement) => void
  onMenu: EventMenu
  onCreate: (start: number, allDay?: boolean) => void
  onDayClick: (day: number) => void
  onMove: (o: Occurrence, start: number) => void
  onResize: (o: Occurrence, end: number) => void
}): JSX.Element {
  const t = useT(calText)
  const scroller = useRef<HTMLDivElement>(null)
  const columns = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = (WORK_START - 1) * HOUR_PX
  }, [])
  const { calendar } = useApp()
  const weekend = weekendDays()
  const rows = layoutRow(occs, days)
  const lanes = Math.max(0, ...rows.map((r) => r.lane + 1))

  // A move into another day re-creates the box, which drops its pointer capture; the window still sees the gesture.
  const live = useRef<{ track: (e: PointerEvent) => void; finish: () => void } | null>(null)
  const stopListening = useRef<(() => void) | null>(null)
  const listen = (): void => {
    stopListening.current?.()
    const move = (e: PointerEvent): void => live.current?.track(e)
    const stop = (): void => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', cancel)
      stopListening.current = null
    }
    const up = (): void => {
      stop()
      live.current?.finish()
    }
    const cancel = (): void => {
      stop()
      setDrag(null)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', cancel)
    stopListening.current = stop
  }
  const begin = (e: PointerEvent, occ: Occurrence, mode: Drag['mode']): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    listen()
    const box = (e.currentTarget as HTMLElement).closest('.event-box') as HTMLElement
    setDrag({ occ, mode, x: e.clientX, y: e.clientY, minutes: 0, days: 0, moved: false, box })
  }
  const track = (e: PointerEvent): void => {
    if (drag === null) return
    const width = (columns.current?.clientWidth ?? 1) / days.length
    const minutes = snap((e.clientY - drag.y) / PX_PER_MIN)
    const dayDelta = drag.mode === 'move' ? Math.round((e.clientX - drag.x) / width) : 0
    const moved = drag.moved || Math.abs(e.clientY - drag.y) > 4 || Math.abs(e.clientX - drag.x) > 4
    if (minutes !== drag.minutes || dayDelta !== drag.days || moved !== drag.moved)
      setDrag({ ...drag, minutes, days: dayDelta, moved })
  }
  const finish = (): void => {
    if (drag === null) return
    setDrag(null)
    const { occ, minutes, mode } = drag
    const delta = minutes * 60_000 + drag.days * DAY_MS
    if (!drag.moved) onOpen(occ, drag.box)
    else if (delta !== 0 && mode === 'move') onMove(occ, occ.start + delta)
    else if (delta !== 0) onResize(occ, occ.end + delta)
  }
  live.current = { track, finish }
  useEffect(() => () => stopListening.current?.(), [])

  const shift = (o: Occurrence): { start: number; end: number } => {
    if (drag === null || drag.occ.id !== o.id || !drag.moved) return { start: o.start, end: o.end }
    const delta = drag.minutes * 60_000 + drag.days * DAY_MS
    return drag.mode === 'move'
      ? { start: o.start + delta, end: o.end + delta }
      : { start: o.start, end: Math.max(o.start + 15 * 60_000, o.end + delta) }
  }
  const placed = occs.map((o) => ({ ...o, ...shift(o) }))

  return (
    <div
      class="cal-grid"
      style={{
        '--days': days.length,
        '--work-start': `${WORK_START * HOUR_PX}px`,
        '--work-end': `${WORK_END * HOUR_PX}px`,
      }}
    >
      <div class="cal-head">
        <div class="gutter zone muted small" title={calendar.zone}>
          {zoneName(calendar.zone)}
        </div>
        {days.map((d) => (
          <button
            key={d}
            type="button"
            class={`day-head${d === today ? ' today' : ''}`}
            onClick={() => onDayClick(d)}
            aria-label={dayFull(d)}
          >
            <span>{dayShort(d)}</span> <strong>{new Date(d).getUTCDate()}</strong>
          </button>
        ))}
      </div>
      <div class="cal-allday" style={{ '--lanes': lanes }}>
        <div class="gutter muted small">{t('grid.allDay')}</div>
        {days.map((d, i) => (
          <button
            key={d}
            type="button"
            class="allday-cell"
            style={{ gridColumn: i + 2 }}
            aria-label={t('grid.newAllDay', { day: dayFull(d) })}
            onClick={() => onCreate(d, true)}
          />
        ))}
        {rows.map((r) => (
          <button
            key={r.occ.id}
            type="button"
            class={`event-bar${isCancelled(r.occ) ? ' cancelled' : ''}`}
            style={{ gridColumn: `${r.first + 2} / span ${r.span}`, gridRow: r.lane + 1, '--c': colour(r.occ) }}
            aria-label={occurrenceLabel(r.occ)}
            onClick={(e) => onOpen(r.occ, e.currentTarget)}
            onContextMenu={onMenu(r.occ)}
          >
            {titled(r.occ.event.title)}
          </button>
        ))}
      </div>
      <div class="cal-scroll" ref={scroller}>
        <div class="cal-body">
          <div class="gutter hours" aria-hidden="true">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} class="hour-label" style={{ top: `${h * HOUR_PX}px` }}>
                {h === 0 ? '' : hourText(Date.UTC(2000, 0, 1, h))}
              </span>
            ))}
            {days.includes(today) ? <NowLine label /> : null}
          </div>
          <div class="cal-columns" ref={columns}>
            {days.map((d) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: the keyboard creates events with `c` and the New event button
              <div
                key={d}
                class={`cal-col${d === today ? ' today' : ''}${weekend.includes(new Date(d).getUTCDay()) ? ' off' : ''}`}
                data-day={toDate(d)}
                onClick={(e) => {
                  if (e.target !== e.currentTarget) return
                  const minutes = Math.floor(e.offsetY / PX_PER_MIN / 30) * 30
                  onCreate(d + minutes * 60_000)
                }}
              >
                {layoutDay(placed, d).map((b) => {
                  const o = occs.find((x) => x.id === b.occ.id) as Occurrence
                  return (
                    <button
                      key={b.occ.id}
                      type="button"
                      class={`event-box${b.height < 45 ? ' short' : ''}${isCancelled(o) ? ' cancelled' : ''}${drag?.occ.id === o.id && drag.moved ? ' dragging' : ''}`}
                      data-event={o.event.title}
                      style={{
                        top: `${b.top * PX_PER_MIN}px`,
                        height: `${b.height * PX_PER_MIN}px`,
                        left: `${(b.column / b.columns) * 100}%`,
                        width: `${100 / b.columns}%`,
                        '--c': colour(o),
                      }}
                      aria-label={occurrenceLabel(o)}
                      onContextMenu={onMenu(o)}
                      onPointerDown={(e) => begin(e, o, 'move')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onOpen(o, e.currentTarget)
                        }
                      }}
                    >
                      <span class="event-time">{timeText(b.occ.start)}</span>
                      <span class="event-title">{titled(o.event.title)}</span>
                      {b.height >= 60 && Object.values(o.event.locations ?? {})[0]?.name ? (
                        <span class="event-where">{Object.values(o.event.locations ?? {})[0]?.name}</span>
                      ) : null}
                      <span class="resize" aria-hidden="true" onPointerDown={(e) => begin(e, o, 'resize')} />
                    </button>
                  )
                })}
                {d === today ? <NowLine /> : null}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Clicking an event: its details beside it, with Edit and Delete; Escape or a click elsewhere closes it. */
function EventPopover({
  occ,
  anchor,
  calendarName,
  colour,
  mayWrite,
  me,
  onRsvp,
  onEdit,
  onDuplicate,
  onDelete,
  onClose,
}: {
  occ: Occurrence
  anchor: HTMLElement
  calendarName: string
  colour: string
  mayWrite: boolean
  /** The user's participant when invited: Yes / Maybe / No right here. */
  me: readonly [id: string, participant: Participant] | null
  onRsvp: (status: Partstat) => Promise<boolean>
  onEdit: () => void
  onDuplicate: () => void
  onDelete: () => void
  onClose: () => void
}): JSX.Element {
  const t = useT(calText)
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const e = occ.event
  const location = Object.values(e.locations ?? {})[0]?.name
  const cancelled = isCancelled(occ)
  const join = cancelled ? null : joinCall(e)
  const people = Object.values(e.participants ?? {})
  const [answer, setAnswer] = useState(me?.[1].participationStatus)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const r = anchor.getBoundingClientRect()
    const edge = shellEdges(el)
    const vh = document.documentElement.clientHeight
    let left = r.right + 8
    if (left + el.offsetWidth > edge.right - 8) left = r.left - el.offsetWidth - 8
    if (left < edge.left + 8) left = Math.max(edge.left + 8, Math.min(edge.right - el.offsetWidth - 8, r.left))
    const top = Math.max(8, Math.min(vh - el.offsetHeight - 8, r.top))
    setPos({ left, top })
  }, [anchor])
  useEffect(() => {
    if (pos === null) return
    ref.current?.querySelector<HTMLElement>('button.primary')?.focus()
  }, [pos === null])
  // The call site passes a new `onClose` on every render; depending on it would hand the focus back to the event on each one.
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const outside = (ev: PointerEvent): void => {
      const t = ev.target as Node
      if (!ref.current?.contains(t) && !anchor.contains(t)) close.current()
    }
    addEventListener('pointerdown', outside, true)
    return () => {
      removeEventListener('pointerdown', outside, true)
      if (anchor.isConnected) anchor.focus({ preventScroll: true })
    }
  }, [anchor])
  return (
    <div
      ref={ref}
      class="event-popover"
      role="dialog"
      aria-label={titled(e.title)}
      style={pos === null ? { visibility: 'hidden', left: 0, top: 0 } : { left: `${pos.left}px`, top: `${pos.top}px` }}
      onKeyDown={(ev) => {
        if (ev.key !== 'Escape') return
        ev.stopPropagation()
        onClose()
      }}
    >
      <div class="popover-head">
        <span class="dot" style={{ background: colour }} aria-hidden="true" />
        <span class="muted small">{calendarName}</span>
        <button type="button" class="icon-btn push-right" title={`${t('action.close')} (Esc)`} onClick={onClose}>
          <Icon name="close" label={t('action.close')} />
        </button>
      </div>
      <h3>{titled(e.title)}</h3>
      <p class="popover-when">{whenWords(occ)}</p>
      {cancelled ? <p class="muted">{t('popover.cancelled')}</p> : null}
      {location ? (
        <p class="muted popover-location">
          <LinkedText text={location} />
        </p>
      ) : null}
      {join ? <JoinCall call={join} /> : null}
      {e.description ? (
        <EventDescription text={withoutVideoLine(e.description, e.virtualLocations?.video?.uri)} />
      ) : null}
      {occ.recurring || e.recurrenceRule ? <p class="muted small">{t('popover.repeats')}</p> : null}
      {people.length ? (
        <ul class="participants" aria-label={t('participants.replies')}>
          {people.map((p, i) => (
            <li key={i}>
              {p.name || participantEmail(p)} <span class="muted">· {statusWords(p.participationStatus)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {me !== null && !cancelled ? (
        <fieldset class="rsvp" aria-label={t('rsvp.question')}>
          <span>{t('rsvp.question')}</span>
          {rsvpChoices().map(([status, label]) => (
            <button
              key={status}
              type="button"
              aria-pressed={answer === status}
              class={answer === status ? 'current' : ''}
              onClick={() => {
                const before = answer
                setAnswer(status)
                onRsvp(status).then((sent) => sent || setAnswer(before))
              }}
            >
              {label}
            </button>
          ))}
        </fieldset>
      ) : null}
      <div class="popover-actions">
        <button type="button" class="primary" onClick={onEdit}>
          {mayWrite ? t('action.edit') : t('action.open')}
        </button>
        {mayWrite ? (
          <button type="button" onClick={onDuplicate}>
            {t('action.duplicate')}
          </button>
        ) : null}
        {mayWrite ? (
          <button type="button" class="danger" onClick={onDelete}>
            {t('action.delete')}
          </button>
        ) : null}
      </div>
    </div>
  )
}

const DESCRIPTION_LINES = 6
const DESCRIPTION_LINES_ALL = 60

/** The first lines of an event's description, with its addresses as links; the rest on request. */
function EventDescription({ text }: { text: string }): JSX.Element | null {
  const t = useT(calText)
  const [more, setMore] = useState(false)
  const brief = useMemo(() => clipLines(text, DESCRIPTION_LINES), [text])
  const full = useMemo(() => clipLines(text, DESCRIPTION_LINES_ALL), [text])
  if (brief.text === '') return null
  const shown = more ? full : brief
  return (
    <div class="popover-description">
      <p class="small">
        <LinkedText text={shown.text} />
        {shown.clipped ? '…' : ''}
      </p>
      {full.text !== brief.text ? (
        <button type="button" class="link small" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? t('popover.showLess') : t('popover.showMore')}
        </button>
      ) : null}
    </div>
  )
}

/** The current time across today's column, or (`label`) as a time in the hours gutter. */
function NowLine({ label = false }: { label?: boolean }): JSX.Element {
  useT(calText)
  const { calendar } = useApp()
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])
  const minutes = nowMinutes(calendar.zone)
  const top = `${minutes * PX_PER_MIN}px`
  if (label)
    return (
      <span class="now-label" style={{ top }}>
        {timeText(Date.UTC(2000, 0, 1, Math.floor(minutes / 60), minutes % 60))}
      </span>
    )
  return <div class="now-line" style={{ top }} aria-hidden="true" />
}

/** The zone's short name for the time column ("GMT", "CET"); the IANA name when there is none. */
function zoneName(zone: string): string {
  const part = dateFormatter({ timeZone: zone, timeZoneName: 'short' })
    .formatToParts(Date.now())
    .find((p) => p.type === 'timeZoneName')
  return part?.value ?? zone
}

function nowMinutes(zone: string): number {
  // numeric parts only: the locale picks no digits, separators or order that the code reads
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(Date.now())
  const n = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0)
  return n('hour') * 60 + n('minute')
}

const MONTH_ROWS_SHOWN = 4

function MonthGrid({
  days,
  month,
  occs,
  today,
  colour,
  onOpen,
  onMenu,
  onCreate,
  onDayClick,
}: {
  days: readonly number[]
  month: number
  occs: readonly Occurrence[]
  today: number
  colour: (o: Occurrence) => string
  onOpen: (o: Occurrence, el: HTMLElement) => void
  onMenu: EventMenu
  onCreate: (day: number) => void
  onDayClick: (day: number) => void
}): JSX.Element {
  const t = useT(calText)
  return (
    <div class="cal-month" style={{ '--weeks': days.length / 7 }}>
      {days.slice(0, 7).map((d) => (
        <div key={`h${d}`} class="month-head muted">
          {dayShort(d)}
        </div>
      ))}
      {days.map((d) => {
        const items = occs
          .filter((o) => overlaps(o, d, d + DAY_MS))
          .toSorted((a, b) => Number(inAllDayRow(b)) - Number(inAllDayRow(a)) || a.start - b.start)
        return (
          // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: the keyboard creates events with `c` and the New event button
          <div
            key={d}
            class={`month-cell${new Date(d).getUTCMonth() === month ? '' : ' other'}${d === today ? ' today' : ''}`}
            data-day={toDate(d)}
            onClick={(e) => e.target === e.currentTarget && onCreate(d)}
          >
            <button type="button" class="link day-num" aria-label={dayFull(d)} onClick={() => onDayClick(d)}>
              {new Date(d).getUTCDate()}
            </button>
            {items.slice(0, MONTH_ROWS_SHOWN).map((o) => (
              <button
                key={o.id}
                type="button"
                class={`month-event${inAllDayRow(o) ? ' allday' : ''}${isCancelled(o) ? ' cancelled' : ''}`}
                style={{ '--c': colour(o) }}
                aria-label={occurrenceLabel(o)}
                onClick={(e) => onOpen(o, e.currentTarget)}
                onContextMenu={onMenu(o)}
              >
                {inAllDayRow(o) ? null : <span class="event-time">{timeText(o.start)}</span>} {titled(o.event.title)}
              </button>
            ))}
            {items.length > MONTH_ROWS_SHOWN ? (
              <button type="button" class="link more" onClick={() => onDayClick(d)}>
                {t('month.more', { count: items.length - MONTH_ROWS_SHOWN })}
              </button>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function SearchResults({
  q,
  found,
  colour,
  onOpen,
  onMenu,
}: {
  q: string
  found: readonly Occurrence[] | null
  colour: (o: Occurrence) => string
  onOpen: (o: Occurrence, el: HTMLElement) => void
  onMenu: EventMenu
}): JSX.Element {
  const t = useT(calText)
  return (
    <section class="cal-agenda" aria-label={t('search.label')}>
      <h3 class="muted">{searchHeading(q, found === null ? null : found.length)}</h3>
      <ul>
        {(found ?? []).map((o) => (
          <li key={o.id}>
            <button
              type="button"
              class={`agenda-event${isCancelled(o) ? ' cancelled' : ''}`}
              style={{ '--c': colour(o) }}
              onClick={(e) => onOpen(o, e.currentTarget)}
              onContextMenu={onMenu(o)}
            >
              <span class="dot" aria-hidden="true" />
              <span class="agenda-time">
                {dateShort(o.start)}
                {inAllDayRow(o) ? '' : `, ${timeText(o.start)}`}
              </span>
              <span class="event-title">{titled(o.event.title)}</span>
              {Object.values(o.event.locations ?? {})[0]?.name ? (
                <span class="muted">{Object.values(o.event.locations ?? {})[0]?.name}</span>
              ) : null}
              {o.event.recurrenceRule ? <span class="muted small">{t('agenda.repeats')}</span> : null}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Agenda({
  occs,
  start,
  end,
  colour,
  onOpen,
  onMenu,
}: {
  occs: readonly Occurrence[]
  start: number
  end: number
  colour: (o: Occurrence) => string
  onOpen: (o: Occurrence, el: HTMLElement) => void
  onMenu: EventMenu
}): JSX.Element {
  const t = useT(calText)
  const list = agendaDays(occs, start, end)
  return (
    <div class="cal-agenda">
      {list.length === 0 ? <p class="muted">{t('agenda.empty')}</p> : null}
      {list.map(({ day, items }) => (
        <section key={day} class="agenda-day" aria-label={dayFull(day)}>
          <h3>{dayFull(day)}</h3>
          <ul>
            {items.map((o) => (
              <li key={o.id}>
                <button
                  type="button"
                  class={`agenda-event${isCancelled(o) ? ' cancelled' : ''}`}
                  style={{ '--c': colour(o) }}
                  onClick={(e) => onOpen(o, e.currentTarget)}
                  onContextMenu={onMenu(o)}
                >
                  <span class="dot" aria-hidden="true" />
                  <span class="agenda-time">
                    {inAllDayRow(o)
                      ? t('agenda.allDay')
                      : t('agenda.range', { start: timeText(o.start), end: timeText(o.end) })}
                  </span>
                  <span class="event-title">{titled(o.event.title)}</span>
                  {Object.values(o.event.locations ?? {})[0]?.name ? (
                    <span class="muted">{Object.values(o.event.locations ?? {})[0]?.name}</span>
                  ) : null}
                  {o.recurring ? <span class="muted small">{t('agenda.repeats')}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
