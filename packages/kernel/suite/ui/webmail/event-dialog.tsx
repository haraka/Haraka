import type { JSX } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { calendarText as cal } from '../../src/webmail/cal/calendar.i18n.ts'
import { weekdayName } from '../../src/webmail/cal/dates.ts'
import { parseAddresses } from '../../src/webmail/compose.ts'
import {
  alertChoices,
  diff,
  type EventForm,
  eventProps,
  followStart,
  formErrors,
  formStart,
  participantEmail,
  VIDEO_PROPERTY,
  videoOffered,
  videoOn,
} from '../../src/webmail/cal/event-form.ts'
import { joinCall } from '../../src/webmail/cal/join.ts'
import { organizerOf } from '../../src/webmail/cal/invite.ts'
import { myParticipant, type Partstat, statusWords } from '../../src/webmail/cal/rsvp.ts'
import { describeRule, presets, ruleOf, WEEKDAYS, type Frequency } from '../../src/webmail/cal/recurrence.ts'
import { zoneList } from '../../src/webmail/cal/time.ts'
import { titled } from '../../src/webmail/cal/words.ts'
import type { CalendarEvent } from '../../src/webmail/cal/types.ts'
import { type Scope, scopesFor } from '../../src/webmail/state/calendar.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { askConfirm, Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'

export const rsvpChoices = (): readonly (readonly [Partstat, string])[] => [
  ['accepted', cal.t('rsvp.yes')],
  ['tentative', cal.t('rsvp.maybe')],
  ['declined', cal.t('rsvp.no')],
]

/** invite.tsx (WM-B) still maps over this name; it words the choices when the map runs, in the language on screen. */
export const RSVP_CHOICES = { map: <T,>(fn: (choice: readonly [Partstat, string]) => T): T[] => rsvpChoices().map(fn) }

/** The way into an event's video call: a new tab, with no `window.opener` for the page it opens. */
export function JoinCall({ call }: { call: { href: string; label: string } }): JSX.Element {
  return (
    <a class="button primary join-call" href={call.href} target="_blank" rel="noopener noreferrer">
      {call.label}
    </a>
  )
}

/**
 * The event editor. `existing` is the event (or occurrence) being edited; saving a change to an occurrence of a series
 * asks which occurrences it is for.
 */
