import { addressKey } from 'haraka/idna/display'
import { formatAddress, invalidAddresses, parseAddresses } from '../compose.ts'
import { calendarText as cal } from './calendar.i18n.ts'
import { defaultUntil, type Repeat, repeatOf, ruleOf, WEEKDAYS } from './recurrence.ts'
import { DAY_MS, durationMs, formatDuration, localMs, parseDuration, toLocal, weekday } from './time.ts'
import type { Alert, CalendarEvent, Participant, Weekday } from './types.ts'

/** The event dialog's fields. Dates are `YYYY-MM-DD`, times `HH:MM`, both wall-clock in `timeZone`. */
export interface EventForm {
  readonly title: string
  readonly calendarId: string
  readonly allDay: boolean
  readonly startDate: string
  readonly startTime: string
  /** All-day events: the last day (inclusive). */
  readonly endDate: string
  readonly endTime: string
  /** IANA zone; empty for floating time. */
  readonly timeZone: string
  readonly location: string
  readonly description: string
  readonly repeat: Repeat
  /** Minutes before the start; 0 = at the start. */
  readonly alerts: readonly number[]
  /** Addresses, comma separated. */
  readonly participants: string
  /** The Starts (local ms) the repeat's weekday and last date follow: kept while Starts is cleared. */
  readonly repeatStart: number
  /** The video call checkbox; null until the user touches it, so a new event's default follows its invitees. */
  readonly video: boolean | null
}

/** The CalendarEvent property for a video call: the server adds the call, or drops it (`false`). */
export const VIDEO_PROPERTY = 'harakamail.com:video'

/** What the dialog knows of video calls: the server offers them, and the user's own addresses. */
export interface VideoOffer {
  readonly available: boolean
  readonly own: readonly string[]
}

/** The checkbox is offered where a call can be made: not on all-day or repeating events, not on others' events. */
export function videoOffered(f: EventForm, offer: VideoOffer, had: boolean): boolean {
  return (offer.available || had) && !f.allDay && f.repeat.preset === 'none'
}

/** Whether the call is on: the user's choice, else on when someone besides the user is invited. */
export function videoOn(f: EventForm, offer: VideoOffer): boolean {
  if (f.video !== null) return f.video
  const own = new Set(offer.own.map(addressKey))
  return offer.available && parseAddresses(f.participants).some((a) => !own.has(addressKey(a.email)))
}

/** The alert choices of the dialog, in minutes before the start, worded in the app's language. */
export function alertChoices(): readonly (readonly [number, string])[] {
  return [
    [0, cal.t('alert.start')],
    [5, cal.t('alert.minutes', { count: 5 })],
    [10, cal.t('alert.minutes', { count: 10 })],
    [15, cal.t('alert.minutes', { count: 15 })],
    [30, cal.t('alert.minutes', { count: 30 })],
    [60, cal.t('alert.hours', { count: 1 })],
    [120, cal.t('alert.hours', { count: 2 })],
    [1440, cal.t('alert.days', { count: 1 })],
    [2880, cal.t('alert.days', { count: 2 })],
    [10080, cal.t('alert.weeks', { count: 1 })],
  ]
}

/** An alert the dialog can show: an offset before the start (RFC 8984 §4.5.2 OffsetTrigger). */
function alertMinutes(a: Alert): number | null {
  const t = a.trigger
  if (t['@type'] !== 'OffsetTrigger' || !('offset' in t) || (t.relativeTo ?? 'start') !== 'start') return null
  const d = parseDuration(t.offset)
  const ms = durationMs(d)
  if (ms > 0 || ms % 60_000 !== 0) return null
  return -ms / 60_000
}

/** Local ms of the end of an event (its duration added to its wall-clock start). */
export function endOf(e: Pick<CalendarEvent, 'start' | 'duration'>): number {
  return localMs(e.start) + durationMs(parseDuration(e.duration))
}

const hhmm = (ms: number): string => toLocal(ms).slice(11, 16)
const date = (ms: number): string => toLocal(ms).slice(0, 10)

/**
 * The description without the line the server adds for a video call: a copy of the event gets its own. The line is
 * found by the call's address (`virtualLocations.video.uri`), whatever label comes before it, so a description
 * written in any language is handled. A line is the address alone, or a label ending in a colon and then the address.
 */
