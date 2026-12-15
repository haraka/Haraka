import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createRecurrenceExpander,
  GroupwareError,
  groupwareParser,
  icalendarCodec,
  type JSCalendarEvent,
  recurrenceExpander,
} from '../../src/groupware/index.ts'
import { ical } from './support/codec.ts'
import { eventOf, ids, iso, spans, take } from './support/expand.ts'
import { assertLinear } from './support/linear.ts'

const NY = 'America/New_York'
const HOUR = 3600_000
const base = { '@type': 'Event' as const, uid: 'u', start: '2024-01-01T09:00:00', duration: 'PT1H' }

const limitError = (e: unknown) => e instanceof GroupwareError && e.code === 'GW_LIMIT'

describe('RDATE, EXDATE and overrides', () => {
  it('adds RDATEs (DATE, DATE-TIME, PERIOD), removes EXDATEs, and applies overrides', () => {
    const b = ical(
      'BEGIN:VEVENT',
      'UID:r',
      'DTSTAMP:20240101T000000Z',
      `DTSTART;TZID=${NY}:20240101T090000`,
      'DURATION:PT1H',
      'SUMMARY:x',
      'RRULE:FREQ=DAILY;COUNT=5',
      `EXDATE;TZID=${NY}:20240102T090000,20240104T090000`,
      'RDATE;VALUE=PERIOD:20240110T150000Z/PT3H',
      `RDATE;TZID=${NY}:20240111T090000`,
      'RDATE;VALUE=DATE:20240112',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:r',
      'DTSTAMP:20240101T000000Z',
      `RECURRENCE-ID;TZID=${NY}:20240103T090000`,
      `DTSTART;TZID=${NY}:20240103T070000`,
      'DURATION:PT1H',
      'SUMMARY:moved',
      'END:VEVENT',
    )
    const event = icalendarCodec.toJSCalendar(icalendarCodec.parse(b)).events[0] as JSCalendarEvent
    const got = take(event)
    assert.deepEqual(spans(got), [
      '2024-01-01T09:00:00 2024-01-01T14:00:00Z/2024-01-01T15:00:00Z',
      '2024-01-03T09:00:00 2024-01-03T12:00:00Z/2024-01-03T13:00:00Z',
      '2024-01-05T09:00:00 2024-01-05T14:00:00Z/2024-01-05T15:00:00Z',
      '2024-01-10T10:00:00 2024-01-10T15:00:00Z/2024-01-10T18:00:00Z',
      '2024-01-11T09:00:00 2024-01-11T14:00:00Z/2024-01-11T15:00:00Z',
      '2024-01-12T00:00:00 2024-01-12T05:00:00Z/2024-01-12T06:00:00Z',
    ])
    const moved = got[1]?.event as JSCalendarEvent
    assert.equal(moved.title, 'moved')
    assert.equal(moved.start, '2024-01-03T07:00:00')
    assert.equal(moved.recurrenceId, '2024-01-03T09:00:00')
    assert.equal(moved.recurrenceIdTimeZone, NY)
    assert.equal(moved.recurrenceRule, undefined)
    assert.equal(moved.recurrenceOverrides, undefined)
    assert.equal(got[1]?.event, moved, 'the instance event is built once')
    const plain = got[0]?.event as JSCalendarEvent
    assert.equal(plain.title, 'x')
    assert.equal(plain.iCalendar, undefined, 'RDATE markers stay with the series')
    assert.equal(got[3]?.event.duration, 'PT3H')
  })

  it('a THISANDFUTURE override that moves later instances before earlier ones still yields them in order', () => {
    const b = ical(
      'BEGIN:VEVENT',
      'UID:g',
      'DTSTAMP:20240101T000000Z',
      'DTSTART:20240101T090000Z',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;COUNT=5',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:g',
      'DTSTAMP:20240101T000000Z',
      'RECURRENCE-ID;RANGE=THISANDFUTURE:20240103T090000Z',
      'DTSTART:20240101T080000Z',
      'DURATION:PT1H',
      'END:VEVENT',
    )
    const event = icalendarCodec.toJSCalendar(icalendarCodec.parse(b)).events[0] as JSCalendarEvent
    assert.deepEqual(spans(take(event)), [
      '2024-01-03T09:00:00 2024-01-01T08:00:00Z/2024-01-01T09:00:00Z',
      '2024-01-01T09:00:00 2024-01-01T09:00:00Z/2024-01-01T10:00:00Z',
      '2024-01-04T09:00:00 2024-01-02T08:00:00Z/2024-01-02T09:00:00Z',
      '2024-01-02T09:00:00 2024-01-02T09:00:00Z/2024-01-02T10:00:00Z',
      '2024-01-05T09:00:00 2024-01-03T08:00:00Z/2024-01-03T09:00:00Z',
    ])
  })

  it('RANGE=THISANDFUTURE changes every later instance; a later override replaces it for its own instance', () => {
    const b = ical(
      'BEGIN:VEVENT',
      'UID:f',
      'DTSTAMP:20240101T000000Z',
      `DTSTART;TZID=${NY}:20240101T090000`,
      'DURATION:PT1H',
      'SUMMARY:x',
      'RRULE:FREQ=DAILY;COUNT=6',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:f',
      'DTSTAMP:20240101T000000Z',
      `RECURRENCE-ID;TZID=${NY};RANGE=THISANDFUTURE:20240103T090000`,
      `DTSTART;TZID=${NY}:20240103T100000`,
      'DURATION:PT2H',
      'SUMMARY:y',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:f',
      'DTSTAMP:20240101T000000Z',
      `RECURRENCE-ID;TZID=${NY}:20240105T090000`,
      `DTSTART;TZID=${NY}:20240105T070000`,
      'DURATION:PT1H',
      'SUMMARY:z',
      'END:VEVENT',
    )
    const event = icalendarCodec.toJSCalendar(icalendarCodec.parse(b)).events[0] as JSCalendarEvent
    const got = take(event)
    assert.deepEqual(
      got.map((i) => `${i.recurrenceId} ${iso(i.utcStart)}/${iso(i.utcEnd)} ${i.event.title} ${i.event.start}`),
      [
        '2024-01-01T09:00:00 2024-01-01T14:00:00Z/2024-01-01T15:00:00Z x 2024-01-01T09:00:00',
        '2024-01-02T09:00:00 2024-01-02T14:00:00Z/2024-01-02T15:00:00Z x 2024-01-02T09:00:00',
        '2024-01-03T09:00:00 2024-01-03T15:00:00Z/2024-01-03T17:00:00Z y 2024-01-03T10:00:00',
        '2024-01-04T09:00:00 2024-01-04T15:00:00Z/2024-01-04T17:00:00Z y 2024-01-04T10:00:00',
        '2024-01-05T09:00:00 2024-01-05T12:00:00Z/2024-01-05T13:00:00Z z 2024-01-05T07:00:00',
        '2024-01-06T09:00:00 2024-01-06T15:00:00Z/2024-01-06T17:00:00Z y 2024-01-06T10:00:00',
      ],
    )
    for (const i of got) assert.equal(i.event.iCalendar?.convertedProperties?.recurrenceId, undefined)
    // A range starting after the shift point skips the earlier periods but keeps the shift.
    const late = take(event, 10, { start: Date.UTC(2024, 0, 6), end: Date.UTC(2024, 0, 7) })
    assert.deepEqual(ids(late), ['2024-01-06T09:00:00'])
  })

  it('reads the RANGE marker in every patch shape and ignores other ranges', () => {
    const marker = {
      recurrenceId: { '@type': 'ICalProperty', name: 'recurrence-id', parameters: { range: 'THISANDFUTURE' } },
    }
    const shapes = [
      { 'iCalendar/convertedProperties/recurrenceId': marker.recurrenceId },
      { 'iCalendar/convertedProperties': marker },
      { iCalendar: { name: 'vevent', convertedProperties: marker } },
    ]
    for (const shape of shapes) {
      const event: JSCalendarEvent = {
        ...base,
        recurrenceRule: { frequency: 'daily', count: 3 },
        recurrenceOverrides: { '2024-01-02T09:00:00': { ...shape, start: '2024-01-02T11:00:00' } },
      }
      assert.deepEqual(
        take(event).map((i) => new Date(i.utcStart).getUTCHours()),
        [9, 11, 11],
      )
    }
    const other: JSCalendarEvent = {
      ...base,
      recurrenceRule: { frequency: 'daily', count: 3 },
      recurrenceOverrides: {
        '2024-01-02T09:00:00': {
          'iCalendar/convertedProperties/recurrenceId': { parameters: { range: 'X' } },
          start: '2024-01-02T11:00:00',
        },
      },
    }
    assert.deepEqual(
      take(other).map((i) => new Date(i.utcStart).getUTCHours()),
      [9, 11, 9],
    )
  })

  it('handles patch odds: a new time zone, floating, excluded with extra keys, bad keys and starts', () => {
    const event: JSCalendarEvent = {
      ...base,
      timeZone: 'Europe/Paris',
      recurrenceRule: { frequency: 'daily', count: 5 },
      recurrenceOverrides: {
        '2024-01-02T09:00:00': { timeZone: 'Asia/Tokyo' },
        '2024-01-03T09:00:00': { timeZone: null },
        '2024-01-04T09:00:00': { excluded: true, title: 'gone' },
        '2024-01-05T09:00:00': { start: 'not a time' },
        'not a key': { title: 'ignored' },
      },
    }
    assert.deepEqual(spans(take(event)), [
      '2024-01-01T09:00:00 2024-01-01T08:00:00Z/2024-01-01T09:00:00Z',
      '2024-01-02T09:00:00 2024-01-02T00:00:00Z/2024-01-02T01:00:00Z',
      '2024-01-03T09:00:00 2024-01-03T09:00:00Z/2024-01-03T10:00:00Z',
      '2024-01-05T09:00:00 2024-01-05T08:00:00Z/2024-01-05T09:00:00Z',
    ])
  })

  it('a series of RDATEs only, a stand-alone instance and a single event', () => {
    const rdates: JSCalendarEvent = { ...base, recurrenceOverrides: { '2024-02-01T09:00:00': {} } }
    assert.deepEqual(ids(take(rdates)), ['2024-01-01T09:00:00', '2024-02-01T09:00:00'])
    const standAlone: JSCalendarEvent = { ...base, recurrenceId: '2024-01-01T08:00:00' }
    const [only] = take(standAlone)
    assert.equal(only?.recurrenceId, '2024-01-01T08:00:00')
    assert.deepEqual(only?.event, standAlone)
    const single = take({ ...base, timeZone: NY })
    assert.deepEqual(spans(single), ['null 2024-01-01T14:00:00Z/2024-01-01T15:00:00Z'])
    assert.deepEqual(take({ ...base }, 5, { start: Date.UTC(2025, 0, 1), end: Date.UTC(2026, 0, 1) }), [])
  })

  it('clips to the range: overlap, zero-length instances at the start, nothing after the end', () => {
    const point: JSCalendarEvent = { ...base, duration: 'PT0S', recurrenceRule: { frequency: 'hourly', count: 5 } }
    const range = { start: Date.UTC(2024, 0, 1, 10), end: Date.UTC(2024, 0, 1, 12) }
    assert.deepEqual(ids(take(point, 10, range)), ['2024-01-01T10:00:00', '2024-01-01T11:00:00'])
    const long: JSCalendarEvent = { ...base, duration: 'PT90M', recurrenceRule: { frequency: 'hourly', count: 5 } }
    assert.deepEqual(ids(take(long, 10, range)), ['2024-01-01T09:00:00', '2024-01-01T10:00:00', '2024-01-01T11:00:00'])
    const negative: JSCalendarEvent = { ...base, duration: '-PT1H' }
    assert.equal(take(negative)[0]?.utcEnd, Date.UTC(2024, 0, 1, 9))
    const odd: JSCalendarEvent = { ...base, duration: 'junk' }
    assert.equal(take(odd)[0]?.utcEnd, Date.UTC(2024, 0, 1, 9))
  })
})