export function EventDialog({
  initial,
  existing,
  recurring,
  onSave,
  onDelete,
  onRsvp,
  onClose,
  readOnly = false,
}: {
  initial: EventForm
  existing: CalendarEvent | null
  recurring: boolean
  onSave: (form: EventForm, scope: Scope, send: boolean) => Promise<void>
  onDelete: ((scope: Scope) => Promise<void>) | null
  onRsvp: ((status: Partstat) => Promise<void>) | null
  onClose: () => void
  /** A shared calendar the user may only view (no mayWriteAll, jmap-calendars §4). */
  readOnly?: boolean
}): JSX.Element {
  const t = useT(cal)
  const { calendar } = useApp()
  const all = useStore(calendar.store, (s) => s.calendars)
  const calendars = readOnly ? all : all.filter((c) => c.myRights?.mayWriteAll !== false)
  const identities = useStore(calendar.store, (s) => s.identities)
  const [f, setF] = useState(initial)
  const [send, setSend] = useState(true)
  const attendee = existing?.isOrigin === false
  const me = existing === null ? null : myParticipant(existing, identities)
  const join = existing === null ? null : joinCall(existing)
  const others = parseAddresses(f.participants).length > 0
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState<{ verb: 'save' | 'delete'; scopes: Scope[] } | null>(null)
  const title = useRef<HTMLInputElement>(null)
  useEffect(() => title.current?.focus(), [])
  const set = (patch: Partial<EventForm>): void => setF((x) => followStart(x, { ...x, ...patch }))
  const setRepeat = (patch: Partial<EventForm['repeat']>): void =>
    setF((x) => ({ ...x, repeat: { ...x.repeat, ...patch } }))
  const offer = calendar.videoOffer
  const hadVideo = existing?.[VIDEO_PROPERTY] === true
  const showVideo = !readOnly && !attendee && videoOffered(f, offer, hadVideo)
  const errors = formErrors(f)
  const start = formStart(f)
  const zones = useMemo(() => zoneList(f.timeZone, calendar.zone), [calendar.zone])
  const rule = Number.isNaN(start) ? null : ruleOf(f.repeat, start)

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await action()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  const save = (): void => {
    const changes = existing === null ? null : diff(existing, eventProps(f, existing, offer))
    if (errors.length) setError(errors.join('. '))
    else if (changes === null || !recurring) run(() => onSave(f, 'all', send))
    else if (Object.keys(changes).length === 0) onClose()
    else setAsking({ verb: 'save', scopes: scopesFor(changes) })
  }
  const remove = async (): Promise<void> => {
    if (onDelete === null) return
    if (recurring) return setAsking({ verb: 'delete', scopes: ['this', 'following', 'all'] })
    const sure = await askConfirm({
      title: t('event.deleteConfirm', { title: titled(f.title) }),
      confirm: t('action.delete'),
      danger: true,
    })
    if (sure) await run(() => onDelete('all'))
  }

  if (asking !== null)
    return (
      <ScopeDialog
        verb={asking.verb}
        scopes={asking.scopes}
        onPick={(scope) =>
          run(() =>
            asking.verb === 'save' ? onSave(f, scope, send) : (onDelete as (s: Scope) => Promise<void>)(scope),
          )
        }
        onClose={() => setAsking(null)}
      />
    )

  const dialogTitle = existing === null ? t('event.new') : readOnly ? t('event.view') : t('event.edit')
  return (
    <Dialog title={dialogTitle} onClose={onClose} wide>
      <form
        class="event-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          // WebKit calls an emptied optional date invalid with no message and blocks the submit silently: only a
          // field that names a problem blocks it, and an emptied Last date means no end
          const blocked = [...e.currentTarget.elements].find(
            (el): el is HTMLInputElement =>
              el instanceof HTMLInputElement &&
              ((el.required && el.value === '') || (!el.validity.valid && el.validationMessage !== '')),
          )
          if (blocked) return void blocked.reportValidity()
          save()
        }}
      >
        {attendee && me !== null && onRsvp !== null ? (
          <fieldset class="rsvp" aria-label={t('rsvp.question')}>
            <span>{t('rsvp.question')}</span>
            {rsvpChoices().map(([status, label]) => (
              <button
                key={status}
                type="button"
                aria-pressed={me[1].participationStatus === status}
                class={me[1].participationStatus === status ? 'current' : ''}
                disabled={busy}
                onClick={() => run(() => onRsvp(status))}
              >
                {label}
              </button>
            ))}
          </fieldset>
        ) : null}
        {attendee && existing?.organizerCalendarAddress ? (
          <p class="muted">{t('form.organiser', { name: organizerOf(existing) ?? '' })}</p>
        ) : null}
        {join ? <JoinCall call={join} /> : null}
        <fieldset class="event-fields" disabled={readOnly}>
          <label>
            {t('form.title')}
            <input
              ref={title}
              value={f.title}
              placeholder={t('event.untitled')}
              onInput={(e) => set({ title: e.currentTarget.value })}
            />
          </label>
          <div class="row2">
            <label>
              {t('calendar.label')}
              <select value={f.calendarId} onChange={(e) => set({ calendarId: e.currentTarget.value })}>
                {calendars.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label class="check">
              <input type="checkbox" checked={f.allDay} onChange={(e) => set({ allDay: e.currentTarget.checked })} />{' '}
              {t('form.allDay')}
            </label>
          </div>
          <div class="row2">
            <label>
              {t('form.starts')}
              <input
                type="date"
                required
                value={f.startDate}
                onInput={(e) => set({ startDate: e.currentTarget.value })}
              />
            </label>
            {f.allDay ? null : (
              <label>
                {t('form.startTime')}
                <input
                  type="time"
                  required
                  value={f.startTime}
                  onInput={(e) => set({ startTime: e.currentTarget.value })}
                />
              </label>
            )}
            <label>
              {t('form.ends')}
              <input type="date" required value={f.endDate} onInput={(e) => set({ endDate: e.currentTarget.value })} />
            </label>
            {f.allDay ? null : (
              <label>
                {t('form.endTime')}
                <input
                  type="time"
                  required
                  value={f.endTime}
                  onInput={(e) => set({ endTime: e.currentTarget.value })}
                />
              </label>
            )}
          </div>
          {f.allDay ? null : (
            <label>
              {t('form.timeZone')}
              <input
                list="event-zones"
                value={f.timeZone}
                placeholder={t('form.timeZonePlaceholder')}
                onChange={(e) => set({ timeZone: e.currentTarget.value.trim() })}
              />
              <datalist id="event-zones">
                {zones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </label>
          )}
          <label>
            {t('form.repeat')}
            <select
              value={f.repeat.preset}
              onChange={(e) => setRepeat({ preset: e.currentTarget.value as EventForm['repeat']['preset'] })}
            >
              {(Number.isNaN(start) ? [] : presets(start)).map(([p, label]) => (
                <option key={p} value={p}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {f.repeat.preset === 'custom' ? (
            <fieldset class="repeat-custom">
              <legend>{t('custom.title')}</legend>
              <div class="row2">
                <label>
                  {t('custom.every')}
                  <input
                    type="number"
                    min={1}
                    value={f.repeat.interval}
                    onInput={(e) => setRepeat({ interval: Number(e.currentTarget.value) })}
                  />
                </label>
                <label>
                  {t('custom.unit')}
                  <select
                    value={f.repeat.frequency}
                    onChange={(e) => setRepeat({ frequency: e.currentTarget.value as Frequency })}
                  >
                    <option value="daily">{t('custom.days')}</option>
                    <option value="weekly">{t('custom.weeks')}</option>
                    <option value="monthly">{t('custom.months')}</option>
                    <option value="yearly">{t('custom.years')}</option>
                  </select>
                </label>
              </div>
              {f.repeat.frequency === 'weekly' ? (
                <fieldset class="weekdays" aria-label={t('custom.onDays')}>
                  {WEEKDAYS.map((d) => (
                    <label key={d} class="check">
                      <input
                        type="checkbox"
                        checked={f.repeat.byDay.includes(d)}
                        onChange={(e) =>
                          setRepeat({
                            byDay: e.currentTarget.checked
                              ? [...f.repeat.byDay, d]
                              : f.repeat.byDay.filter((x) => x !== d),
                          })
                        }
                      />
                      {weekdayName(WEEKDAYS.indexOf(d), 'short')}
                    </label>
                  ))}
                </fieldset>
              ) : null}
            </fieldset>
          ) : null}
          {f.repeat.preset === 'none' ? null : (
            <div class="row2">
              <label>
                {t('custom.ends')}
                <select
                  value={f.repeat.ends}
                  onChange={(e) => setRepeat({ ends: e.currentTarget.value as EventForm['repeat']['ends'] })}
                >
                  <option value="never">{t('custom.never')}</option>
                  <option value="until">{t('custom.until')}</option>
                  <option value="count">{t('custom.count')}</option>
                </select>
              </label>
              {f.repeat.ends === 'until' ? (
                <label>
                  {t('custom.lastDate')}
                  <input
                    type="date"
                    value={f.repeat.until}
                    onInput={(e) => setRepeat({ until: e.currentTarget.value })}
                  />
                </label>
              ) : null}
              {f.repeat.ends === 'count' ? (
                <label>
                  {t('custom.times')}
                  <input
                    type="number"
                    min={1}
                    value={f.repeat.count}
                    onInput={(e) => setRepeat({ count: Number(e.currentTarget.value) })}
                  />
                </label>
              ) : null}
            </div>
          )}
          {rule !== null && !Number.isNaN(start) ? <p class="muted rule-text">{describeRule(rule, start)}</p> : null}
          <fieldset class="alerts">
            <legend>{t('form.alerts')}</legend>
            {f.alerts.map((m, i) => (
              <div key={m} class="alert-row">
                <select
                  aria-label={t('form.alertN', { n: i + 1 })}
                  value={m}
                  onChange={(e) =>
                    set({ alerts: [...new Set(f.alerts.map((x) => (x === m ? Number(e.currentTarget.value) : x)))] })
                  }
                >
                  {alertChoices().map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
                <button type="button" class="link" onClick={() => set({ alerts: f.alerts.filter((x) => x !== m) })}>
                  {t('action.remove')}
                </button>
              </div>
            ))}
            <button
              type="button"
              class="link"
              onClick={() => {
                const next = alertChoices().find(([v]) => !f.alerts.includes(v))
                if (next) set({ alerts: [...f.alerts, next[0]] })
              }}
            >
              {t('form.addAlert')}
            </button>
          </fieldset>
          <label>
            {t('form.location')}
            <input value={f.location} onInput={(e) => set({ location: e.currentTarget.value })} />
          </label>
          <label>
            {t('form.participants')}
            <input
              value={f.participants}
              placeholder="name@example.com, …"
              onInput={(e) => set({ participants: e.currentTarget.value })}
            />
          </label>
          {existing !== null && Object.keys(existing.participants ?? {}).length ? (
            <ul class="participants" aria-label={t('participants.replies')}>
              {Object.entries(existing.participants ?? {}).map(([id, p]) => (
                <li key={id}>
                  {p.name || participantEmail(p)} <span class="muted">· {statusWords(p.participationStatus)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {showVideo ? (
            <label class="check video-call">
              <input
                type="checkbox"
                checked={videoOn(f, offer)}
                onChange={(e) => set({ video: e.currentTarget.checked })}
              />{' '}
              {t('form.video')}
            </label>
          ) : null}
          {others && !attendee ? (
            <label class="check">
              <input type="checkbox" checked={send} onChange={(e) => setSend(e.currentTarget.checked)} />{' '}
              {t('form.send')}
            </label>
          ) : null}
          <label>
            {t('form.description')}
            <textarea rows={4} value={f.description} onInput={(e) => set({ description: e.currentTarget.value })} />
          </label>
        </fieldset>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="form-foot">
          {readOnly ? null : (
            <button type="submit" class="primary" disabled={busy}>
              {t('action.save')}
            </button>
          )}
          <button type="button" onClick={onClose}>
            {t('action.cancel')}
          </button>
          {onDelete !== null ? (
            <button type="button" class="danger push-right" disabled={busy} onClick={remove}>
              {t('action.delete')}
            </button>
          ) : null}
        </div>
      </form>
    </Dialog>
  )
}

const scopeLabels = (): Readonly<Record<Scope, string>> => ({
  this: cal.t('scope.this'),
  following: cal.t('scope.following'),
  all: cal.t('scope.all'),
})

/** "This event / this and following / all": which occurrences of a series a change or a delete is for. */
export function ScopeDialog({
  verb,
  scopes,
  onPick,
  onClose,
}: {
  verb: 'save' | 'delete' | 'move'
  scopes: readonly Scope[]
  onPick: (scope: Scope) => void
  onClose: () => void
}): JSX.Element {
  const t = useT(cal)
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  return (
    <Dialog title={verb === 'delete' ? t('scope.deleteTitle') : t('scope.changeTitle')} onClose={onClose}>
      <p>{verb === 'delete' ? t('scope.deleteAsk') : t('scope.changeAsk')}</p>
      <div class="scope-buttons">
        {scopes.map((s, i) => (
          <button
            key={s}
            ref={i === 0 ? first : undefined}
            type="button"
            class={i === 0 ? 'primary' : ''}
            onClick={() => onPick(s)}
          >
            {scopeLabels()[s]}
          </button>
        ))}
        <button type="button" class="scope-btn" onClick={onClose}>
          {t('action.cancel')}
        </button>
      </div>
    </Dialog>
  )
}
