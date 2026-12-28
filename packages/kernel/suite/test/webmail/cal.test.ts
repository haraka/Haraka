import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  diff,
  canonical,
  endOf,
  eventProps,
  formErrors,
  formOf,
  newForm,
  participantEmail,
} from '../../src/webmail/cal/event-form.ts'
import {
  agendaDays,
  inAllDayRow,
  layoutDay,
  layoutRow,
  movedStart,
  occurrenceOf,
  resizedDuration,
  snap,
  startShift,
  lengthOf,
  stepAnchor,
  viewRange,
  viewTitle,
} from '../../src/webmail/cal/layout.ts'
import {
  describeRule,
  endBefore,
  nthOfMonth,
  presets,
  repeatOf,
  ruleOf,
  shiftOverrides,
  splitOverrides,
} from '../../src/webmail/cal/recurrence.ts'
import {
  addMonths,
  DAY_MS,
  durationMs,
  formatDuration,
  localMs,
  localZone,
  parseDuration,
  startOfMonth,
  startOfWeek,
  toDate,
  toLocal,
  toUtcDate,
  utcOf,
  wallOf,
  weekday,
  ZONE_FORMATS,
  zoneList,
} from '../../src/webmail/cal/time.ts'
import type { CalendarEvent } from '../../src/webmail/cal/types.ts'
import { calendarParts, eventSpan, fromOrganizer, inviteSender, organizerOf } from '../../src/webmail/cal/invite.ts'
import type { Email, EmailBodyPart } from '../../src/webmail/jmap/types.ts'
import { joinLink } from '../../src/webmail/cal/join.ts'

const L = localMs
const NY = 'America/New_York'

test('wall-clock times of a zone and back, through DST', () => {
  assert.equal(toLocal(wallOf(Date.parse('2026-07-01T12:00:00Z'), NY)), '2026-07-01T08:00:00')
  assert.equal(toLocal(wallOf(Date.parse('2026-12-01T12:00:00Z'), 'Australia/Sydney')), '2026-12-01T23:00:00')
  assert.equal(toUtcDate(utcOf(L('2026-07-01T08:00:00'), NY)), '2026-07-01T12:00:00Z')
  // a spring-forward gap reads with the offset before it (RFC 5545 §3.3.5): 02:30 EST is 03:30 EDT
  assert.equal(toUtcDate(utcOf(L('2026-03-08T02:30:00'), NY)), '2026-03-08T07:30:00Z')
  // an overlap takes the earlier instant (EDT)
  assert.equal(toUtcDate(utcOf(L('2026-11-01T01:30:00'), NY)), '2026-11-01T05:30:00Z')
  assert.equal(toUtcDate(utcOf(L('2026-11-01T01:30:00'), 'Etc/UTC')), '2026-11-01T01:30:00Z')
  assert.ok(localZone().length > 0)
  assert.deepEqual(zoneList('Etc/UTC').slice(0, 1), ['Etc/UTC'])
  assert.ok(zoneList().includes(NY))
})

test('keeps a formatter for the ZONE_FORMATS zones used last, and none for a zone Intl does not know', (t) => {
  const made: string[] = []
  const Real = Intl.DateTimeFormat
  // biome-ignore lint/complexity/useArrowFunction: the code under test calls it with `new`, which an arrow refuses
  t.mock.method(Intl, 'DateTimeFormat', function (locale?: string, options?: Intl.DateTimeFormatOptions) {
    made.push(String(options?.timeZone))
    return new Real(locale, options)
  })
  const at = Date.parse('2026-07-01T12:00:00Z')
  wallOf(at, 'Asia/Tokyo')
  wallOf(at, 'Asia/Tokyo')
  assert.deepEqual(made, ['Asia/Tokyo'])
  // invitations bring any TZID: past the bound the least recently used zone is built again
  const zones = Intl.supportedValuesOf('timeZone')
    .filter((z) => z !== 'Asia/Tokyo')
    .slice(0, ZONE_FORMATS)
  for (const z of zones) wallOf(at, z)
  made.length = 0
  wallOf(at, 'Asia/Tokyo')
  assert.deepEqual(made, ['Asia/Tokyo'])
  made.length = 0
  wallOf(at, 'Customized Time Zone')
  wallOf(at, 'Customized Time Zone')
  assert.deepEqual(made, ['Customized Time Zone', 'Customized Time Zone'])
})

