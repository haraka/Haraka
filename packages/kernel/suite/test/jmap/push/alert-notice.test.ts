import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CalendarAlert } from '#groupware'
import type { Due } from '../../../src/jmap/calendars/alerts.ts'
import { zonedToUtc } from '../../../src/jmap/calendars/time.ts'
import { loadCatalogs, type Locale } from 'haraka/i18n'
import { alertNotice as notice } from '../../../src/jmap/push/alert-notice.ts'
import { alertText } from '../../../src/jmap/push/alert-notice.i18n.ts'
import { ALICE } from '../support.ts'

const alertNotice = (a: CalendarAlert, d: Due, user: typeof ALICE) => notice(a, d, user, 'en')

const alert = (extra: Partial<CalendarAlert> = {}): CalendarAlert => ({
  '@type': 'CalendarAlert',
  accountId: ALICE.accountId,
  calendarEventId: 'E1',
  uid: 'u1',
  recurrenceId: null,
  alertId: 'a1',
  ...extra,
})

const TORONTO = { start: '2030-06-01T15:30:00', timeZone: 'America/Toronto', title: 'Standup' }
const startMs = zonedToUtc(TORONTO.start, TORONTO.timeZone)
const due = (event: Record<string, unknown>, minutesBefore: number, a = alert()): [CalendarAlert, Due] => [
  a,
  { at: startMs - minutesBefore * 60_000, alert: a, event },
]
const body = (event: Record<string, unknown>, minutesBefore: number) =>
  alertNotice(...due(event, minutesBefore), ALICE)?.body

describe('alertNotice', () => {
  it('names the event, the tag the page uses, and the day of the event in the calendar', () => {
    assert.deepEqual(alertNotice(...due(TORONTO, 10), ALICE), {
      '@type': 'CalendarAlert',
      title: 'Standup',
      body: 'Starts in 10 minutes (3:30 PM America/Toronto)',
      tag: 'alert-E1-a1',
      url: '#/calendar/day/2030-06-01',
    })
  })

  it('words the time from the trigger: before, at and after the start', () => {
    const at = (m: number) => body(TORONTO, m)
    assert.equal(at(1), 'Starts in 1 minute (3:30 PM America/Toronto)')
    assert.equal(at(0), 'Starts now (3:30 PM America/Toronto)')
    assert.equal(at(90), 'Starts in 1 hour 30 minutes (3:30 PM America/Toronto)')
    assert.equal(at(120), 'Starts in 2 hours (3:30 PM America/Toronto)')
    assert.equal(at(1440), 'Starts in 1 day (3:30 PM America/Toronto)')
    assert.equal(at(1500), 'Starts in 1 day 1 hour (3:30 PM America/Toronto)')
    assert.equal(at(-5), 'Started 5 minutes ago (3:30 PM America/Toronto)')
  })

  it('gives a floating event without a zone, and an all-day event by day', () => {
    const floating = { start: '2030-06-01T15:30:00', title: 'Lunch' }
    assert.equal(
      alertNotice(alert(), { at: Date.parse('2030-06-01T15:20:00Z'), alert: alert(), event: floating }, ALICE)?.body,
      'Starts in 10 minutes (3:30 PM)',
    )
    const allDay = { start: '2030-06-01T00:00:00', showWithoutTime: true, title: 'Holiday' }
    const day = (at: string) => alertNotice(alert(), { at: Date.parse(at), alert: alert(), event: allDay }, ALICE)?.body
    assert.equal(day('2030-06-01T08:00:00Z'), 'All day today')
    assert.equal(day('2030-05-31T23:45:00Z'), 'All day tomorrow')
    assert.equal(day('2030-05-29T09:00:00Z'), 'All day in 3 days')
  })

  it("uses the occurrence's start for a series and an exception's own start", () => {
    const series = { ...TORONTO, start: '2030-05-01T15:30:00' }
    const rid = alert({ recurrenceId: '2030-06-01T15:30:00' })
    assert.equal(
      alertNotice(rid, { at: startMs - 600_000, alert: rid, event: series }, ALICE)?.body,
      'Starts in 10 minutes (3:30 PM America/Toronto)',
    )
    const moved = { ...TORONTO, recurrenceId: '2030-05-01T15:30:00', start: '2030-06-01T16:30:00' }
    assert.equal(
      alertNotice(rid, { at: startMs - 600_000, alert: rid, event: moved }, ALICE)?.body,
      'Starts in 1 hour 10 minutes (4:30 PM America/Toronto)',
    )
  })

  it('shows no notification for a cancelled event or one the user declined, a decline by someone else does not count', () => {
    assert.equal(alertNotice(...due({ ...TORONTO, status: 'cancelled' }, 10), ALICE), null)
    const participants = (who: string, participationStatus: string) => ({
      p: { calendarAddress: who, participationStatus },
    })
    assert.equal(
      alertNotice(
        ...due({ ...TORONTO, participants: participants('mailto:Alice@Example.com', 'declined') }, 10),
        ALICE,
      ),
      null,
    )
    assert.ok(
      alertNotice(...due({ ...TORONTO, participants: participants('mailto:bob@example.com', 'declined') }, 10), ALICE),
    )
    assert.ok(
      alertNotice(
        ...due({ ...TORONTO, participants: participants('mailto:alice@example.com', 'tentative') }, 10),
        ALICE,
      ),
    )
  })

  it('shows one line of title, cut at 100 characters, "(No title)" for none, and never the description or attendees', () => {
    const event = {
      ...TORONTO,
      title: `Plan\u202e\n${'x'.repeat(200)}`,
      description: 'secret',
      participants: { p: { name: 'Hidden Name', calendarAddress: 'mailto:z@example.org' } },
    }
    const n = alertNotice(...due(event, 10), ALICE)
    assert.equal(n?.title.startsWith('Plan x'), true)
    assert.equal([...(n?.title ?? '')].length, 100)
    assert.ok(!JSON.stringify(n).includes('secret') && !JSON.stringify(n).includes('Hidden'))
    assert.equal(alertNotice(...due({ ...TORONTO, title: undefined }, 10), ALICE)?.title, '(No title)')
  })

  it("opens a shared account's day in that account, and gives nothing for an event without a start", () => {
    const shared = alert({ accountId: 'acc-team' as never })
    assert.equal(alertNotice(...due(TORONTO, 10, shared), ALICE)?.url, '#/account/acc-team/calendar/day/2030-06-01')
    assert.equal(alertNotice(...due({ title: 'x' }, 10), ALICE), null)
  })
})

