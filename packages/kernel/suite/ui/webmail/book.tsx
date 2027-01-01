import { type JSX, render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import {
  type Booking,
  BookingApi,
  BookingApiError,
  type PublicPage,
  parseBookPath,
  type SlotTime,
  addDays,
  dayIn,
  visitorZone,
  weekDays,
  weekRange,
} from '../../src/webmail/book.ts'
import { bookingVisitor as texts } from '../../src/webmail/book.i18n.ts'
import { dateFormatter } from '../../src/webmail/format.ts'
import { AppLocale, pageLanguage } from '../../src/webmail/locale.ts'
import { applyAppearance } from './appearance.ts'
import './styles.css'
import './book.css'

const t = texts.t

/**
 * The visitor's language: `?lang=`, this device's choice, the page's (the server wrote it into `<html data-lang>`: the
 * page's own language, else the visitor's request), then the browser's. It is settled before the first render and does
 * not change. The webmail's `appLocale` also tells the service worker, which a public page must not do.
 */
const bookLocale = new AppLocale({
  storage: localStorage,
  search: location.search,
  languages: navigator.languages,
  page: pageLanguage(window as { __LANG__?: unknown }, document.documentElement),
  root: document.documentElement,
})

const zones = (current: string): string[] => {
  const all = Intl.supportedValuesOf('timeZone')
  return all.includes(current) ? all : [current, ...all]
}

const fmt = (zone: string, o: Intl.DateTimeFormatOptions) => dateFormatter({ timeZone: zone, ...o })
const timeLabel = (iso: string, zone: string) => fmt(zone, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso))
const whenLabel = (iso: string, zone: string) =>
  fmt(zone, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))

const dayLabel = (day: string, empty: boolean) => {
  const date = dayFmt({ weekday: 'long', day: 'numeric', month: 'long' }).format(dayDate(day))
  return empty ? t('day.label.none', { date }) : date
}

const tokenOf = (b: Booking) => b.url.slice(b.url.lastIndexOf('/') + 1)

function PageHead({ page }: { page: PublicPage }): JSX.Element {
  const isUrl = page.location.startsWith('https://') || page.location.startsWith('http://')
  return (
    <header class="book-head">
      {page.shownAs ? <p class="book-owner">{page.shownAs}</p> : null}
      <h1 id="book-title">{page.title}</h1>
      <p class="book-facts">
        <span>{t('facts.duration', { minutes: page.duration })}</span>
        {page.video ? <span>{t('facts.video')}</span> : null}
        {page.location ? (
          <span>
            {isUrl ? (
              <a href={page.location} rel="noopener noreferrer">
                {page.location}
              </a>
            ) : (
              page.location
            )}
          </span>
        ) : null}
      </p>
      {page.description ? <p class="book-description">{page.description}</p> : null}
    </header>
  )
}

function ZonePicker({ zone, onChange }: { zone: string; onChange: (z: string) => void }): JSX.Element {
  return (
    <label class="book-zone">
      {t('zone.label')}
      <select onChange={(e) => onChange(e.currentTarget.value)}>
        {zones(zone).map((z) => (
          <option key={z} value={z} selected={z === zone}>
            {z.replaceAll('_', ' ')}
          </option>
        ))}
      </select>
    </label>
  )
}

/** `day`, or `min` when `day` is earlier (both `YYYY-MM-DD`). */
const notBefore = (day: string, min: string) => (day.localeCompare(min) < 0 ? min : day)
const dayDate = (day: string) => new Date(`${day}T12:00:00Z`)
const dayFmt = (o: Intl.DateTimeFormatOptions) => dateFormatter({ timeZone: 'UTC', ...o })

/**
 * A week as a strip of days (those without a free time greyed out) and the chosen day's times, in the visitor's zone.
 * One day's times at a time keeps a phone screen short.
 */