test('a zone Intl does not know (an Outlook TZID) reads as UTC, as the server reads it', () => {
  assert.equal(toLocal(wallOf(Date.parse('2026-07-01T12:00:00Z'), 'Customized Time Zone')), '2026-07-01T12:00:00')
  assert.equal(toUtcDate(utcOf(L('2026-07-01T08:00:00'), 'Customized Time Zone')), '2026-07-01T08:00:00Z')
  const span = eventSpan(
    event({ start: '2026-12-17T09:00:00', timeZone: 'Customized Time Zone', duration: 'PT1H' }),
    'Europe/London',
  )
  assert.deepEqual([toLocal(span.start), toLocal(span.end)], ['2026-12-17T09:00:00', '2026-12-17T10:00:00'])
})

test('local ms, dates and durations', () => {
  assert.equal(L('2026-12-01'), Date.UTC(2026, 11, 1))
  assert.equal(L('2026-12-01T10:30'), Date.UTC(2026, 11, 1, 10, 30))
  assert.ok(Number.isNaN(L('soon')))
  assert.equal(toDate(L('2026-12-01T10:30')), '2026-12-01')
  assert.deepEqual(parseDuration('P1W2DT3H4M5S'), { negative: false, days: 9, seconds: 3 * 3600 + 245 })
  assert.deepEqual(parseDuration('-PT15M'), { negative: true, days: 0, seconds: 900 })
  assert.deepEqual(parseDuration('nonsense'), { negative: false, days: 0, seconds: 0 })
  assert.deepEqual(parseDuration(undefined), { negative: false, days: 0, seconds: 0 })
  assert.equal(durationMs(parseDuration('-PT15M')), -900_000)
  assert.equal(formatDuration(0), 'PT0S')
  assert.equal(formatDuration(DAY_MS), 'P1D')
  assert.equal(formatDuration(DAY_MS + 5_400_000 + 1000), 'P1DT1H30M1S')
  assert.equal(formatDuration(DAY_MS + 3_600_000, false), 'PT25H')
  assert.equal(formatDuration(-900_000), '-PT15M')
})

test('weeks and months', () => {
  const wed = L('2026-12-02')
  assert.equal(weekday(wed), 3)
  assert.equal(toDate(startOfWeek(wed, 1)), '2026-11-30')
  assert.equal(toDate(startOfWeek(wed, 0)), '2026-11-29')
  assert.equal(toDate(startOfWeek(L('2026-11-29'), 1)), '2026-11-23')
  assert.equal(toDate(startOfMonth(wed)), '2026-12-01')
  assert.equal(toDate(addMonths(L('2027-01-31'), 1)), '2027-02-28')
  assert.equal(toDate(addMonths(L('2027-01-15'), -2)), '2026-11-15')
})

