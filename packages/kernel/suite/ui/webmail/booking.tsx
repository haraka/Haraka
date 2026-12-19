import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { errorText } from '../../src/webmail/state/mail.ts'
import {
  type Booking,
  type BookingPage,
  type BookingPageInput,
  type HoursRange,
  newPage,
  slugFrom,
  WEEKDAYS,
  type Weekday,
} from '../../src/webmail/state/booking.ts'
import { useApp, useStore } from './hooks.ts'
import { copyText } from './menu.tsx'

const DAY_NAMES: Readonly<Record<Weekday, string>> = {
  mo: 'Monday',
  tu: 'Tuesday',
  we: 'Wednesday',
  th: 'Thursday',
  fr: 'Friday',
  sa: 'Saturday',
  su: 'Sunday',
}

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

const when = (iso: string) =>
  new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))

/** Settings → Booking pages: pages people book time with you on, and the bookings they made. */
export function BookingSettings(): JSX.Element {
  const { booking, calendar, model } = useApp()
  const pages = useStore(booking.store, (s) => s.pages)
  const bookings = useStore(booking.store, (s) => s.bookings)
  const [editing, setEditing] = useState<BookingPage | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  const supported = booking.supported
  // the tab can open before the JMAP session is known; it loads once the capability is there
  useEffect(() => {
    if (!supported) return
    booking.load().catch((err) => model.notify(errorText(err), true))
    if (calendar.state.calendars.length === 0) calendar.loadCalendars().catch(() => {})
  }, [booking, calendar, model, supported])
  if (!supported) return <p>This server does not offer booking pages.</p>
  const run = async (p: Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      await p
      return true
    } catch (err) {
      model.notify(errorText(err), true)
      return false
    } finally {
      setBusy(false)
    }
  }
  if (editing !== null)
    return (
      <PageEditor
        page={editing === 'new' ? null : editing}
        busy={busy}
        onCancel={() => setEditing(null)}
        onSave={async (input) => {
          const ok = await run(editing === 'new' ? booking.create(input) : booking.update(editing.id, input))
          if (ok) setEditing(null)
        }}
      />
    )
  const titleOf = (b: Booking) => pages.find((p) => p.id === b.pageId)?.title ?? b.title
  return (
    <div class="booking-settings">
      <h2>Booking pages</h2>
      <div class="form-foot">
        <button type="button" class="primary" onClick={() => setEditing('new')}>
          New booking page
        </button>
      </div>
      {pages.length === 0 ? <p class="muted">No booking pages yet.</p> : null}
      <ul class="booking-pages">
        {pages.map((p) => (
          <li key={p.id} class={`booking-page${p.enabled ? '' : ' off'}`} aria-label={p.title}>
            <div class="booking-page-main">
              <strong>{p.title}</strong>
              {p.enabled ? null : <span class="chip">Off</span>}
              <span class="muted small">{p.duration} min</span>
            </div>
            <a class="booking-link small" href={booking.link(p)} target="_blank" rel="noopener">
              {booking.link(p)}
            </a>
            <div class="booking-page-actions">
              <button
                type="button"
                onClick={() => void copyText(booking.link(p), (text, error) => model.notify(text, error), 'Link')}
              >
                Copy link
              </button>
              <button type="button" onClick={() => setEditing(p)}>
                Edit
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(booking.update(p.id, { enabled: !p.enabled }))}
              >
                {p.enabled ? 'Turn off' : 'Turn on'}
              </button>
              <button
                type="button"
                class="danger"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(`Delete "${p.title}"? Its bookings stay in your calendar.`))
                    void run(booking.destroy(p.id))
                }}
              >
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
      <h3>Upcoming bookings</h3>
      {bookings.length === 0 ? (
        <p class="muted">None yet.</p>
      ) : (
        <ul class="booking-list">
          {bookings.map((b) => (
            <li key={b.id} class="booking-item">
              <time dateTime={b.start}>{when(b.start)}</time>
              <span>
                <strong>{b.name}</strong> <span class="muted">{b.email}</span>
              </span>
              <span class="muted small">{titleOf(b)}</span>
              {b.note ? <span class="booking-note small">{b.note}</span> : null}
              {b.hostUrl ? (
                <a class="small" href={b.hostUrl} target="_blank" rel="noopener noreferrer">
                  Join video call
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function HoursEditor({
  hours,
  onChange,
}: {
  hours: BookingPageInput['hours']
  onChange: (h: BookingPageInput['hours']) => void
}): JSX.Element {
  const set = (day: Weekday, ranges: readonly HoursRange[]) => onChange({ ...hours, [day]: ranges })
  return (
    <fieldset class="booking-hours">
      <legend>Available hours</legend>
      {WEEKDAYS.map((day) => {
        const ranges = hours[day] ?? []
        return (
          <div class="booking-day" key={day}>
            <label class="check">
              <input
                type="checkbox"
                checked={ranges.length > 0}
                onChange={(e) => set(day, e.currentTarget.checked ? [{ start: '09:00', end: '17:00' }] : [])}
              />
              {DAY_NAMES[day]}
            </label>
            <div class="booking-ranges">
              {ranges.map((r, i) => (
                <span class="booking-range" key={i}>
                  <input
                    type="time"
                    aria-label={`${DAY_NAMES[day]} from`}
                    value={r.start}
                    onChange={(e) =>
                      set(
                        day,
                        ranges.map((x, j) => (j === i ? { ...x, start: e.currentTarget.value } : x)),
                      )
                    }
                  />
                  –
                  <input
                    type="time"
                    aria-label={`${DAY_NAMES[day]} until`}
                    value={r.end === '24:00' ? '23:59' : r.end}
                    onChange={(e) =>
                      set(
                        day,
                        ranges.map((x, j) => (j === i ? { ...x, end: e.currentTarget.value } : x)),
                      )
                    }
                  />
                  <button
                    type="button"
                    class="link"
                    aria-label={`Remove ${DAY_NAMES[day]} ${r.start}–${r.end}`}
                    onClick={() =>
                      set(
                        day,
                        ranges.filter((_, j) => j !== i),
                      )
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
              {ranges.length > 0 && ranges.length < 6 ? (
                <button
                  type="button"
                  class="link small"
                  onClick={() => set(day, [...ranges, { start: '13:00', end: '17:00' }])}
                >
                  Add hours
                </button>
              ) : null}
            </div>
          </div>
        )
      })}
    </fieldset>
  )
}

function PageEditor({
  page,
  busy,
  onCancel,
  onSave,
}: {
  page: BookingPage | null
  busy: boolean
  onCancel: () => void
  onSave: (input: BookingPageInput) => Promise<void>
}): JSX.Element {
  const { booking, calendar } = useApp()
  const calendars = useStore(calendar.store, (s) => s.calendars).filter((c) => c.myRights?.mayWriteAll !== false)
  const [draft, setDraft] = useState<BookingPageInput>(() => {
    if (!page) return newPage(browserZone())
    const { id: _id, domain: _domain, ...rest } = page
    return rest
  })
  const [slugTouched, setSlugTouched] = useState(page !== null)
  const put = (patch: Partial<BookingPageInput>) => setDraft((d) => ({ ...d, ...patch }))
  const num = (v: string) => Math.round(Number(v))
  const zones = Intl.supportedValuesOf('timeZone')
  const busyIds = draft.busyCalendarIds
  const save = (e: Event) => {
    e.preventDefault()
    void onSave(draft)
  }
  return (
    <form class="booking-editor" onSubmit={save} aria-label={page ? `Edit ${page.title}` : 'New booking page'}>
      <h2>{page ? page.title : 'New booking page'}</h2>
      <label>
        Title
        <input
          value={draft.title}
          required
          maxLength={200}
          onInput={(e) => {
            const title = e.currentTarget.value
            put(slugTouched ? { title } : { title, slug: slugFrom(title) })
          }}
        />
      </label>
      <label>
        Address
        <span class="booking-slug">
          <span class="muted">{page ? booking.baseFor(page.domain) : booking.baseUrl}</span>
          <input
            value={draft.slug}
            required
            minLength={3}
            maxLength={64}
            onInput={(e) => {
              setSlugTouched(true)
              put({ slug: e.currentTarget.value.toLowerCase() })
            }}
          />
        </span>
      </label>
      <label>
        Shown as
        <input
          maxLength={200}
          placeholder="Your display name"
          value={draft.shownAs}
          onInput={(e) => put({ shownAs: e.currentTarget.value })}
        />
      </label>
      <label>
        Description
        <textarea
          rows={3}
          maxLength={4000}
          value={draft.description}
          onInput={(e) => put({ description: e.currentTarget.value })}
        />
      </label>
      <div class="row2">
        <label>
          Duration, minutes
          <input
            type="number"
            min={5}
            max={720}
            step={5}
            value={draft.duration}
            onInput={(e) => {
              const duration = num(e.currentTarget.value)
              put(draft.slotStep === draft.duration ? { duration, slotStep: duration } : { duration })
            }}
          />
        </label>
        <label>
          Start times every, minutes
          <input
            type="number"
            min={5}
            max={720}
            step={5}
            value={draft.slotStep}
            onInput={(e) => put({ slotStep: num(e.currentTarget.value) })}
          />
        </label>
      </div>
      <label>
        Time zone
        <select onChange={(e) => put({ timeZone: e.currentTarget.value })}>
          {(zones.includes(draft.timeZone) ? zones : [draft.timeZone, ...zones]).map((z) => (
            <option key={z} value={z} selected={z === draft.timeZone}>
              {z.replaceAll('_', ' ')}
            </option>
          ))}
        </select>
      </label>
      <HoursEditor hours={draft.hours} onChange={(hours) => put({ hours })} />
      <div class="row2">
        <label>
          Minimum notice, hours
          <input
            type="number"
            min={0}
            max={2160}
            value={draft.minNotice / 60}
            onInput={(e) => put({ minNotice: num(e.currentTarget.value) * 60 })}
          />
        </label>
        <label>
          Days ahead
          <input
            type="number"
            min={1}
            max={365}
            value={draft.maxDaysAhead}
            onInput={(e) => put({ maxDaysAhead: num(e.currentTarget.value) })}
          />
        </label>
      </div>
      <div class="row2">
        <label>
          Buffer before, minutes
          <input
            type="number"
            min={0}
            max={720}
            value={draft.bufferBefore}
            onInput={(e) => put({ bufferBefore: num(e.currentTarget.value) })}
          />
        </label>
        <label>
          Buffer after, minutes
          <input
            type="number"
            min={0}
            max={720}
            value={draft.bufferAfter}
            onInput={(e) => put({ bufferAfter: num(e.currentTarget.value) })}
          />
        </label>
      </div>
      <label>
        Bookings per day
        <input
          type="number"
          min={1}
          max={200}
          placeholder="No limit"
          value={draft.maxPerDay ?? ''}
          onInput={(e) => put({ maxPerDay: e.currentTarget.value === '' ? null : num(e.currentTarget.value) })}
        />
      </label>
      <label>
        Location
        <input
          maxLength={500}
          placeholder="Address or meeting link"
          value={draft.location}
          onInput={(e) => put({ location: e.currentTarget.value })}
        />
      </label>
      {booking.videoProvider === null ? null : (
        <label class="check">
          <input type="checkbox" checked={draft.video} onChange={(e) => put({ video: e.currentTarget.checked })} />
          Video call
        </label>
      )}
      <label>
        Add bookings to
        <select onChange={(e) => put({ calendarId: e.currentTarget.value || null })}>
          <option value="" selected={draft.calendarId === null}>
            Default calendar
          </option>
          {calendars.map((c) => (
            <option key={c.id} value={c.id} selected={c.id === draft.calendarId}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset class="booking-busy">
        <legend>Check for conflicts in</legend>
        <label class="check">
          <input
            type="checkbox"
            checked={busyIds === null}
            onChange={(e) => put({ busyCalendarIds: e.currentTarget.checked ? null : {} })}
          />
          All calendars
        </label>
        {busyIds === null
          ? null
          : calendars.map((c) => (
              <label class="check" key={c.id}>
                <input
                  type="checkbox"
                  checked={busyIds[c.id] === true}
                  onChange={(e) => {
                    const next: Record<string, true> = { ...busyIds }
                    if (e.currentTarget.checked) next[c.id] = true
                    else delete next[c.id]
                    put({ busyCalendarIds: next })
                  }}
                />
                {c.name}
              </label>
            ))}
      </fieldset>
      <label class="check">
        <input
          type="checkbox"
          checked={draft.notifyOwner}
          onChange={(e) => put({ notifyOwner: e.currentTarget.checked })}
        />
        Email me about bookings
      </label>
      <label class="check">
        <input type="checkbox" checked={draft.enabled} onChange={(e) => put({ enabled: e.currentTarget.checked })} />
        Page is on
      </label>
      <div class="form-foot">
        <button type="submit" class="primary" disabled={busy}>
          Save
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}