describe('alertNotice in French', () => {
  const fr = (event: Record<string, unknown>, minutesBefore: number) => {
    const [a, d] = due(event, minutesBefore)
    return notice(a, d, ALICE, 'fr-CA')
  }
  const frBody = (event: Record<string, unknown>, minutesBefore: number) => fr(event, minutesBefore)?.body
  const nbsp = (s: string) => s.replaceAll('\u00a0', ' ')

  it('loads before it is used', async () => {
    assert.deepEqual(await loadCatalogs('fr-CA', [alertText.name]), [])
  })

  it('writes the time in 24 hours with the French clock, and the units with their French plural', () => {
    const at = (m: number) => nbsp(frBody(TORONTO, m) ?? '')
    assert.equal(at(10), 'Commence dans 10 minutes (15 h 30 America/Toronto)')
    assert.equal(at(1), 'Commence dans 1 minute (15 h 30 America/Toronto)')
    assert.equal(at(0), 'Commence maintenant (15 h 30 America/Toronto)')
    assert.equal(at(60), 'Commence dans 1 heure (15 h 30 America/Toronto)')
    assert.equal(at(90), 'Commence dans 1 heure et 30 minutes (15 h 30 America/Toronto)')
    assert.equal(at(1500), 'Commence dans 1 jour et 1 heure (15 h 30 America/Toronto)')
    assert.equal(at(2880), 'Commence dans 2 jours (15 h 30 America/Toronto)')
    assert.equal(at(-5), 'A commencé il y a 5 minutes (15 h 30 America/Toronto)')
  })

  it('gives a floating event the French clock without a zone, and an all-day event by day', () => {
    const floating = { start: '2030-06-01T15:30:00', title: 'Lunch' }
    const a = alert()
    const body = (d: Due) => nbsp(notice(a, d, ALICE, 'fr-CA')?.body ?? '')
    assert.equal(
      body({ at: Date.parse('2030-06-01T15:20:00Z'), alert: a, event: floating }),
      'Commence dans 10 minutes (15 h 30)',
    )
    const allDay = { start: '2030-06-01T00:00:00', showWithoutTime: true, title: 'Holiday' }
    const day = (at: string) => body({ at: Date.parse(at), alert: a, event: allDay })
    assert.equal(day('2030-06-01T08:00:00Z'), 'Aujourd’hui, toute la journée')
    assert.equal(day('2030-05-31T23:45:00Z'), 'Demain, toute la journée')
    assert.equal(day('2030-05-29T09:00:00Z'), 'Dans 3 jours, toute la journée')
  })

  it('names an untitled event in French and keeps a title as it is', () => {
    assert.equal(fr({ ...TORONTO, title: undefined }, 10)?.title, '(Sans titre)')
    assert.equal(fr(TORONTO, 10)?.title, 'Standup')
  })

  it('keeps the English wording for English, 12 hours', () => {
    const [a, d] = due(TORONTO, 10)
    const en: Locale = 'en'
    assert.equal(notice(a, d, ALICE, en)?.body, 'Starts in 10 minutes (3:30 PM America/Toronto)')
  })

  it('shows an evening hour on the 12-hour clock in English and on the 24-hour one in French', () => {
    const evening = { start: '2030-06-01T21:05:00', timeZone: 'America/Toronto', title: 'x' }
    const [a, d] = due(evening, 5)
    assert.match(notice(a, d, ALICE, 'en')?.body ?? '', /9:05 PM/)
    assert.match(nbsp(notice(a, d, ALICE, 'fr-CA')?.body ?? ''), /21 h 05/)
  })
})