test('repeat presets, rules and their descriptions', () => {
  const tue = L('2026-12-01T09:00') // the first Tuesday
  assert.deepEqual(
    presets(tue).map(([p]) => p),
    ['none', 'daily', 'weekdays', 'weekly', 'monthly', 'monthlyNth', 'yearly', 'custom'],
  )
  assert.deepEqual(
    presets(L('2026-12-29')).map(([p]) => p),
    ['none', 'daily', 'weekdays', 'weekly', 'monthly', 'monthlyLast', 'yearly', 'custom'],
  )
  assert.deepEqual(nthOfMonth(L('2026-12-22')), { nth: 4, last: false })
  assert.equal(presets(L('2026-12-24'))[5]?.[1], 'Monthly on the fourth Thursday')
  assert.equal(presets(L('2026-12-31')).find(([p]) => p === 'monthlyLast')?.[1], 'Monthly on the last Thursday')
  for (const [p] of presets(tue)) {
    if (p === 'none' || p === 'custom') continue
    const rule = ruleOf({ ...repeatOf(null, tue), preset: p }, tue)
    assert.ok(rule)
    assert.equal(repeatOf(rule, tue).preset, p, p)
  }
  const none = repeatOf(null, tue)
  assert.equal(none.preset, 'none')
  assert.equal(ruleOf(none, tue), null)
  assert.deepEqual(none.byDay, ['tu'])
  const custom = {
    ...none,
    preset: 'custom' as const,
    frequency: 'weekly' as const,
    interval: 2,
    byDay: ['we', 'mo'] as const,
  }
  const rule = ruleOf({ ...custom, byDay: [...custom.byDay], ends: 'count', count: 6 }, tue)
  assert.deepEqual(rule, {
    '@type': 'RecurrenceRule',
    frequency: 'weekly',
    interval: 2,
    byDay: [
      { '@type': 'NDay', day: 'mo' },
      { '@type': 'NDay', day: 'we' },
    ],
    count: 6,
  })
  assert.equal(describeRule(rule as NonNullable<typeof rule>, tue), 'Every 2 weeks on Monday and Wednesday, 6 times')
  const back = repeatOf(rule, tue)
  assert.deepEqual(
    [back.preset, back.frequency, back.interval, back.byDay, back.ends, back.count],
    ['custom', 'weekly', 2, ['mo', 'we'], 'count', 6],
  )
  const until = ruleOf({ ...none, preset: 'daily', ends: 'until', until: '2026-12-10' }, tue)
  assert.deepEqual(until, { '@type': 'RecurrenceRule', frequency: 'daily', until: '2026-12-10T23:59:59' })
  assert.equal(repeatOf(until, tue).until, '2026-12-10')
  assert.equal(describeRule(until as NonNullable<typeof until>, tue), 'Daily, until 2026-12-10')
  assert.equal(
    ruleOf({ ...none, preset: 'custom', frequency: 'daily', interval: 0, byDay: [] }, tue)?.interval,
    undefined,
  )
  assert.equal(ruleOf({ ...none, preset: 'daily', ends: 'until', until: '' }, tue)?.until, undefined)
  assert.equal(describeRule({ frequency: 'monthly' }, tue), 'Monthly on day 1')
  assert.equal(
    describeRule({ frequency: 'monthly', byDay: [{ day: 'tu', nthOfPeriod: 1 }] }, tue),
    'Monthly on the first Tuesday',
  )
  assert.equal(
    describeRule({ frequency: 'monthly', byDay: [{ day: 'fr', nthOfPeriod: -1 }] }, tue),
    'Monthly on the last Friday',
  )
  assert.equal(describeRule({ frequency: 'yearly', interval: 3, count: 1 }, tue), 'Every 3 years, once')
  assert.equal(describeRule({ frequency: 'hourly', interval: 2 }, tue), 'Every 2 hours')
  assert.equal(
    describeRule({ frequency: 'monthly', byDay: [{ day: 'mo', nthOfPeriod: 9 }] }, tue),
    'Monthly on the 9th Monday',
  )
  // rules the presets cannot say stay custom
  assert.equal(repeatOf({ frequency: 'daily', interval: 3 }, tue).preset, 'custom')
  assert.equal(repeatOf({ frequency: 'monthly', byMonthDay: [1, 15] }, tue).preset, 'custom')
  assert.equal(repeatOf({ frequency: 'hourly' }, tue).frequency, 'daily')
})

test('splitting a series: the end of the first part and the overrides', () => {
  assert.deepEqual(endBefore({ frequency: 'weekly', count: 10 }, '2026-12-15T09:00:00'), {
    frequency: 'weekly',
    until: '2026-12-15T08:59:59',
  })
  const o = { '2026-12-08T09:00:00': { title: 'a' }, '2026-12-15T09:00:00': { title: 'b' }, '2026-12-22T09:00:00': {} }
  const { before, from } = splitOverrides(o, '2026-12-15T09:00:00')
  assert.deepEqual(Object.keys(before), ['2026-12-08T09:00:00'])
  assert.deepEqual(Object.keys(from), ['2026-12-15T09:00:00', '2026-12-22T09:00:00'])
  assert.deepEqual(splitOverrides(null, '2026-12-15T09:00:00'), { before: {}, from: {} })
  assert.deepEqual(Object.keys(shiftOverrides(o, 3_600_000)), [
    '2026-12-08T10:00:00',
    '2026-12-15T10:00:00',
    '2026-12-22T10:00:00',
  ])
  assert.deepEqual(shiftOverrides(undefined, 1), {})
})

const event = (e: Partial<CalendarEvent>): CalendarEvent => ({
  id: 'E1',
  calendarIds: { C1: true },
  start: '2026-12-01T09:00:00',
  ...e,
})

