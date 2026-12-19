import type { JSX } from 'preact'
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks'
import {
  calendarParts,
  eventSpan,
  type InviteSender,
  inviteSender,
  organizerOf,
  trustedAuthservIds,
} from '../../src/webmail/cal/invite.ts'
import { describeRule } from '../../src/webmail/cal/recurrence.ts'
import { inviteState, myParticipant, type Partstat, statusWords } from '../../src/webmail/cal/rsvp.ts'
import { localMs, toDate } from '../../src/webmail/cal/time.ts'
import type { CalendarEvent, ParticipantIdentity } from '../../src/webmail/cal/types.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { joinLink } from '../../src/webmail/cal/join.ts'
import { JoinCall, RSVP_CHOICES } from './event-dialog.tsx'
import { useApp } from './hooks.ts'
import { Icon } from './icons.tsx'

const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...o })
const dateFmt = fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const timeFmt = fmt({ hour: 'numeric', minute: '2-digit' })

/**
 * An invitation (a text/calendar part, RFC 6047) as an event summary. The server parses it (CalendarEvent/parse,
 * draft-35 §5.13). A REQUEST to the user offers Yes / Maybe / No (the reply goes to the organizer through the
 * server's scheduler, adding the event first when needed); other messages offer "Add to calendar". An update newer
 * than the copy in the calendar is marked Updated; a CANCEL is marked Cancelled and can remove the copy.
 */
export function InviteCards({ email }: { email: Email }): JSX.Element | null {
  const { calendar, own } = useApp()
  const parts = calendar.available ? calendarParts(email) : []
  if (parts.length === 0) return null
  const { from, authenticated } = inviteSender(email, trustedAuthservIds(own.client))
  return (
    <>
      {parts.map((p) => (
        <InviteCard key={p.blobId} blobId={p.blobId as string} from={from} authenticated={authenticated} />
      ))}
    </>
  )
}

interface Loaded {
  readonly event: CalendarEvent
  readonly stored: CalendarEvent | null
  readonly identities: readonly ParticipantIdentity[]
}

function InviteCard({ blobId, from, authenticated }: { blobId: string } & InviteSender): JSX.Element | null {
  const { calendar, model, navigate } = useApp()
  const sender = useMemo(() => ({ from, authenticated }), [from, authenticated])
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async (): Promise<Loaded | null> => {
    const list = await calendar.parse(blobId)
    // the main event of a series comes first; overrides of single occurrences travel with it
    const event = list.find((x) => !x.recurrenceId) ?? list[0]
    if (event === undefined) return null
    const [{ stored }, identities] = await Promise.all([calendar.invitation(event, sender), calendar.identities()])
    return { event, stored, identities }
  }, [calendar, blobId, sender])
  useEffect(() => {
    let live = true
    load().then(
      (l) => live && setLoaded(l),
      () => {},
    )
    return () => {
      live = false
    }
  }, [load])
  if (loaded === null) return null
  const { event: e, stored, identities } = loaded
  const state = inviteState(e, stored)
  const span = eventSpan(e, calendar.zone)
  const location = Object.values(e.locations ?? {})[0]?.name
  const organizer = organizerOf(e)
  const invited = e.method === 'request' && myParticipant(e, identities) !== null
  const answer = stored === null ? undefined : myParticipant(stored, identities)?.[1].participationStatus
  const act = async (action: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(true)
    try {
      await action()
      model.notify(done)
      setLoaded(await load())
    } catch (err) {
      model.notify(errorText(err), true)
    } finally {
      setBusy(false)
    }
  }
  const join = state === 'cancelled' ? null : joinLink(e)
  const label = state === 'cancelled' ? 'Cancelled' : state === 'updated' ? 'Updated' : null
  return (
    <section class={`invite ${state}`} aria-label="Invitation">
      <div class="invite-date" aria-hidden="true">
        <span>{fmt({ month: 'short' }).format(span.start)}</span>
        <strong class="invite-day">{new Date(span.start).getUTCDate()}</strong>
      </div>
      <div class="invite-body">
        {label ? <span class="badge">{label}</span> : null}
        <h3>{e.title || '(No title)'}</h3>
        <div>
          {dateFmt.format(span.start)}
          {span.allDay ? ', all day' : `, ${timeFmt.format(span.start)} – ${timeFmt.format(span.end)}`}
        </div>
        {e.recurrenceRule ? <div class="muted">{describeRule(e.recurrenceRule, localMs(e.start))}</div> : null}
        {location ? <div class="muted">{location}</div> : null}
        {organizer ? <div class="muted">Organiser: {organizer}</div> : null}
        {state === 'outdated' ? <div class="muted">A newer version is in your calendar.</div> : null}
        {invited && answer !== undefined && answer !== 'needs-action' ? (
          <div>Your reply: {statusWords(answer)}</div>
        ) : null}
        {join ? <JoinCall href={join} /> : null}
        <div class="form-foot">
          {invited && state !== 'cancelled' && state !== 'outdated' ? (
            <fieldset class="rsvp" aria-label="Going?">
              <span>Going?</span>
              {RSVP_CHOICES.map(([status, text]) => (
                <button
                  key={status}
                  type="button"
                  aria-pressed={state !== 'updated' && answer === status}
                  class={state !== 'updated' && answer === status ? 'current' : ''}
                  disabled={busy}
                  onClick={() =>
                    act(() => calendar.answer(e, status as Partstat, sender), `Reply sent: ${statusWords(status)}`)
                  }
                >
                  {text}
                </button>
              ))}
            </fieldset>
          ) : null}
          {!invited && (state === 'new' || state === 'updated') ? (
            <button
              type="button"
              class="primary"
              disabled={busy}
              onClick={() =>
                act(
                  () => calendar.addParsed(e, sender),
                  state === 'new' ? 'Added to your calendar' : 'Updated in your calendar',
                )
              }
            >
              <Icon name="calendar" /> {state === 'new' ? 'Add to calendar' : 'Update in calendar'}
            </button>
          ) : null}
          {state === 'cancelled' && stored !== null ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => act(() => calendar.removeCancelled(stored.id), 'Removed from your calendar')}
            >
              Remove from calendar
            </button>
          ) : null}
          {stored !== null ? (
            <button
              type="button"
              class="link"
              onClick={() => navigate(formatRoute({ kind: 'calendar', view: 'week', date: toDate(span.start) }))}
            >
              Show in calendar
            </button>
          ) : null}
        </div>
      </div>
    </section>
  )
}
