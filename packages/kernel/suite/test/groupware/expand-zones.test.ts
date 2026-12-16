import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  GroupwareError,
  groupwareParser,
  icalendarCodec,
  intlTimeZones,
  type JCalComponent,
  type JSCalendarEvent,
  vtimezoneZone,
  withVTimezones,
} from '../../src/groupware/index.ts'
import { ical } from './support/codec.ts'
import { iso, spans, take } from './support/expand.ts'

/** RFC 5545 §3.6.5, the first example (every New York rule since 1967) under a TZID no IANA zone has. */
const RFC_NEW_YORK = [
  'BEGIN:VTIMEZONE',
  'TZID:RFC-New-York',
  'LAST-MODIFIED:20050809T050000Z',
  'BEGIN:DAYLIGHT',
  'DTSTART:19670430T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=-1SU;UNTIL=19730429T070000Z',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'DTSTART:19671029T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU;UNTIL=20061029T060000Z',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'TZNAME:EST',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:19740106T020000',
  'RDATE:19750223T020000',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'END:DAYLIGHT',
  'BEGIN:DAYLIGHT',
  'DTSTART:19760425T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=-1SU;UNTIL=19860427T070000Z',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'END:DAYLIGHT',
  'BEGIN:DAYLIGHT',
  'DTSTART:19870405T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU;UNTIL=20060402T070000Z',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'END:DAYLIGHT',
  'BEGIN:DAYLIGHT',
  'DTSTART:20070311T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'DTSTART:20071104T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'TZNAME:EST',
  'END:STANDARD',
  'END:VTIMEZONE',
]

const vtimezoneOf = (lines: readonly string[]): JCalComponent =>
  icalendarCodec.parse(ical(...lines))[2][0] as JCalComponent

const HOUR = 3600_000