test('the event form from an event and back', () => {
  const e = event({
    title: 'Standup',
    timeZone: NY,
    duration: 'PT30M',
    description: 'notes',
    locations: { loc: { '@type': 'Location', name: 'Room 1' } },
    recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly' },
    alerts: {
      x: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT15M', relativeTo: 'start' } },
      y: { trigger: { '@type': 'AbsoluteTrigger', when: '2026-12-01T08:00:00Z' } },
      z: { trigger: { '@type': 'OffsetTrigger', offset: 'PT5M' } },
    },
    participants: {
      p: { '@type': 'Participant', name: 'Bob', calendarAddress: 'mailto:bob@x.test', participationStatus: 'accepted' },
      q: { email: 'carol@x.test' },
      r: { name: 'No address' },
    },
  })
  const f = formOf(e, 'Europe/London')
  assert.deepEqual(
    { ...f, repeat: f.repeat.preset },
    {
      title: 'Standup',
      calendarId: 'C1',
      allDay: false,
      startDate: '2026-12-01',
      startTime: '09:00',
      endDate: '2026-12-01',
      endTime: '09:30',
      timeZone: NY,
      location: 'Room 1',
      description: 'notes',
      repeat: 'weekly',
      alerts: [15],
      participants: 'Bob <bob@x.test>, carol@x.test',
      repeatStart: localMs(e.start),
      video: false,
    },
  )
  assert.deepEqual(formErrors(f), [])
  // unchanged: no difference beyond what the form adds
  const props = eventProps(f, e)
  assert.deepEqual(diff(e, props), {})
  // edits: the location keeps its id, a known participant keeps its status, an alert the form cannot show stays
  const edited = eventProps(
    { ...f, location: 'Room 2', alerts: [0, 60], participants: 'bob@x.test, dave@x.test', timeZone: '' },
    e,
  )
  assert.deepEqual(edited.locations, { loc: { '@type': 'Location', name: 'Room 2' } })
  assert.deepEqual(Object.keys(edited.alerts as object), ['y', 'z', 'm0', 'm60'])
  assert.equal((edited.alerts as Record<string, { trigger: { offset: string } }>).m60?.trigger.offset, '-PT1H')
  assert.equal((edited.alerts as Record<string, { trigger: { offset: string } }>).m0?.trigger.offset, 'PT0S')
  const ps = edited.participants as Record<
    string,
    { participationStatus: string; calendarAddress: string; name?: string }
  >
  assert.deepEqual(Object.keys(ps), ['r', 'p', 'p2'])
  assert.equal(ps.p?.participationStatus, 'accepted')
  assert.equal(ps.p?.name, 'Bob')
  assert.equal(ps.p2?.calendarAddress, 'mailto:dave@x.test')
  assert.equal(edited.timeZone, null)
  assert.deepEqual(Object.keys(diff(e, edited)).sort(), ['alerts', 'locations', 'participants', 'timeZone'])
  assert.equal(participantEmail({ calendarAddress: 'MAILTO:x@y.test' }), 'x@y.test')
  assert.equal(participantEmail({}), '')
})

test('all-day events, new events and form errors', () => {
  const day = event({ start: '2026-12-24T00:00:00', showWithoutTime: true, duration: 'P2D' })
  const f = formOf(day, NY)
  assert.deepEqual([f.allDay, f.startDate, f.endDate, f.timeZone], [true, '2026-12-24', '2026-12-25', NY])
  const p = eventProps(f, day)
  assert.deepEqual([p.start, p.duration, p.timeZone, p.showWithoutTime], ['2026-12-24T00:00:00', 'P2D', null, true])
  assert.equal(endOf(day), L('2026-12-26'))
  assert.equal(formOf(event({ showWithoutTime: true }), NY).endDate, '2026-12-01')
  const n = newForm(L('2026-12-01T23:30'), { calendarId: 'C1', zone: NY })
  assert.deepEqual(
    [n.startDate, n.startTime, n.endDate, n.endTime, n.timeZone],
    ['2026-12-01', '23:30', '2026-12-02', '00:30', NY],
  )
  const props = eventProps(n)
  assert.deepEqual(
    Object.entries(props)
      .filter(([, v]) => v !== null)
      .map(([k]) => k),
    ['calendarIds', 'title', 'description', 'showWithoutTime', 'start', 'timeZone', 'duration'],
  )
  assert.equal(props.duration, 'PT1H')
  assert.equal(newForm(L('2026-12-01'), { calendarId: 'C1', zone: NY, allDay: true }).endDate, '2026-12-01')
  assert.deepEqual(formErrors({ ...n, endDate: '2026-12-01', endTime: '23:00' }), [
    'The event must end after it starts',
  ])
  assert.deepEqual(formErrors({ ...n, startDate: '' }), ['Enter a start and an end'])
  assert.deepEqual(formErrors({ ...n, calendarId: '', participants: 'not an address' }), [
    'Choose a calendar',
    'Not an email address: not an address',
  ])
  assert.deepEqual(formErrors({ ...n, allDay: true, endDate: '2026-11-30' }), ['The event must end after it starts'])
})