export function withoutVideoLine(description: string, url: string | undefined): string {
  if (!url) return description
  for (let at = description.indexOf(url); at >= 0; at = description.indexOf(url, at + 1)) {
    const end = at + url.length
    if (end < description.length && description[end] !== '\n') continue
    const start = description.lastIndexOf('\n', at - 1) + 1
    const label = description.slice(start, at).trimEnd()
    if (label !== '' && !label.endsWith(':')) continue
    if (start >= 2 && description.startsWith('\n\n', start - 2))
      return description.slice(0, start - 2) + description.slice(end)
    if (description.startsWith('\n\n', end)) return description.slice(0, start) + description.slice(end + 2)
    return description.slice(0, start) + description.slice(end)
  }
  return description
}

/** A new event's form: `start` local ms in `zone`, an hour long (or the one day, all-day). */
export function newForm(start: number, opts: { calendarId: string; zone: string; allDay?: boolean }): EventForm {
  const end = start + (opts.allDay ? 0 : 3_600_000)
  return {
    title: '',
    calendarId: opts.calendarId,
    allDay: opts.allDay ?? false,
    startDate: date(start),
    startTime: hhmm(start),
    endDate: date(end),
    endTime: hhmm(end),
    timeZone: opts.zone,
    location: '',
    description: '',
    repeat: repeatOf(null, start),
    alerts: [],
    participants: '',
    repeatStart: start,
    video: null,
  }
}

/** The form of an event (or one occurrence of it: then `e` is the occurrence and `rule` the series'). */
export function formOf(e: CalendarEvent, zone: string): EventForm {
  const start = localMs(e.start)
  const allDay = e.showWithoutTime === true
  const end = allDay ? Math.max(start, endOf(e) - DAY_MS) : endOf(e)
  const alerts = Object.values(e.alerts ?? {})
    .map(alertMinutes)
    .filter((m) => m !== null)
    .sort((a, b) => a - b)
  return {
    title: e.title ?? '',
    calendarId: Object.keys(e.calendarIds)[0] ?? '',
    allDay,
    startDate: date(start),
    startTime: hhmm(start),
    endDate: date(end),
    endTime: hhmm(end),
    timeZone: allDay ? zone : (e.timeZone ?? ''),
    location: Object.values(e.locations ?? {})[0]?.name ?? '',
    description: e.description ?? '',
    repeat: repeatOf(e.recurrenceRule, start),
    alerts: [...new Set(alerts)],
    participants: Object.values(e.participants ?? {})
      .filter((p) => p.email ?? p.calendarAddress)
      .map((p) => formatAddress({ name: p.name ?? null, email: participantEmail(p) }))
      .join(', '),
    repeatStart: start,
    video: e[VIDEO_PROPERTY] === true,
  }
}

/** A participant's address: `email`, else the `mailto:` calendar address. */
export function participantEmail(p: Participant): string {
  return p.email ?? (p.calendarAddress ?? '').replace(/^mailto:/i, '')
}

export function formStart(f: EventForm): number {
  return localMs(f.allDay ? f.startDate : `${f.startDate}T${f.startTime}`)
}

/**
 * `after` with the repeat's weekday and last date moved to the new Starts, while they are still the defaults of the
 * Starts they were made for: the form opens with those of the day it was opened on, before the user picks the real
 * date. A cleared Starts moves nothing; the next date picked does, from the last one.
 */
export function followStart(before: EventForm, after: EventForm): EventForm {
  const to = formStart(after)
  if (Number.isNaN(to)) return after
  const from = before.repeatStart
  const { byDay, until } = after.repeat
  const weekdayFollows = byDay.length === 1 && byDay[0] === WEEKDAYS[weekday(from)]
  const repeat = {
    ...after.repeat,
    byDay: weekdayFollows ? [WEEKDAYS[weekday(to)] as Weekday] : byDay,
    until: until === defaultUntil(from) ? defaultUntil(to) : until,
  }
  return { ...after, repeatStart: to, repeat }
}

export function formEnd(f: EventForm): number {
  return f.allDay ? localMs(f.endDate) + DAY_MS : localMs(`${f.endDate}T${f.endTime}`)
}

