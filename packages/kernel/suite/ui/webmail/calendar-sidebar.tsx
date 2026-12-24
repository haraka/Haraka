import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { calendarText as cal } from '../../src/webmail/cal/calendar.i18n.ts'
import { fullDate, monthYear, weekdayName } from '../../src/webmail/cal/dates.ts'
import { viewRange } from '../../src/webmail/cal/layout.ts'
import { addMonths, DAY_MS, localMs, startOfMonth, toDate } from '../../src/webmail/cal/time.ts'
import { formatRoute, type Route } from '../../src/webmail/routes.ts'
import type { Calendar } from '../../src/webmail/cal/types.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { colourOf, newEventFor } from './calendar.tsx'
import { askConfirm, askText } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { contextMenu } from './menu.tsx'
import { openShare, ShareButton } from './sharing.tsx'

const PALETTE = ['#2f6fde', '#2e7d32', '#c62828', '#ef6c00', '#6a1b9a', '#00838f', '#ad1457', '#5d4037']
const colourNames = (): readonly string[] => [
  cal.t('colour.blue'),
  cal.t('colour.green'),
  cal.t('colour.red'),
  cal.t('colour.orange'),
  cal.t('colour.purple'),
  cal.t('colour.teal'),
  cal.t('colour.pink'),
  cal.t('colour.brown'),
]