describe('rules', () => {
  it('several RRULEs merge (RFC 5545 allows them); an extra RRULE has a UTC UNTIL', () => {
    const event = eventOf(
      `DTSTART;TZID=${NY}:20240101T090000`,
      'RRULE:FREQ=WEEKLY;COUNT=3',
      'RRULE:FREQ=MONTHLY;UNTIL=20240301T140000Z;BYMONTHDAY=1,15',
    )
    assert.deepEqual(ids(take(event)), [
      '2024-01-01T09:00:00',
      '2024-01-08T09:00:00',
      '2024-01-15T09:00:00',
      '2024-02-01T09:00:00',
      '2024-02-15T09:00:00',
      '2024-03-01T09:00:00',
    ])
    const floatingExtra = eventOf('DTSTART:20240101T090000', 'RRULE:FREQ=DAILY;COUNT=1', 'RRULE:FREQ=MONTHLY;COUNT=2')
    assert.deepEqual(ids(take(floatingExtra)), ['2024-01-01T09:00:00', '2024-02-01T09:00:00'])
  })

  it('RSCALE=GREGORIAN with SKIP moves invalid days (RFC 7529 §3.1.2); other calendars expand no rule', () => {
    const monthly = (skip?: 'forward' | 'backward' | 'omit', byMonthDay = [31]): string[] =>
      ids(
        take({
          ...base,
          start: '2024-01-31T09:00:00',
          recurrenceRule: {
            frequency: 'monthly',
            count: 4,
            rscale: 'gregorian',
            byMonthDay,
            ...(skip ? { skip } : {}),
          },
        }),
      ) as string[]
    assert.deepEqual(monthly(), [
      '2024-01-31T09:00:00',
      '2024-03-31T09:00:00',
      '2024-05-31T09:00:00',
      '2024-07-31T09:00:00',
    ])
    assert.deepEqual(monthly('forward'), [
      '2024-01-31T09:00:00',
      '2024-03-01T09:00:00',
      '2024-03-31T09:00:00',
      '2024-05-01T09:00:00',
    ])
    assert.deepEqual(monthly('backward'), [
      '2024-01-31T09:00:00',
      '2024-02-29T09:00:00',
      '2024-03-31T09:00:00',
      '2024-04-30T09:00:00',
    ])
    assert.deepEqual(monthly('forward', [-31]), [
      '2024-01-31T09:00:00',
      '2024-02-01T09:00:00',
      '2024-03-01T09:00:00',
      '2024-04-01T09:00:00',
    ])
    // February's day -31 moves back to January 31st (already there); April's to March 31st.
    assert.deepEqual(monthly('backward', [-31, 0]), [
      '2024-01-31T09:00:00',
      '2024-03-01T09:00:00',
      '2024-03-31T09:00:00',
      '2024-05-01T09:00:00',
    ])
    const leapDay = ids(
      take({
        ...base,
        start: '2024-02-29T09:00:00',
        recurrenceRule: { frequency: 'yearly', count: 3, rscale: 'gregorian', skip: 'forward' },
      }),
    )
    assert.deepEqual(leapDay, ['2024-02-29T09:00:00', '2025-03-01T09:00:00', '2026-03-01T09:00:00'])
    const hebrew = take({ ...base, recurrenceRule: { frequency: 'yearly', rscale: 'hebrew', byMonth: ['5L'] } })
    assert.deepEqual(ids(hebrew), ['2024-01-01T09:00:00'])
  })

  it('leap months never match in Gregorian; odd values are dropped', () => {
    const event: JSCalendarEvent = {
      ...base,
      recurrenceRule: {
        frequency: 'yearly',
        byMonth: ['5L', '2'],
        byDay: [{ day: 'mo', nthOfPeriod: 1 }, { day: 'xx' as 'mo' }],
        byHour: [9, 25, 1.5],
        firstDayOfWeek: 'su',
        interval: 0,
        count: 3,
      },
    }
    assert.deepEqual(ids(take(event)), ['2024-01-01T09:00:00', '2024-02-05T09:00:00', '2025-02-03T09:00:00'])
  })

  it('weekly and daily ignore BYDAY ordinals; BYYEARDAY limits sub-daily rules', () => {
    const weekly = take({
      ...base,
      recurrenceRule: { frequency: 'weekly', count: 3, byDay: [{ day: 'we', nthOfPeriod: 2 }] },
    })
    assert.deepEqual(ids(weekly), ['2024-01-01T09:00:00', '2024-01-03T09:00:00', '2024-01-10T09:00:00'])
    const hourly = take({
      ...base,
      recurrenceRule: { frequency: 'hourly', interval: 12, count: 4, byYearDay: [1, -365] },
    })
    assert.deepEqual(ids(hourly), [
      '2024-01-01T09:00:00',
      '2024-01-01T21:00:00',
      '2024-01-02T09:00:00',
      '2024-01-02T21:00:00',
    ])
    const secondly = take({
      ...base,
      recurrenceRule: {
        frequency: 'secondly',
        interval: 7,
        count: 4,
        byHour: [10],
        byMinute: [5],
        bySecond: [0, 14, 21],
      },
    })
    // Every 7 seconds from 09:00:00 meets 10:05 only from the second day.
    assert.deepEqual(ids(secondly), [
      '2024-01-01T09:00:00',
      '2024-01-02T10:05:00',
      '2024-01-02T10:05:14',
      '2024-01-02T10:05:21',
    ])
  })

  it('BYWEEKNO counts weeks across the year boundary, negative too', () => {
    const first = take({
      ...base,
      start: '2024-12-30T09:00:00',
      recurrenceRule: { frequency: 'yearly', count: 6, byWeekNo: [1], byDay: [{ day: 'mo' }, { day: 'fr' }] },
    })
    assert.deepEqual(ids(first), [
      '2024-12-30T09:00:00',
      '2025-01-03T09:00:00',
      '2025-12-29T09:00:00',
      '2026-01-02T09:00:00',
      '2027-01-04T09:00:00',
      '2027-01-08T09:00:00',
    ])
    const last = take({
      ...base,
      start: '2020-12-28T09:00:00',
      recurrenceRule: { frequency: 'yearly', count: 3, byWeekNo: [-1], byDay: [{ day: 'mo' }] },
    })
    assert.deepEqual(ids(last), ['2020-12-28T09:00:00', '2021-12-27T09:00:00', '2022-12-26T09:00:00'])
  })

  it('DTSTART is always the first instance, even off the rule; an UNTIL before it leaves only DTSTART', () => {
    const off = take({ ...base, recurrenceRule: { frequency: 'monthly', count: 2, byMonthDay: [15] } })
    assert.deepEqual(ids(off), ['2024-01-01T09:00:00', '2024-01-15T09:00:00'])
    const before = take({ ...base, recurrenceRule: { frequency: 'daily', until: '2023-01-01T00:00:00' } })
    assert.deepEqual(ids(before), ['2024-01-01T09:00:00'])
    const one = take({ ...base, recurrenceRule: { frequency: 'daily', count: 1 } })
    assert.deepEqual(ids(one), ['2024-01-01T09:00:00'])
    const never = take({ ...base, recurrenceRule: { frequency: 'yearly', byMonth: ['2'], byMonthDay: [30] } })
    assert.deepEqual(ids(never), ['2024-01-01T09:00:00'])
    const unknown = take({ ...base, recurrenceRule: { frequency: 'fortnightly' as 'daily' } })
    assert.deepEqual(ids(unknown), ['2024-01-01T09:00:00'])
  })
})