test('canonical comparison treats JSCalendar defaults alike', () => {
  assert.equal(canonical({ b: 1, a: [1, ''], c: false, d: {} }), '{"a":[1,null],"b":1}')
  assert.equal(canonical(undefined), canonical({ x: null }))
  assert.deepEqual(diff({ a: 1, b: 'x' }, { a: 1, b: undefined, c: '' }), { b: null })
})

const occ = (e: Partial<CalendarEvent>, zone = 'Etc/UTC') => occurrenceOf(event(e), zone)

test('view ranges, steps and titles', () => {
  const wed = L('2026-12-02T15:00')
  const day = (r: { start: number; end: number }) => [toDate(r.start), toDate(r.end)]
  assert.deepEqual(day(viewRange('day', wed, 1)), ['2026-12-02', '2026-12-03'])
  assert.deepEqual(day(viewRange('week', wed, 1)), ['2026-11-30', '2026-12-07'])
  assert.deepEqual(day(viewRange('month', wed, 1)), ['2026-11-30', '2027-01-04'])
  assert.deepEqual(day(viewRange('month', L('2027-02-10'), 1)), ['2027-02-01', '2027-03-01'])
  assert.deepEqual(day(viewRange('agenda', wed, 1)), ['2026-12-02', '2027-01-01'])
  assert.equal(toDate(stepAnchor('month', L('2027-01-31'), 1)), '2027-02-28')
  assert.equal(toDate(stepAnchor('week', wed, -1)), '2026-11-25')
  assert.equal(toDate(stepAnchor('day', wed, 1)), '2026-12-03')
  assert.equal(toDate(stepAnchor('agenda', wed, 1)), '2027-01-01')
  assert.equal(viewTitle('month', wed, 1, 'en-GB'), 'December 2026')
  assert.match(viewTitle('day', wed, 1, 'en-GB'), /^Wednesday,? 2 December 2026$/)
  assert.match(viewTitle('week', wed, 1, 'en-GB'), /^30 Nov.+6 Dec 2026$/)
})

test('occurrences in the display zone, and their layout', () => {
  const timed = occ(
    { start: '2026-12-01T09:00:00', timeZone: NY, utcStart: '2026-12-01T14:00:00Z', utcEnd: '2026-12-01T15:00:00Z' },
    'Europe/Berlin',
  )
  assert.deepEqual(
    [toLocal(timed.start), toLocal(timed.end), timed.recurring, timed.calendarId],
    ['2026-12-01T15:00:00', '2026-12-01T16:00:00', false, 'C1'],
  )
  const floating = occ({ start: '2026-12-01T09:00:00', duration: 'PT2H' })
  assert.equal(toLocal(floating.end), '2026-12-01T11:00:00')
  const allDay = occ({ id: 'A', start: '2026-12-01T00:00:00', showWithoutTime: true, duration: 'P2D' })
  assert.deepEqual([toDate(allDay.start), toDate(allDay.end), inAllDayRow(allDay)], ['2026-12-01', '2026-12-03', true])
  assert.equal(occ({ showWithoutTime: true }).end - occ({ showWithoutTime: true }).start, DAY_MS)
  const inst = occ({ id: 'X1', baseEventId: 'E1' })
  assert.deepEqual([inst.baseId, inst.recurring], ['E1', true])

  const d = L('2026-12-01')
  const a = occ({ id: 'a', start: '2026-12-01T09:00:00', duration: 'PT1H' })
  const b = occ({ id: 'b', start: '2026-12-01T09:30:00', duration: 'PT1H' })
  const c = occ({ id: 'c', start: '2026-12-01T10:00:00', duration: 'PT30M' })
  const late = occ({ id: 'late', start: '2026-12-01T23:30:00', duration: 'PT2H' })
  const point = occ({ id: 'pt', start: '2026-12-01T12:00:00' })
  const boxes = layoutDay([c, b, a, late, point, allDay], d)
  const by = Object.fromEntries(boxes.map((x) => [x.occ.id, [x.top, x.height, x.column, x.columns]]))
  assert.deepEqual(by, {
    a: [540, 60, 0, 2],
    b: [570, 60, 1, 2],
    c: [600, 30, 0, 2],
    pt: [720, 20, 0, 1],
    late: [1410, 30, 0, 1],
  })
  assert.deepEqual(
    layoutDay([late], d + DAY_MS).map((x) => [x.top, x.height]),
    [[0, 90]],
  )

  const days = Array.from({ length: 7 }, (_, i) => L('2026-11-30') + i * DAY_MS)
  const long = occ({ id: 'long', start: '2026-11-29T00:00:00', showWithoutTime: true, duration: 'P3D' })
  const rows = layoutRow([allDay, long, a], days)
  assert.deepEqual(
    rows.map((r) => [r.occ.id, r.first, r.span, r.lane]),
    [
      ['long', 0, 2, 0],
      ['A', 1, 2, 1],
    ],
  )
  assert.deepEqual(
    layoutRow([a, b], days, true).map((r) => [r.occ.id, r.first, r.span, r.lane]),
    [
      ['a', 1, 1, 0],
      ['b', 1, 1, 1],
    ],
  )
  assert.deepEqual(layoutRow([a], []), [])
  const agenda = agendaDays([a, allDay, late], d, d + 3 * DAY_MS)
  assert.deepEqual(
    agenda.map((x) => [toDate(x.day), x.items.map((o) => o.id)]),
    [
      ['2026-12-01', ['A', 'a', 'late']],
      ['2026-12-02', ['A', 'late']],
    ],
  )
})