/** The calendars: show/hide, colour, rename, new and delete. */
export function CalendarList(): JSX.Element {
  const t = useT(cal)
  const ctx = useApp()
  const { calendar, model } = ctx
  const calendars = useStore(calendar.store, (s) => s.calendars)
  const report = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  const rename = async (c: Calendar): Promise<void> => {
    const name = (
      await askText({
        title: t('calendars.renameTitle', { name: c.name }),
        label: t('calendars.namePrompt'),
        initial: c.name,
        confirm: t('calendars.renameConfirm'),
      })
    )?.trim()
    if (name && name !== c.name) report(calendar.updateCalendar(c.id, { name }))
  }
  const remove = async (c: Calendar): Promise<void> => {
    const sure = await askConfirm({
      title: t('calendars.deleteTitle', { name: c.name }),
      message: t('calendars.deleteConfirm', { name: c.name }),
      confirm: t('action.delete'),
      danger: true,
    })
    if (sure) report(calendar.destroyCalendar(c.id))
  }
  const showOnly = (id: string | null): void => {
    for (const c of calendars) {
      const isVisible = id === null || c.id === id
      if (c.isVisible !== isVisible) report(calendar.updateCalendar(c.id, { isVisible }))
    }
  }
  const menu = (c: Calendar) =>
    contextMenu(c.name, () => [
      c.myRights?.mayWriteAll !== false && {
        label: t('event.new'),
        icon: 'plus',
        run: () => newEventFor(ctx, { calendarId: c.id }),
      },
      '-',
      { label: t('calendars.showOnly'), run: () => showOnly(c.id) },
      { label: t('calendars.showAll'), disabled: calendars.every((x) => x.isVisible), run: () => showOnly(null) },
      {
        label: t('calendars.colour'),
        items: PALETTE.map((p, i) => ({
          label: colourNames()[i] as string,
          swatch: p,
          checked: c.color?.toLowerCase() === p,
          run: () => report(calendar.updateCalendar(c.id, { color: p })),
        })),
      },
      '-',
      { label: t('calendars.rename'), icon: 'drafts', run: () => rename(c) },
      c.myRights?.mayShare && {
        label: t('calendars.share'),
        icon: 'share',
        run: () => openShare({ kind: 'calendar', accountId: calendar.client.accountId, id: c.id, name: c.name }),
      },
      !c.isDefault && '-',
      !c.isDefault && { label: t('action.deleteMenu'), icon: 'trash', danger: true, run: () => remove(c) },
    ])
  return (
    <div class="calendar-list">
      <h3 class="side-head">{t('calendars.title')}</h3>
      <ul class="folders">
        {calendars.map((c) => (
          <li key={c.id} class="folder cal-item" data-calendar={c.name} onContextMenu={menu(c)}>
            <label class="check cal-toggle">
              <input
                type="checkbox"
                checked={c.isVisible}
                style={{ accentColor: colourOf(c) }}
                onChange={(e) => report(calendar.updateCalendar(c.id, { isVisible: e.currentTarget.checked }))}
              />
              <span class="name">{c.name}</span>
            </label>
            <input
              type="color"
              class="swatch"
              aria-label={t('calendars.colourOf', { name: c.name })}
              value={/^#[0-9a-f]{6}$/i.test(c.color ?? '') ? (c.color as string) : PALETTE[0]}
              onChange={(e) => report(calendar.updateCalendar(c.id, { color: e.currentTarget.value }))}
            />
            {c.myRights?.mayShare ? (
              <ShareButton
                target={{ kind: 'calendar', accountId: calendar.client.accountId, id: c.id, name: c.name }}
              />
            ) : null}
            <button
              type="button"
              class="icon-btn folder-delete"
              title={t('calendars.renameTitle', { name: c.name })}
              onClick={() => rename(c)}
            >
              <Icon name="drafts" label={t('calendars.renameTitle', { name: c.name })} />
            </button>
            {c.isDefault ? null : (
              <button
                type="button"
                class="icon-btn folder-delete"
                title={t('calendars.deleteTitle', { name: c.name })}
                onClick={() => remove(c)}
              >
                <Icon name="close" label={t('calendars.deleteTitle', { name: c.name })} />
              </button>
            )}
          </li>
        ))}
      </ul>
      <button
        type="button"
        class="link new-folder"
        onClick={async () => {
          const name = (
            await askText({
              title: t('calendars.new'),
              label: t('calendars.namePrompt'),
              confirm: t('calendars.createConfirm'),
            })
          )?.trim()
          if (name) report(calendar.createCalendar(name, PALETTE[calendars.length % PALETTE.length] as string))
        }}
      >
        <Icon name="plus" /> {t('calendars.new')}
      </button>
      <p class="muted small tz-note">{t('calendars.timeZone', { zone: calendar.zone })}</p>
    </div>
  )
}

/** A month to jump around in: the days the view shows are marked, a click shows that day in the same view. */
export function MiniMonth({ route }: { route: Route }): JSX.Element {
  const t = useT(cal)
  const { calendar, navigate } = useApp()
  useStore(calendar.store, (s) => s.occurrences)
  const view = route.kind === 'calendar' ? route.view : 'week'
  const anchor = route.kind === 'calendar' && route.date ? localMs(route.date) : calendar.today()
  const [month, setMonth] = useState(startOfMonth(anchor))
  useEffect(() => setMonth(startOfMonth(anchor)), [anchor])
  const first = month - ((new Date(month).getUTCDay() - calendar.firstDay + 7) % 7) * DAY_MS
  const days = Array.from({ length: 42 }, (_, i) => first + i * DAY_MS)
  const shown = viewRange(view, anchor, calendar.firstDay)
  const today = calendar.today()
  const go = (d: number): void =>
    navigate(formatRoute({ kind: 'calendar', view, date: toDate(d), account: route.account }))
  return (
    <section class="mini-month" aria-label={t('miniMonth.label')}>
      <div class="mini-head">
        <span class="mini-title">{monthYear(month)}</span>
        <button
          type="button"
          class="icon-btn"
          title={t('miniMonth.previous')}
          onClick={() => setMonth(addMonths(month, -1))}
        >
          <Icon name="back" label={t('miniMonth.previous')} />
        </button>
        <button
          type="button"
          class="icon-btn flip"
          title={t('miniMonth.next')}
          onClick={() => setMonth(addMonths(month, 1))}
        >
          <Icon name="back" label={t('miniMonth.next')} />
        </button>
      </div>
      <table class="mini-grid">
        <thead>
          <tr>
            {days.slice(0, 7).map((d) => (
              <th key={d} scope="col" class="muted" abbr={weekdayName(new Date(d).getUTCDay())}>
                {weekdayName(new Date(d).getUTCDay(), 'narrow')}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[0, 1, 2, 3, 4, 5].map((w) => (
            <tr key={w}>
              {days.slice(w * 7, w * 7 + 7).map((d) => (
                <td key={d}>
                  <button
                    type="button"
                    aria-label={fullDate(d)}
                    aria-current={d === today ? 'date' : undefined}
                    class={`mini-day${d >= shown.start && d < shown.end ? ' in-view' : ''}${d === today ? ' today' : ''}${new Date(d).getUTCMonth() === new Date(month).getUTCMonth() ? '' : ' other'}`}
                    onClick={() => go(d)}
                  >
                    {new Date(d).getUTCDate()}
                  </button>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}
