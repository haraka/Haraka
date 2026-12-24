import { formatDateWith, formatNumber, type Locale } from 'haraka/i18n'
import type { CalendarAlert } from '#groupware'
import { formatRoute } from '../../webmail/routes.ts'
import { isObject } from '../args.ts'
import type { Due } from '../calendars/alerts.ts'
import { myAddresses } from '../calendars/events.ts'
import { localMs, zonedToUtc } from '../calendars/time.ts'
import type { JmapPrincipal } from '../protocol.ts'
import { alertText } from './alert-notice.i18n.ts'

/** What the service worker shows for a CalendarAlert push: plain text, as Web Push payloads are end-to-end encrypted. */
export interface AlertNotice {
  readonly '@type': 'CalendarAlert'
  readonly title: string
  readonly body: string
  readonly tag: string
  /** A webmail route (`#/…`); the worker puts the app's address before it. */
  readonly url: string
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const MAX_TITLE = 100

const unit = (locale: Locale, n: number, name: 'minute' | 'hour' | 'day') =>
  formatNumber(locale, n, { style: 'unit', unit: name, unitDisplay: 'long' })

/** Up to two units: "10 minutes", "1 hour 30 minutes", "2 days". */
function span(minutes: number, locale: Locale): string {
  const { t } = alertText.in(locale)
  const pair = (major: string, minor: string) => t('span.pair', { major, minor })
  if (minutes < 60) return unit(locale, minutes, 'minute')
  const hours = Math.floor(minutes / 60)
  if (hours < 24)
    return minutes % 60
      ? pair(unit(locale, hours, 'hour'), unit(locale, minutes % 60, 'minute'))
      : unit(locale, hours, 'hour')
  const days = Math.floor(hours / 24)
  return hours % 24 ? pair(unit(locale, days, 'day'), unit(locale, hours % 24, 'hour')) : unit(locale, days, 'day')
}

/** One line of text: control characters and bidi overrides, which could reverse how a title reads, become spaces. */
function plain(s: string): string {
  return s
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const declined = (participants: unknown, mine: ReadonlySet<string>) =>
  isObject(participants) &&
  Object.values(participants).some(
    (p) =>
      isObject(p) &&
      p.participationStatus === 'declined' &&
      typeof p.calendarAddress === 'string' &&
      mine.has(p.calendarAddress.trim().toLowerCase()),
  )

/**
 * The notification for one fired alert, or null when the user does not want it: a cancelled event, or one the user
 * declined. The body is worked out from the trigger time. The server has no setting for the user's time zone, so a
 * timed event's start is given in the event's own zone. The text is in `locale`, whose catalog must be loaded.
 */
export function alertNotice(alert: CalendarAlert, due: Due, user: JmapPrincipal, locale: Locale): AlertNotice | null {
  const { t } = alertText.in(locale)
  const e = due.event
  if (e.status === 'cancelled' || declined(e.participants, new Set(myAddresses(user)))) return null
  // an exception instance carries its own start; a series' occurrence is named by its recurrence id
  const local =
    typeof e.recurrenceId === 'string' && typeof e.start === 'string' ? e.start : (alert.recurrenceId ?? e.start)
  if (typeof local !== 'string' || Number.isNaN(localMs(local))) return null
  const allDay = e.showWithoutTime === true
  const zone = typeof e.timeZone === 'string' ? e.timeZone : null
  const start = zone && !allDay ? zonedToUtc(local, zone) : localMs(local)
  const ahead = start - due.at
  let body: string
  if (allDay) {
    const days = Math.ceil(ahead / DAY)
    body = days <= 0 ? t('allday.today') : days === 1 ? t('allday.tomorrow') : t('allday.in', { count: days })
  } else {
    const minutes = Math.round(ahead / MINUTE)
    const when =
      minutes === 0
        ? t('when.now')
        : minutes > 0
          ? t('when.ahead', { span: span(minutes, locale) })
          : t('when.behind', { span: span(-minutes, locale) })
    const clock = formatDateWith(locale, start, { hour: 'numeric', minute: '2-digit', timeZone: zone ?? 'UTC' })
    body = t('body', { when, time: zone ? `${clock} ${zone}` : clock })
  }
  const title = plain(typeof e.title === 'string' ? e.title : '')
  return {
    '@type': 'CalendarAlert',
    title: [...(title || t('title.none'))].slice(0, MAX_TITLE).join(''),
    body,
    tag: `alert-${alert.calendarEventId}-${alert.alertId}`,
    url: formatRoute({
      kind: 'calendar',
      view: 'day',
      date: local.slice(0, 10),
      ...(alert.accountId === user.accountId ? {} : { account: alert.accountId }),
    }),
  }
}