test('drag results: the new start in the event zone, the new duration, snapping', () => {
  const e = event({ timeZone: NY, utcStart: '2026-12-01T14:00:00Z', utcEnd: '2026-12-01T15:00:00Z' })
  // 17:00 in Berlin is 11:00 in New York
  assert.equal(movedStart(e, L('2026-12-02T17:00'), 'Europe/Berlin'), '2026-12-02T11:00:00')
  assert.equal(movedStart(event({}), L('2026-12-02T17:00'), 'Europe/Berlin'), '2026-12-02T17:00:00')
  assert.equal(movedStart(event({ showWithoutTime: true }), L('2026-12-02T17:00'), NY), '2026-12-02T00:00:00')
  const o = occurrenceOf(e, 'Europe/Berlin')
  assert.equal(resizedDuration(o, L('2026-12-01T17:30'), 'Europe/Berlin'), 'PT2H30M')
  assert.equal(resizedDuration(o, L('2026-12-01T15:05'), 'Europe/Berlin'), 'PT15M')
  const ad = occurrenceOf(event({ showWithoutTime: true, duration: 'P1D' }), NY)
  assert.equal(resizedDuration(ad, L('2026-12-03T00:00'), NY), 'P2D')
  assert.equal(resizedDuration(ad, L('2026-12-01T00:00'), NY), 'P1D')
  assert.equal(snap(52), 45)
  assert.equal(snap(53), 60)
  assert.equal(startShift('2026-12-01T09:00:00', '2026-12-02T10:00:00'), DAY_MS + 3_600_000)
  assert.equal(lengthOf({ duration: 'PT45M' }), 2_700_000)
})

test('invitations: the calendar parts of a message, when and who', () => {
  const part = (p: Partial<EmailBodyPart>): EmailBodyPart => ({
    partId: '1',
    blobId: 'B1',
    size: 1,
    name: null,
    type: 'text/plain',
    ...p,
  })
  const email = {
    attachments: [
      part({ blobId: 'B1', type: 'text/calendar' }),
      part({ blobId: 'B2', type: 'application/octet-stream', name: 'invite.ICS' }),
      part({ blobId: 'B3' }),
    ],
    textBody: [part({ blobId: 'B1', type: 'TEXT/CALENDAR' }), part({ blobId: null, type: 'text/calendar' })],
    htmlBody: [part({ blobId: 'B4', type: 'application/ics' })],
  } as unknown as Email
  assert.deepEqual(
    calendarParts(email).map((p) => p.blobId),
    ['B1', 'B2', 'B4'],
  )
  assert.deepEqual(calendarParts({} as Email), [])
  const ny = eventSpan(event({ start: '2026-12-17T09:00:00', timeZone: NY, duration: 'PT1H' }), 'Europe/London')
  assert.deepEqual(
    [toLocal(ny.start), toLocal(ny.end), ny.allDay],
    ['2026-12-17T14:00:00', '2026-12-17T15:00:00', false],
  )
  const floating = eventSpan(event({ start: '2026-12-17T09:00:00' }), 'Europe/London')
  assert.deepEqual([toLocal(floating.start), floating.end === floating.start], ['2026-12-17T09:00:00', true])
  const allDay = eventSpan(event({ start: '2026-12-17T00:00:00', showWithoutTime: true }), NY)
  assert.deepEqual([toDate(allDay.start), toDate(allDay.end), allDay.allDay], ['2026-12-17', '2026-12-18', true])
  assert.equal(
    organizerOf(
      event({
        organizerCalendarAddress: 'mailto:bob@x.test',
        participants: { o: { name: 'Bob', calendarAddress: 'MAILTO:bob@x.test' } },
      }),
    ),
    'Bob <bob@x.test>',
  )
  assert.equal(organizerOf(event({ organizerCalendarAddress: 'mailto:bob@x.test' })), 'bob@x.test')
  assert.equal(organizerOf(event({})), null)
})