function SlotPicker({
  api,
  zone,
  onPage,
  onPick,
}: {
  api: BookingApi
  zone: string
  onPage?: (p: PublicPage) => void
  onPick: (s: SlotTime) => void
}): JSX.Element {
  const today = dayIn(new Date().toISOString(), zone)
  const [first, setFirst] = useState(today)
  const [slots, setSlots] = useState<SlotTime[] | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [daysAhead, setDaysAhead] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    setSlots(null)
    const { from, to } = weekRange(first)
    api
      .slots(from, to)
      .then((r) => {
        if (!live) return
        onPage?.(r.page)
        setDaysAhead(r.page.daysAhead)
        setSlots(r.slots)
      })
      .catch((err: Error) => live && setError(err.message))
    return () => {
      live = false
    }
  }, [first])
  const week = weekDays(notBefore(first, today), slots ?? [], zone)
  const open = week.filter((d) => d.slots.length > 0)
  const day = week.find((d) => d.day === chosen && d.slots.length > 0) ?? open[0]
  const range = `${dayFmt({ day: 'numeric', month: 'short' }).format(dayDate(week[0]?.day as string))} – ${dayFmt({
    day: 'numeric',
    month: 'short',
  }).format(dayDate(week[6]?.day as string))}`
  return (
    <section class="book-slots" aria-labelledby="book-week">
      <div class="book-week">
        <button
          type="button"
          class="link"
          disabled={first <= today}
          onClick={() => {
            setChosen(null)
            setFirst(notBefore(addDays(first, -7), today))
          }}
        >
          {t('week.earlier')}
        </button>
        <h2 id="book-week">{range}</h2>
        <button
          type="button"
          class="link"
          disabled={daysAhead !== null && addDays(notBefore(first, today), 7) > addDays(today, daysAhead)}
          onClick={() => {
            setChosen(null)
            setFirst(addDays(notBefore(first, today), 7))
          }}
        >
          {t('week.later')}
        </button>
      </div>
      <fieldset class="book-days">
        <legend class="visually-hidden">{t('days.legend')}</legend>
        {week.map((d) => (
          <button
            type="button"
            key={d.day}
            class="book-daybtn"
            disabled={slots === null || d.slots.length === 0}
            aria-pressed={d.day === day?.day}
            aria-label={dayLabel(d.day, d.slots.length === 0)}
            onClick={() => setChosen(d.day)}
          >
            <span class="book-wd">{dayFmt({ weekday: 'short' }).format(dayDate(d.day))}</span>
            <span class="book-dn">{dayFmt({ day: 'numeric' }).format(dayDate(d.day))}</span>
          </button>
        ))}
      </fieldset>
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : slots === null ? (
        <p class="muted">{t('loading')}</p>
      ) : !day ? (
        <p class="muted">{t('week.none')}</p>
      ) : (
        <div class="book-day">
          <h3>{dayFmt({ weekday: 'long', day: 'numeric', month: 'long' }).format(dayDate(day.day))}</h3>
          <ul class="book-times">
            {day.slots.map((s) => (
              <li key={s.start}>
                <button type="button" aria-label={whenLabel(s.start, zone)} onClick={() => onPick(s)}>
                  {timeLabel(s.start, zone)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function BookForm({
  api,
  slot,
  zone,
  onBack,
  onBooked,
}: {
  api: BookingApi
  slot: SlotTime
  zone: string
  onBack: (taken: boolean) => void
  onBooked: (b: Booking) => void
}): JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<BookingApiError | null>(null)
  const submit = async (e: Event) => {
    e.preventDefault()
    const form = new FormData(e.currentTarget as HTMLFormElement)
    const v = (k: string) => String(form.get(k) ?? '')
    setBusy(true)
    setError(null)
    try {
      onBooked(
        await api.book({
          start: slot.start,
          name: v('name'),
          email: v('email'),
          note: v('note'),
          website: v('website'),
        }),
      )
    } catch (err) {
      if (!(err instanceof BookingApiError)) throw err
      if (err.code === 'taken') onBack(true)
      else setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form class="book-form" onSubmit={submit}>
      <h2 tabIndex={-1} ref={(h) => h?.focus()}>
        {whenLabel(slot.start, zone)}
      </h2>
      <label>
        {t('form.name')}
        <input name="name" autocomplete="name" required maxLength={200} aria-invalid={error?.field === 'name'} />
      </label>
      <label>
        {t('form.email')}
        <input
          name="email"
          type="email"
          autocomplete="email"
          required
          maxLength={254}
          aria-invalid={error?.field === 'email'}
        />
      </label>
      <label>
        {t('form.note')}
        <textarea name="note" rows={3} maxLength={2000} />
      </label>
      <div class="book-hp" aria-hidden="true">
        <label>
          {t('form.website')}
          <input name="website" tabIndex={-1} autocomplete="off" />
        </label>
      </div>
      {error ? (
        <p class="error" role="alert">
          {error.message}
        </p>
      ) : null}
      <div class="book-actions">
        <button type="button" onClick={() => onBack(false)}>
          {t('form.back')}
        </button>
        <button class="primary" type="submit" disabled={busy}>
          {busy ? t('form.booking') : t('form.book')}
        </button>
      </div>
    </form>
  )
}

/** The visitor's booking: when, add to calendar, move or cancel. */
function Manage({
  api,
  token,
  page,
  zone,
}: {
  api: BookingApi
  token: string
  page: PublicPage
  zone: string
}): JSX.Element {
  const [booking, setBooking] = useState<Booking | null>(null)
  const [state, setState] = useState<'view' | 'move' | 'cancelled' | 'gone'>('view')
  const [error, setError] = useState<string | null>(null)
  const [moved, setMoved] = useState(false)
  useEffect(() => {
    api.booking(token).then(
      (r) => setBooking(r.booking),
      () => setState('gone'),
    )
  }, [token])
  const act = async (fn: () => Promise<void>) => {
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  if (state === 'gone') return <p role="status">{t('manage.gone')}</p>
  if (state === 'cancelled')
    return (
      <section class="book-done" role="status">
        <h2>{t('manage.cancelled')}</h2>
        <p>{page.shownAs ? t('manage.cancelled.told', { name: page.shownAs }) : t('manage.cancelled.body')}</p>
        <a class="button" href={`/book/${page.slug}`}>
          {t('manage.again')}
        </a>
      </section>
    )
  if (!booking) return <p class="muted">{t('loading')}</p>
  return (
    <section class="book-done">
      <h2 tabIndex={-1} ref={(h) => h?.focus()}>
        {state === 'move' ? t('manage.move') : t('manage.booked')}
      </h2>
      <p class="book-when" role="status">
        {moved ? t('manage.when.moved', { when: whenLabel(booking.start, zone) }) : whenLabel(booking.start, zone)}
      </p>
      <p class="muted">
        {booking.name} · {booking.email}
      </p>
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      {state === 'move' ? (
        <>
          <SlotPicker
            api={api}
            zone={zone}
            onPick={(s) =>
              void act(async () => {
                setBooking(await api.reschedule(token, s.start))
                setMoved(true)
                setState('view')
              })
            }
          />
          <button type="button" onClick={() => setState('view')}>
            {t('manage.keep')}
          </button>
        </>
      ) : (
        <div class="book-actions">
          {booking.videoUrl ? (
            <a class="button primary" href={booking.videoUrl}>
              {t('manage.join')}
            </a>
          ) : null}
          <a
            class={`button${booking.videoUrl ? '' : ' primary'}`}
            href={`/book/${page.slug}/b/${token}/event.ics`}
            download={`${page.slug}.ics`}
          >
            {t('manage.ics')}
          </a>
          <button type="button" onClick={() => setState('move')}>
            {t('manage.reschedule')}
          </button>
          <button
            type="button"
            class="danger"
            onClick={() =>
              void act(async () => {
                if (!confirm(t('manage.cancel.ask'))) return
                await api.cancel(token)
                setState('cancelled')
              })
            }
          >
            {t('manage.cancel')}
          </button>
        </div>
      )}
    </section>
  )
}

function Book({ slug, token }: { slug: string; token: string | null }): JSX.Element {
  const api = useRef(new BookingApi(`/book/${slug}`)).current
  const [zone, setZone] = useState(visitorZone)
  const [page, setPage] = useState<PublicPage | null>(null)
  const [slot, setSlot] = useState<SlotTime | null>(null)
  const [taken, setTaken] = useState(false)
  const [mine, setMine] = useState<string | null>(token)
  const [gone, setGone] = useState(false)
  useEffect(() => {
    if (token)
      api.booking(token).then(
        (r) => setPage(r.page),
        () => setGone(true),
      )
  }, [])
  useEffect(() => {
    if (page) document.title = page.title
  }, [page])
  return (
    <main class="book" aria-labelledby="book-title">
      <div class="book-card">
        {page ? <PageHead page={page} /> : null}
        <ZonePicker zone={zone} onChange={setZone} />
        {gone ? (
          <p role="status">{t('manage.gone')}</p>
        ) : mine && page ? (
          <Manage api={api} token={mine} page={page} zone={zone} />
        ) : slot ? (
          <BookForm
            api={api}
            slot={slot}
            zone={zone}
            onBack={(wasTaken) => {
              setTaken(wasTaken)
              setSlot(null)
            }}
            onBooked={(b) => {
              const t = tokenOf(b)
              // the address of the booking itself, so a reload or a bookmark finds it again
              history.replaceState(null, '', `/book/${slug}/b/${t}`)
              setMine(t)
            }}
          />
        ) : mine ? null : (
          <>
            {taken ? (
              <p class="error" role="alert">
                {t('taken.banner')}
              </p>
            ) : null}
            <SlotPicker api={api} zone={zone} onPage={setPage} onPick={setSlot} />
          </>
        )}
      </div>
    </main>
  )
}

applyAppearance()
const where = parseBookPath(location.pathname)
const root = document.getElementById('app') as HTMLElement
// nothing renders before the language is settled, so no English flashes
void bookLocale.start().then(() => {
  root.textContent = ''
  if (where) render(<Book slug={where.slug} token={where.token} />, root)
  else root.textContent = t('missing')
})