describe('laziness and limits', () => {
  it('merges many overrides with the rule instances in linear time, in order', () => {
    const first = Date.UTC(2024, 0, 1, 9)
    const expand = (n: number) => {
      const overrides: Record<string, { title: string }> = {}
      for (let i = n - 1; i >= 0; i--) overrides[iso(first + i * HOUR + HOUR / 2).slice(0, 19)] = { title: `o${i}` }
      const event: JSCalendarEvent = { ...base, recurrenceRule: { frequency: 'daily' }, recurrenceOverrides: overrides }
      const range = { start: first, end: first + n * HOUR }
      return [...recurrenceExpander.expand(event, range, { floatingTimeZone: 'Etc/UTC', limit: 100_000 })]
    }
    assertLinear(expand, 10_000, 'overrides are not inserted one by one into a sorted list')
    const all = expand(240)
    assert.equal(all.length, 240 + 10)
    assert.ok(all.every((x, i) => i === 0 || (all[i - 1] as (typeof all)[number]).utcStart <= x.utcStart))
  })

  it('yields lazily: an unbounded secondly rule gives its first instances at once', () => {
    const event: JSCalendarEvent = { ...base, recurrenceRule: { frequency: 'secondly' } }
    assert.equal(take(event, 3).length, 3)
  })

  it('jumps to the range without COUNT, so a 1900 minutely rule expands 2024 cheaply', () => {
    const event: JSCalendarEvent = {
      ...base,
      start: '1900-01-01T00:00:00',
      duration: 'PT0S',
      recurrenceRule: { frequency: 'minutely', interval: 7 },
    }
    const range = { start: Date.UTC(2024, 5, 1), end: Date.UTC(2024, 5, 1, 1) }
    const got = take(event, 100, range)
    assert.ok(got.length >= 8 && got.length <= 9)
    for (const i of got) assert.equal((i.utcStart - Date.UTC(1900, 0, 1)) % (7 * 60_000), 0)
    for (const freq of ['yearly', 'monthly', 'weekly', 'daily', 'hourly', 'secondly'] as const) {
      const e: JSCalendarEvent = { ...base, start: '1900-01-01T00:00:00', recurrenceRule: { frequency: freq } }
      assert.ok(take(e, 1, range).length <= 1)
    }
  })

  it('throws GW_LIMIT past the instance limit and past the work limit', () => {
    const event: JSCalendarEvent = { ...base, recurrenceRule: { frequency: 'hourly' } }
    const run = (limit: number, expander = recurrenceExpander) => [
      ...expander.expand(
        event,
        { start: Date.UTC(2024, 0, 1), end: Date.UTC(2024, 0, 2) },
        { floatingTimeZone: 'Etc/UTC', limit },
      ),
    ]
    assert.equal(run(15).length, 15)
    assert.throws(() => run(14), limitError)
    assert.throws(() => run(100, createRecurrenceExpander({ maxWork: 10 })), limitError)
    const counted: JSCalendarEvent = {
      ...base,
      start: '1900-01-01T00:00:00',
      recurrenceRule: { frequency: 'minutely', count: 1e9 },
    }
    assert.throws(() => take(counted, 1, { start: Date.UTC(2024, 0, 1), end: Date.UTC(2024, 0, 2) }), limitError)
  })

  it('stops at the year 9999', () => {
    const event: JSCalendarEvent = { ...base, start: '9998-01-01T00:00:00', recurrenceRule: { frequency: 'yearly' } }
    assert.deepEqual(ids(take(event, 5, { start: 0, end: 8.64e15 })), ['9998-01-01T00:00:00', '9999-01-01T00:00:00'])
    const hourly: JSCalendarEvent = { ...base, start: '9999-12-31T22:00:00', recurrenceRule: { frequency: 'hourly' } }
    assert.equal(take(hourly, 5, { start: 0, end: 8.64e15 }).length, 2)
  })
})

