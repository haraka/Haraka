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
import { applyTheme } from './theme.ts'
import './styles.css'
import './book.css'

const zones = (current: string): string[] => {
  const all = Intl.supportedValuesOf('timeZone')
  return all.includes(current) ? all : [current, ...all]
}

const fmt = (zone: string, o: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, { timeZone: zone, ...o })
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

const tokenOf = (b: Booking) => b.url.slice(b.url.lastIndexOf('/') + 1)

function PageHead({ page }: { page: PublicPage }): JSX.Element {
  const isUrl = page.location.startsWith('https://') || page.location.startsWith('http://')
  return (
    <header class="book-head">
      {page.shownAs ? <p class="book-owner">{page.shownAs}</p> : null}
      <h1 id="book-title">{page.title}</h1>
      <p class="book-facts">
        <span>{page.duration} min</span>
        {page.video ? <span>Video call</span> : null}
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
      Time zone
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
const dayFmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...o })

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
  useEffect(() => {
    let live = true
    setSlots(null)
    const { from, to } = weekRange(first)
    api
      .slots(from, to)
      .then((r) => {
        if (!live) return
        onPage?.(r.page)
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
          ‹ Earlier
        </button>
        <h2 id="book-week">{range}</h2>
        <button
          type="button"
          class="link"
          onClick={() => {
            setChosen(null)
            setFirst(addDays(notBefore(first, today), 7))
          }}
        >
          Later ›
        </button>
      </div>
      <fieldset class="book-days">
        <legend class="visually-hidden">Days</legend>
        {week.map((d) => (
          <button
            type="button"
            key={d.day}
            class="book-daybtn"
            disabled={slots === null || d.slots.length === 0}
            aria-pressed={d.day === day?.day}
            aria-label={`${dayFmt({ weekday: 'long', day: 'numeric', month: 'long' }).format(dayDate(d.day))}${
              d.slots.length ? '' : ', no free times'
            }`}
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
        <p class="muted">Loading…</p>
      ) : !day ? (
        <p class="muted">No free times this week.</p>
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
        Name
        <input name="name" autocomplete="name" required maxLength={200} aria-invalid={error?.field === 'name'} />
      </label>
      <label>
        Email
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
        Note (optional)
        <textarea name="note" rows={3} maxLength={2000} />
      </label>
      <div class="book-hp" aria-hidden="true">
        <label>
          Website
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
          Back
        </button>
        <button class="primary" type="submit" disabled={busy}>
          {busy ? 'Booking…' : 'Book'}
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
  const [notice, setNotice] = useState<string | null>(null)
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
  if (state === 'gone') return <p role="status">This booking no longer exists.</p>
  if (state === 'cancelled')
    return (
      <section class="book-done" role="status">
        <h2>Cancelled</h2>
        <p>Your booking was cancelled.{page.shownAs ? ` ${page.shownAs} has been told.` : ''}</p>
        <a class="button" href={`/book/${page.slug}`}>
          Book another time
        </a>
      </section>
    )
  if (!booking) return <p class="muted">Loading…</p>
  return (
    <section class="book-done">
      <h2 tabIndex={-1} ref={(h) => h?.focus()}>
        {state === 'move' ? 'Pick a new time' : 'Booked'}
      </h2>
      <p class="book-when" role="status">
        {whenLabel(booking.start, zone)}
        {notice ? ` · ${notice}` : ''}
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
                setNotice('moved')
                setState('view')
              })
            }
          />
          <button type="button" onClick={() => setState('view')}>
            Keep this time
          </button>
        </>
      ) : (
        <div class="book-actions">
          {booking.videoUrl ? (
            <a class="button primary" href={booking.videoUrl}>
              Join video call
            </a>
          ) : null}
          <a
            class={`button${booking.videoUrl ? '' : ' primary'}`}
            href={`/book/${page.slug}/b/${token}/event.ics`}
            download={`${page.slug}.ics`}
          >
            Add to calendar
          </a>
          <button type="button" onClick={() => setState('move')}>
            Reschedule
          </button>
          <button
            type="button"
            class="danger"
            onClick={() =>
              void act(async () => {
                if (!confirm('Cancel this booking?')) return
                await api.cancel(token)
                setState('cancelled')
              })
            }
          >
            Cancel booking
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
  useEffect(() => {
    if (token)
      api.booking(token).then(
        (r) => setPage(r.page),
        () => setPage(null),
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
        {mine && page ? (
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
                Someone just took that time. Pick another one.
              </p>
            ) : null}
            <SlotPicker api={api} zone={zone} onPage={setPage} onPick={setSlot} />
          </>
        )}
      </div>
    </main>
  )
}

applyTheme()
const where = parseBookPath(location.pathname)
const root = document.getElementById('app') as HTMLElement
root.textContent = ''
if (where) render(<Book slug={where.slug} token={where.token} />, root)
else root.textContent = 'This booking page does not exist.'