test('an invitation may change the stored event only from its organizer, authenticated (RFC 6047 §3)', () => {
  const mail = (from: string | null, ar: readonly string[] | null | undefined) =>
    ({
      from: from === null ? null : [{ name: 'Bob', email: from }],
      'header:Authentication-Results:all': ar,
    }) as unknown as Email
  const ours = ' mx.test;\r\n\tdkim=pass header.d=x.test;\r\n\tdmarc=pass header.from=x.test'
  const trusted = ['mx.test', 'front.test']
  const sender = inviteSender(mail('Bob@X.test', [ours, ' other.test; dmarc=fail header.from=x.test']), trusted)
  assert.deepEqual(sender, { from: 'bob@x.test', authenticated: true })
  // only the first field is this server's: one below it is the sender's own claim
  assert.equal(inviteSender(mail('bob@x.test', [' mx.test; spf=pass', ours]), trusted).authenticated, false)
  assert.equal(
    inviteSender(mail('bob@x.test', [' mx.test; dmarc=pass header.from=evil.test']), trusted).authenticated,
    false,
  )
  assert.equal(inviteSender(mail('bob@x.test', null), trusted).authenticated, false)
  assert.deepEqual(inviteSender(mail(null, [ours]), trusted), { from: '', authenticated: false })
  // a field another host wrote on top, as when a message did not come through this server, vouches for nothing
  const elsewhere = ' evil.test; dmarc=pass header.from=x.test'
  assert.equal(inviteSender(mail('bob@x.test', [elsewhere]), trusted).authenticated, false)
  assert.equal(inviteSender(mail('bob@x.test', [ours]), []).authenticated, false)
  assert.equal(
    inviteSender(mail('bob@x.test', [' FRONT.test; dmarc=pass header.from=x.test']), trusted).authenticated,
    true,
  )
  const stored = event({ organizerCalendarAddress: 'MAILTO:bob@x.test' })
  assert.equal(fromOrganizer(stored, sender), true)
  assert.equal(fromOrganizer(stored, { from: 'bob@x.test', authenticated: false }), false)
  assert.equal(fromOrganizer(stored, { from: 'mallory@x.test', authenticated: true }), false)
  assert.equal(fromOrganizer(event({}), { from: '', authenticated: true }), false)
})

test('the join link of an event is a call at an http(s) address, a booking’s own first', () => {
  const where = (v: Record<string, string | undefined>) =>
    ({ virtualLocations: Object.fromEntries(Object.entries(v).map(([id, uri]) => [id, { uri }])) }) as never
  assert.equal(joinLink({}), null)
  assert.equal(joinLink({ virtualLocations: null }), null)
  assert.equal(joinLink(where({ a: 'https://meet.example/room' })), 'https://meet.example/room')
  assert.equal(joinLink(where({ a: 'http://meet.example/room' })), 'http://meet.example/room')
  assert.equal(
    joinLink(where({ v: 'https://meet.example/alice', video: 'https://mail.example/book/a/h/t' })),
    'https://mail.example/book/a/h/t',
  )
  // no other scheme becomes a link, and a later location is still found
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,x',
    'mailto:a@b.test',
    'tel:+4930',
    'room 1',
    '',
    undefined,
  ])
    assert.equal(joinLink(where({ video: bad })), null, String(bad))
  assert.equal(joinLink(where({ video: 'javascript:alert(1)', b: 'https://meet.example/b' })), 'https://meet.example/b')
})