describe('the index with the expander (09 §4)', () => {
  const window = { start: Date.UTC(2024, 0, 1), end: Date.UTC(2026, 0, 1) }
  const parse = (b: Uint8Array) => groupwareParser.parseObject('calendar', b, 'x.ics', { window })

  it('indexes every instance in the window and gives COUNT rules an end', () => {
    const p = parse(
      ical('BEGIN:VEVENT', 'UID:w', 'DTSTART:20240101T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY', 'END:VEVENT'),
    )
    assert.equal(p.index.instances.length, 105)
    assert.equal(p.index.end, null)
    const c = parse(
      ical(
        'BEGIN:VEVENT',
        'UID:c',
        'DTSTART:20240101T090000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;COUNT=3',
        'END:VEVENT',
      ),
    )
    assert.equal(c.index.end, Date.UTC(2024, 0, 3, 10))
    // A COUNT too large to walk to its end leaves the end open.
    const big = parse(
      ical('BEGIN:VEVENT', 'UID:b', 'DTSTART:20240101T090000Z', 'RRULE:FREQ=DAILY;COUNT=200000', 'END:VEVENT'),
    )
    assert.equal(big.index.instances.length, 731)
    assert.equal(big.index.end, null)
    assert.throws(
      () => parse(ical('BEGIN:VEVENT', 'UID:s', 'DTSTART:20240101T090000Z', 'RRULE:FREQ=MINUTELY', 'END:VEVENT')),
      limitError,
    )
  })

  it('expands recurring VTODOs: DTSTART with DUE, DUE alone, DTSTART alone, overrides', () => {
    const todo = (...lines: string[]) =>
      parse(ical('BEGIN:VTODO', 'UID:t', 'DTSTAMP:20240101T000000Z', ...lines, 'END:VTODO')).index.instances.map(
        (i) => `${i.recurrenceId} ${iso(i.start)}/${iso(i.end)}`,
      )
    assert.deepEqual(todo('DTSTART:20240101T090000Z', 'DUE:20240101T110000Z', 'RRULE:FREQ=DAILY;COUNT=2'), [
      '2024-01-01T09:00:00 2024-01-01T09:00:00Z/2024-01-01T11:00:00Z',
      '2024-01-02T09:00:00 2024-01-02T09:00:00Z/2024-01-02T11:00:00Z',
    ])
    assert.deepEqual(todo('DUE:20240101T170000Z', 'RRULE:FREQ=WEEKLY;COUNT=2'), [
      '2024-01-01T17:00:00 2024-01-01T17:00:00Z/2024-01-01T17:00:00Z',
      '2024-01-08T17:00:00 2024-01-08T17:00:00Z/2024-01-08T17:00:00Z',
    ])
    assert.deepEqual(todo('DTSTART;VALUE=DATE:20240101', 'RRULE:FREQ=MONTHLY;COUNT=2'), [
      '2024-01-01T00:00:00 2024-01-01T00:00:00Z/2024-01-01T00:00:00Z',
      '2024-02-01T00:00:00 2024-02-01T00:00:00Z/2024-02-01T00:00:00Z',
    ])
    assert.deepEqual(todo('DTSTART:20240101T090000Z', 'DURATION:PT30M', 'RRULE:FREQ=DAILY;COUNT=2'), [
      '2024-01-01T09:00:00 2024-01-01T09:00:00Z/2024-01-01T09:30:00Z',
      '2024-01-02T09:00:00 2024-01-02T09:00:00Z/2024-01-02T09:30:00Z',
    ])
    const withOverride = parse(
      ical(
        'BEGIN:VTODO',
        'UID:o',
        'DTSTART:20240101T090000Z',
        'RRULE:FREQ=DAILY;COUNT=2',
        'END:VTODO',
        'BEGIN:VTODO',
        'UID:o',
        'RECURRENCE-ID:20240102T090000Z',
        'DTSTART:20240102T120000Z',
        'END:VTODO',
      ),
    ).index.instances
    assert.deepEqual(
      withOverride.map((i) => [i.recurrenceId, iso(i.start), i.overridden]),
      [
        ['2024-01-01T09:00:00', '2024-01-01T09:00:00Z', false],
        ['2024-01-02T09:00:00', '2024-01-02T12:00:00Z', true],
      ],
    )
  })

  it('fromJSCalendar tells an RDATE from a rule instance through the expander', () => {
    const event: JSCalendarEvent = {
      ...base,
      timeZone: NY,
      recurrenceRule: { frequency: 'daily', count: 3 },
      recurrenceOverrides: { '2024-01-02T09:00:00': { title: 'changed' }, '2024-02-01T09:00:00': {} },
    }
    const out = icalendarCodec.fromJSCalendar([event])
    const vevents = out[2].filter((c) => c[0] === 'vevent')
    assert.equal(vevents.length, 2)
    const rdates = vevents[0]?.[1].filter((p) => p[0] === 'rdate') ?? []
    assert.deepEqual(
      rdates.map((p) => p[3]),
      ['2024-02-01T09:00:00'],
    )
  })

  it('a floating event indexes in UTC and stays floating', () => {
    const p = parse(ical('BEGIN:VEVENT', 'UID:f', 'DTSTART:20240101T090000', 'RRULE:FREQ=DAILY;COUNT=2', 'END:VEVENT'))
    assert.equal(p.index.floating, true)
    assert.deepEqual(
      p.index.instances.map((i) => iso(i.start)),
      ['2024-01-01T09:00:00Z', '2024-01-02T09:00:00Z'],
    )
  })
})