describe('DST goldens (RFC 5545 §3.3.5: a gap moves forward, an overlap takes the first)', () => {
  const daily = (start: string, timeZone: string, count = 4, duration = 'PT1H') =>
    spans(
      take({ '@type': 'Event', uid: 'd', start, timeZone, duration, recurrenceRule: { frequency: 'daily', count } }),
    )

  it('America/New_York: the March gap, the November overlap, wall-clock days', () => {
    assert.deepEqual(daily('2024-03-09T02:30:00', 'America/New_York', 3), [
      '2024-03-09T02:30:00 2024-03-09T07:30:00Z/2024-03-09T08:30:00Z',
      '2024-03-10T02:30:00 2024-03-10T07:30:00Z/2024-03-10T08:30:00Z',
      '2024-03-11T02:30:00 2024-03-11T06:30:00Z/2024-03-11T07:30:00Z',
    ])
    assert.deepEqual(daily('2024-11-02T01:30:00', 'America/New_York', 3), [
      '2024-11-02T01:30:00 2024-11-02T05:30:00Z/2024-11-02T06:30:00Z',
      '2024-11-03T01:30:00 2024-11-03T05:30:00Z/2024-11-03T06:30:00Z',
      '2024-11-04T01:30:00 2024-11-04T06:30:00Z/2024-11-04T07:30:00Z',
    ])
    // P1D is a nominal day (23 hours here); PT24H is exact (RFC 5545 §3.3.6).
    assert.deepEqual(daily('2024-03-09T12:00:00', 'America/New_York', 1, 'P1D'), [
      '2024-03-09T12:00:00 2024-03-09T17:00:00Z/2024-03-10T16:00:00Z',
    ])
    assert.deepEqual(daily('2024-03-09T12:00:00', 'America/New_York', 1, 'PT24H'), [
      '2024-03-09T12:00:00 2024-03-09T17:00:00Z/2024-03-10T17:00:00Z',
    ])
  })

  it('Europe/London: the gap at 01:00 and the overlap at 01:00–02:00', () => {
    assert.deepEqual(daily('2024-03-30T01:30:00', 'Europe/London', 3), [
      '2024-03-30T01:30:00 2024-03-30T01:30:00Z/2024-03-30T02:30:00Z',
      '2024-03-31T01:30:00 2024-03-31T01:30:00Z/2024-03-31T02:30:00Z',
      '2024-04-01T01:30:00 2024-04-01T00:30:00Z/2024-04-01T01:30:00Z',
    ])
    assert.deepEqual(daily('2024-10-26T01:30:00', 'Europe/London', 3), [
      '2024-10-26T01:30:00 2024-10-26T00:30:00Z/2024-10-26T01:30:00Z',
      '2024-10-27T01:30:00 2024-10-27T00:30:00Z/2024-10-27T01:30:00Z',
      '2024-10-28T01:30:00 2024-10-28T01:30:00Z/2024-10-28T02:30:00Z',
    ])
  })

  it('Australia/Lord_Howe: a 30-minute gap and overlap', () => {
    assert.deepEqual(daily('2024-10-05T02:15:00', 'Australia/Lord_Howe', 3, 'PT15M'), [
      '2024-10-05T02:15:00 2024-10-04T15:45:00Z/2024-10-04T16:00:00Z',
      '2024-10-06T02:15:00 2024-10-05T15:45:00Z/2024-10-05T16:00:00Z',
      '2024-10-07T02:15:00 2024-10-06T15:15:00Z/2024-10-06T15:30:00Z',
    ])
    assert.deepEqual(daily('2024-04-06T01:45:00', 'Australia/Lord_Howe', 3, 'PT15M'), [
      '2024-04-06T01:45:00 2024-04-05T14:45:00Z/2024-04-05T15:00:00Z',
      '2024-04-07T01:45:00 2024-04-06T14:45:00Z/2024-04-06T15:00:00Z',
      '2024-04-08T01:45:00 2024-04-07T15:15:00Z/2024-04-07T15:30:00Z',
    ])
  })

  it('Pacific/Apia: 2011-12-30 does not exist, so its instance moves a day forward onto the next one', () => {
    assert.deepEqual(daily('2011-12-28T09:00:00', 'Pacific/Apia', 5), [
      '2011-12-28T09:00:00 2011-12-28T19:00:00Z/2011-12-28T20:00:00Z',
      '2011-12-29T09:00:00 2011-12-29T19:00:00Z/2011-12-29T20:00:00Z',
      '2011-12-30T09:00:00 2011-12-30T19:00:00Z/2011-12-30T20:00:00Z',
      '2011-12-31T09:00:00 2011-12-30T19:00:00Z/2011-12-30T20:00:00Z',
      '2012-01-01T09:00:00 2011-12-31T19:00:00Z/2011-12-31T20:00:00Z',
    ])
  })

  it('America/Sao_Paulo: the 2018 midnight gap, then no DST after 2019', () => {
    assert.deepEqual(daily('2018-11-03T00:30:00', 'America/Sao_Paulo', 2), [
      '2018-11-03T00:30:00 2018-11-03T03:30:00Z/2018-11-03T04:30:00Z',
      '2018-11-04T00:30:00 2018-11-04T03:30:00Z/2018-11-04T04:30:00Z',
    ])
    const weekly = take({
      '@type': 'Event',
      uid: 'w',
      start: '2018-10-01T09:00:00',
      timeZone: 'America/Sao_Paulo',
      recurrenceRule: { frequency: 'monthly', until: '2020-12-31T00:00:00' },
    })
    const hours = weekly.map((i) => new Date(i.utcStart).getUTCHours())
    // UTC-2 from 4 November 2018 to 16 February 2019, UTC-3 otherwise; no DST from 2019.
    assert.deepEqual(hours, [12, 12, 11, 11, 11, ...Array(22).fill(12)])
  })

  it('floating and all-day events follow the floating time zone', () => {
    const allDay = {
      '@type': 'Event' as const,
      uid: 'a',
      start: '2024-03-09T00:00:00',
      showWithoutTime: true,
      duration: 'P1D',
      recurrenceRule: { frequency: 'daily' as const, count: 2 },
    }
    assert.deepEqual(spans(take(allDay, 5, undefined, 'America/New_York')), [
      '2024-03-09T00:00:00 2024-03-09T05:00:00Z/2024-03-10T05:00:00Z',
      '2024-03-10T00:00:00 2024-03-10T05:00:00Z/2024-03-11T04:00:00Z',
    ])
    assert.deepEqual(spans(take(allDay)), [
      '2024-03-09T00:00:00 2024-03-09T00:00:00Z/2024-03-10T00:00:00Z',
      '2024-03-10T00:00:00 2024-03-10T00:00:00Z/2024-03-11T00:00:00Z',
    ])
    // An unknown floating zone falls back to UTC.
    assert.deepEqual(spans(take(allDay, 1, undefined, 'Not/AZone')), [
      '2024-03-09T00:00:00 2024-03-09T00:00:00Z/2024-03-10T00:00:00Z',
    ])
  })
})