/** What is wrong with the form, for the dialog; empty when it can be saved. */
export function formErrors(f: EventForm): string[] {
  const errors: string[] = []
  const start = formStart(f)
  const end = formEnd(f)
  if (Number.isNaN(start) || Number.isNaN(end)) errors.push(cal.t('form.errorRange'))
  else if (end < start || (end === start && f.allDay)) errors.push(cal.t('form.errorOrder'))
  if (f.calendarId === '') errors.push(cal.t('form.errorCalendar'))
  const bad = invalidAddresses(f.participants)
  if (bad.length) errors.push(cal.t('form.errorAddresses', { count: bad.length, list: bad.join(', ') }))
  return errors
}

/**
 * The JSCalendar properties the form sets, ready for CalendarEvent/set. `before` (the event being edited) keeps
 * what the form cannot show: alerts it has no choice for, a participant's status and other properties, the
 * location's id. `offer` adds the video call the checkbox asks for.
 */
export function eventProps(f: EventForm, before?: CalendarEvent, offer?: VideoOffer): Record<string, unknown> {
  const start = formStart(f)
  const end = formEnd(f)
  const alerts: Record<string, Alert> = {}
  const covered = new Set<number>()
  for (const [id, a] of Object.entries(before?.alerts ?? {})) {
    const m = alertMinutes(a)
    if (m !== null && (!f.alerts.includes(m) || covered.has(m))) continue
    alerts[id] = a
    if (m !== null) covered.add(m)
  }
  for (const m of f.alerts)
    if (!covered.has(m))
      alerts[`m${m}`] = {
        '@type': 'Alert',
        trigger: { '@type': 'OffsetTrigger', offset: formatDuration(-m * 60_000), relativeTo: 'start' },
        action: 'display',
      }
  const known = new Map(
    Object.entries(before?.participants ?? {}).map(([id, p]) => [addressKey(participantEmail(p)), [id, p] as const]),
  )
  const participants: Record<string, Participant> = Object.fromEntries(
    Object.entries(before?.participants ?? {}).filter(([, p]) => participantEmail(p) === ''),
  )
  parseAddresses(f.participants).forEach((a, i) => {
    const [id, p] = known.get(addressKey(a.email)) ?? [`p${i + 1}`, undefined]
    participants[id] =
      p === undefined
        ? {
            '@type': 'Participant',
            kind: 'individual',
            role: 'required',
            participationStatus: 'needs-action',
            expectReply: true,
            ...(a.name ? { name: a.name } : {}),
            email: a.email,
            calendarAddress: `mailto:${a.email}`,
          }
        : { ...p, ...(a.name ? { name: a.name } : {}) }
  })
  const locationId = Object.keys(before?.locations ?? {})[0] ?? 'l1'
  return {
    calendarIds: { [f.calendarId]: true },
    title: f.title.trim(),
    description: f.description,
    showWithoutTime: f.allDay,
    start: toLocal(start),
    timeZone: f.allDay || f.timeZone === '' ? null : f.timeZone,
    duration: formatDuration(end - start),
    locations: f.location.trim() ? { [locationId]: { '@type': 'Location', name: f.location.trim() } } : null,
    recurrenceRule: ruleOf(f.repeat, start),
    alerts: Object.keys(alerts).length ? alerts : null,
    participants: Object.keys(participants).length ? participants : null,
    ...(offer && videoOffered(f, offer, before?.[VIDEO_PROPERTY] === true)
      ? { [VIDEO_PROPERTY]: videoOn(f, offer) }
      : {}),
  }
}

/** JSON with sorted keys; an absent value, `null`, `''`, `false` and `{}` read alike (the JSCalendar defaults). */
export function canonical(v: unknown): string {
  if (v === undefined || v === null || v === '' || v === false) return 'null'
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (typeof v !== 'object') return JSON.stringify(v)
  const keys = Object.keys(v)
    .filter((k) => canonical((v as Record<string, unknown>)[k]) !== 'null')
    .sort()
  if (keys.length === 0) return 'null'
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
}

/** A /set patch (RFC 8620 §5.3) of the top-level properties that differ; a missing value is null. */
export function diff(before: object, after: object): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  const old = before as Readonly<Record<string, unknown>>
  for (const [k, v] of Object.entries(after)) if (canonical(old[k]) !== canonical(v)) patch[k] = v ?? null
  return patch
}