describe('VTIMEZONE evaluation (RFC 5545 §3.6.5, RFC 7809)', () => {
  it('the RFC New York definition gives the IANA offsets from 1967 to 2040', () => {
    const zone = vtimezoneZone(vtimezoneOf(RFC_NEW_YORK))
    assert.ok(zone)
    for (let t = Date.UTC(1967, 5, 1); t < Date.UTC(2040, 0, 1); t += 7 * HOUR + 1234_000)
      assert.equal(zone.toLocal(t) - t, intlTimeZones.offset('America/New_York', t), iso(t))
    // Before the first onset: its TZOFFSETFROM.
    assert.equal(zone.toLocal(Date.UTC(1960, 0, 1)) - Date.UTC(1960, 0, 1), -5 * HOUR)
    // A far-future query extends the onsets on demand.
    assert.equal(zone.toLocal(Date.UTC(2300, 6, 1)) - Date.UTC(2300, 6, 1), -4 * HOUR)
  })

  it('wall times through a VTIMEZONE follow the gap and overlap rules', () => {
    const zone = vtimezoneZone(vtimezoneOf(RFC_NEW_YORK)) as NonNullable<ReturnType<typeof vtimezoneZone>>
    const wall = (s: string) => Date.parse(`${s}Z`)
    for (const s of ['2024-03-10T02:30:00', '2024-11-03T01:30:00', '2024-07-01T12:00:00', '1975-02-23T02:30:00'])
      assert.equal(zone.toUtc(wall(s)), intlTimeZones.toUtc('America/New_York', s), s)
  })

  it('ignores unusable observances and reads RDATE periods, UTC RDATEs and offsets with seconds', () => {
    assert.equal(vtimezoneZone(vtimezoneOf(['BEGIN:VTIMEZONE', 'TZID:x', 'END:VTIMEZONE'])), null)
    const odd = vtimezoneOf([
      'BEGIN:VTIMEZONE',
      'TZID:Odd',
      'BEGIN:STANDARD',
      'DTSTART:19000101T000000',
      'TZOFFSETFROM:+001730',
      'TZOFFSETTO:+0100',
      'RDATE;VALUE=PERIOD:19500101T000000/PT1H',
      'RDATE:19600101T000000Z',
      'RRULE:FREQ=YEARLY;RSCALE=HEBREW',
      'END:STANDARD',
      'BEGIN:DAYLIGHT',
      'DTSTART;VALUE=TEXT:bad',
      'TZOFFSETFROM:+0100',
      'TZOFFSETTO:+0200',
      'END:DAYLIGHT',
      'BEGIN:DAYLIGHT',
      'TZOFFSETFROM:+0100',
      'TZOFFSETTO:+0200',
      'END:DAYLIGHT',
      'BEGIN:X-OTHER',
      'END:X-OTHER',
      'END:VTIMEZONE',
    ])
    const zone = vtimezoneZone(odd) as NonNullable<ReturnType<typeof vtimezoneZone>>
    const t = Date.UTC(1899, 0, 1)
    assert.equal(zone.toLocal(t) - t, (17 * 60 + 30) * 1000)
    assert.equal(zone.toLocal(Date.UTC(2000, 0, 1)) - Date.UTC(2000, 0, 1), HOUR)
  })

  it('refuses a VTIMEZONE whose rules make more onsets than a zone needs', () => {
    const secondly = [
      'BEGIN:DAYLIGHT',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0100',
      'TZOFFSETTO:+0200',
      'RRULE:FREQ=SECONDLY',
      'END:DAYLIGHT',
    ]
    const vtz = ['BEGIN:VTIMEZONE', 'TZID:Busy', ...secondly, ...secondly, 'END:VTIMEZONE']
    const zone = vtimezoneZone(vtimezoneOf(vtz)) as NonNullable<ReturnType<typeof vtimezoneZone>>
    const timezone = (e: unknown) => e instanceof GroupwareError && e.reason === 'timezone'
    assert.throws(() => zone.toLocal(Date.UTC(2024, 0, 1)), timezone)
    const b = ical(
      'METHOD:REQUEST',
      ...vtz,
      'BEGIN:VEVENT',
      'UID:b',
      'DTSTAMP:20240101T000000Z',
      'DTSTART;TZID=Busy:20240101T000000',
      'END:VEVENT',
    )
    assert.throws(() => groupwareParser.parseItip(b, { window: { start: 0, end: Date.UTC(2030, 0, 1) } }), timezone)
  })

  it('reads a VTIMEZONE without a usable observance once per object', () => {
    let walks = 0
    const observances = new Proxy(
      vtimezoneOf(['BEGIN:VTIMEZONE', 'TZID:x', 'BEGIN:STANDARD', 'END:STANDARD', 'END:VTIMEZONE'])[2],
      {
        get(target, key, receiver) {
          if (key === Symbol.iterator) walks++
          return Reflect.get(target, key, receiver)
        },
      },
    )
    const zones = withVTimezones(
      ['vcalendar', [], [['vtimezone', [['tzid', {}, 'text', 'Junk']], observances]]],
      intlTimeZones,
    )
    for (let i = 0; i < 5; i++) assert.equal(zones.offset('Junk', 0), null)
    assert.equal(walks, 1)
  })

  it('counts onsets, rule work and VTIMEZONEs of one object together', () => {
    const timezone = (e: unknown) => e instanceof GroupwareError && e.reason === 'timezone'
    const zoneLines = (tzid: string, rrule: string, observances = 1) => [
      'BEGIN:VTIMEZONE',
      `TZID:${tzid}`,
      ...Array.from({ length: observances }, () => [
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0100',
        `RRULE:${rrule}`,
        'END:STANDARD',
      ]).flat(),
      'END:VTIMEZONE',
    ]
    const uses = (tzids: readonly string[]) =>
      tzids.flatMap((tzid, i) => [
        'BEGIN:VEVENT',
        'UID:z',
        'DTSTAMP:20240101T000000Z',
        `RECURRENCE-ID:202401${String(i + 1).padStart(2, '0')}T000000Z`,
        `DTSTART;TZID=${tzid}:20240101T000000`,
        'END:VEVENT',
      ])
    const window = { start: 0, end: Date.UTC(2030, 0, 1) }
    // each zone stays under the cap of one VTIMEZONE; together they pass it
    const zones = ['A', 'B', 'C']
    const onsets = ical(
      'METHOD:REQUEST',
      ...zones.flatMap((z) => zoneLines(z, 'FREQ=SECONDLY;COUNT=40000')),
      ...uses(zones),
    )
    assert.throws(() => groupwareParser.parseItip(onsets, { window }), timezone)
    const many = Array.from({ length: 101 }, (_, i) => `Z${i}`)
    const count = ical('METHOD:REQUEST', ...many.flatMap((z) => zoneLines(z, 'FREQ=YEARLY')), ...uses(['Z0']))
    assert.throws(() => groupwareParser.parseItip(count, { window }), timezone)
    // leap days: each observance walks about 740 000 days up to the year 4000, under the work of one rule
    const leap = withVTimezones(
      ['vcalendar', [], [vtimezoneOf(zoneLines('Leap', 'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29', 16))]],
      intlTimeZones,
    )
    assert.throws(() => leap.offset('Leap', Date.UTC(3950, 0, 1)), timezone)
  })

  it('an event in a custom zone expands through its own VTIMEZONE, also without the codec wrapper', () => {
    const b = ical(
      ...RFC_NEW_YORK,
      'BEGIN:VEVENT',
      'UID:c',
      'DTSTAMP:20240101T000000Z',
      'DTSTART;TZID=RFC-New-York:20240308T093000',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;UNTIL=20240311T140000Z',
      'RDATE;TZID=RFC-New-York;VALUE=PERIOD:20240320T120000/PT2H',
      'END:VEVENT',
    )
    const event = icalendarCodec.toJSCalendar(icalendarCodec.parse(b)).events[0] as JSCalendarEvent
    assert.equal(event.timeZone, 'RFC-New-York')
    assert.equal(event.recurrenceRule?.until, '2024-03-11T10:00:00')
    const expected = [
      '2024-03-08T09:30:00 2024-03-08T14:30:00Z/2024-03-08T15:30:00Z',
      '2024-03-09T09:30:00 2024-03-09T14:30:00Z/2024-03-09T15:30:00Z',
      '2024-03-10T09:30:00 2024-03-10T13:30:00Z/2024-03-10T14:30:00Z',
      '2024-03-11T09:30:00 2024-03-11T13:30:00Z/2024-03-11T14:30:00Z',
      '2024-03-20T12:00:00 2024-03-20T16:00:00Z/2024-03-20T18:00:00Z',
    ]
    assert.deepEqual(spans(take(event)), expected)
    const p = groupwareParser.parseObject('calendar', b, 'c.ics', {
      window: { start: Date.UTC(2024, 0, 1), end: Date.UTC(2025, 0, 1) },
    })
    assert.equal(p.index.floating, false)
    assert.deepEqual(
      p.index.instances.map((i) => `${i.recurrenceId} ${iso(i.start)}/${iso(i.end)}`),
      expected,
    )
    // An unknown zone without a VTIMEZONE reads as floating.
    const { iCalendar: _i, ...bare } = event
    assert.equal(take(bare)[0]?.utcStart, Date.UTC(2024, 2, 8, 9, 30))
  })

  it('withVTimezones leaves zones the object does not define, or defines without observances, to the base source', () => {
    const jcal = icalendarCodec.parse(ical(...RFC_NEW_YORK))
    const zones = withVTimezones(jcal, intlTimeZones)
    assert.equal(zones.offset('Europe/Paris', 0), 3600_000)
    assert.equal(zones.offset('Nowhere', 0), null)
    assert.equal(zones.toUtc('Europe/Paris', '2024-01-01T00:00:00'), Date.UTC(2023, 11, 31, 23))
    assert.equal(zones.toUtc('RFC-New-York', '2024-01-01T00:00:00'), Date.UTC(2024, 0, 1, 5))
    assert.equal(zones.toUtc('RFC-New-York', 'garbage'), null)
    assert.equal(zones.offset('RFC-New-York', Date.UTC(2024, 6, 1)), -4 * HOUR)
    const plain = icalendarCodec.parse(ical('BEGIN:VTIMEZONE', 'TZID:Europe/Paris', 'END:VTIMEZONE'))
    assert.equal(withVTimezones(plain, intlTimeZones).offset('Europe/Paris', 0), 3600_000)
    const empty = withVTimezones(
      icalendarCodec.parse(ical('BEGIN:VTIMEZONE', 'TZID:Empty', 'END:VTIMEZONE')),
      intlTimeZones,
    )
    assert.equal(empty.offset('Empty', 0), null)
    assert.equal(empty.toUtc('Empty', '2024-01-01T00:00:00'), null)
  })

  it("withVTimezones lets the object's own definition win over an IANA name (RFC 7809 §3)", () => {
    // Brazil/East as a 2007 client wrote it: daylight saving from October, which IANA dropped in 2019
    const brazil = icalendarCodec.parse(
      ical(
        'BEGIN:VTIMEZONE',
        'TZID:Brazil/East',
        'BEGIN:STANDARD',
        'TZOFFSETFROM:-0200',
        'TZOFFSETTO:-0300',
        'DTSTART:20080217T000000',
        'RRULE:FREQ=YEARLY;BYMONTH=2;BYDAY=3SU',
        'END:STANDARD',
        'BEGIN:DAYLIGHT',
        'TZOFFSETFROM:-0300',
        'TZOFFSETTO:-0200',
        'DTSTART:20071014T000000',
        'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=2SU',
        'END:DAYLIGHT',
        'END:VTIMEZONE',
      ),
    )
    const zones = withVTimezones(brazil, intlTimeZones)
    assert.equal(intlTimeZones.toUtc('America/Sao_Paulo', '2026-12-11T12:00:00'), Date.UTC(2026, 11, 11, 15))
    assert.equal(zones.toUtc('Brazil/East', '2026-12-11T12:00:00'), Date.UTC(2026, 11, 11, 14))
    assert.equal(zones.toUtc('America/Sao_Paulo', '2026-12-11T12:00:00'), Date.UTC(2026, 11, 11, 14))
    assert.equal(zones.offset('Europe/Paris', 0), 3600_000)
  })
})
