import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  calendarIndex,
  createICalendarCodec,
  icalendarCodec,
  type JSCalendarEvent,
  type PatchObject,
  vtimezoneZone,
} from '../../src/groupware/index.ts'
import { parseLocal } from '../../src/groupware/expand/calendar.ts'
import { ical } from './support/codec.ts'
import { ids, take } from './support/expand.ts'

const base = { '@type': 'Event' as const, uid: 'u', start: '2024-01-01T09:00:00', duration: 'PT1H' }
const window = { start: Date.UTC(2024, 0, 1), end: Date.UTC(2025, 0, 1) }

describe('expansion edges', () => {
  it('instance events drop the series parts of the conversion property and keep the rest', () => {
    const event: JSCalendarEvent = {
      ...base,
      recurrenceRule: { frequency: 'daily', count: 2 },
      iCalendar: {
        name: 'vevent',
        properties: [
          ['rrule', {}, 'recur', { freq: 'MONTHLY', count: 3, byday: ['MO', '1TU'], wkst: 'SU' }],
          ['x-kept', {}, 'text', 'yes'],
        ],
        convertedProperties: { title: { name: 'summary' }, recurrenceRule: { name: 'rrule' } },
      },
    }
    const got = take(event)
    assert.deepEqual(ids(got), ['2024-01-01T09:00:00', '2024-01-02T09:00:00', '2024-01-08T09:00:00'])
    assert.deepEqual(got[1]?.event.iCalendar, {
      name: 'vevent',
      properties: [['x-kept', {}, 'text', 'yes']],
      convertedProperties: { title: { name: 'summary' } },
    })
    const onlyRule: JSCalendarEvent = {
      ...base,
      recurrenceRule: { frequency: 'daily', count: 1 },
      iCalendar: { name: 'vevent', properties: [['rrule', {}, 'text', 'FREQ=DAILY']] },
    }
    assert.equal(take(onlyRule)[0]?.event.iCalendar, undefined)
  })

  it('the latest THISANDFUTURE override before an instance wins; one without a start shifts nothing', () => {
    const range = (title: string, start?: string): PatchObject => ({
      title,
      ...(start ? { start } : {}),
      'iCalendar/convertedProperties/recurrenceId': { name: 'recurrence-id', parameters: { range: 'THISANDFUTURE' } },
    })
    const event: JSCalendarEvent = {
      ...base,
      title: 'a',
      iCalendar: { name: 'vevent', convertedProperties: {} },
      recurrenceRule: { frequency: 'daily', count: 5 },
      recurrenceOverrides: {
        '2024-01-04T09:00:00': range('c'),
        '2024-01-02T09:00:00': range('b', '2024-01-02T10:00:00'),
      },
    }
    assert.deepEqual(
      take(event).map((i) => `${i.event.title} ${new Date(i.utcStart).getUTCHours()}`),
      ['a 9', 'b 10', 'b 10', 'c 9', 'c 9'],
    )
  })

  it('SKIP sorts several moved days; local times read DATE values', () => {
    const event: JSCalendarEvent = {
      ...base,
      start: '2024-02-01T09:00:00',
      recurrenceRule: { frequency: 'monthly', count: 4, rscale: 'gregorian', skip: 'backward', byMonthDay: [31, 1] },
    }
    assert.deepEqual(ids(take(event)), [
      '2024-02-01T09:00:00',
      '2024-02-29T09:00:00',
      '2024-03-01T09:00:00',
      '2024-03-31T09:00:00',
    ])
    assert.equal(parseLocal('2024-03-01'), Date.UTC(2024, 2, 1))
    assert.ok(Number.isNaN(parseLocal('March')))
  })

  it('VTIMEZONEs without a TZID or an offset are ignored', () => {
    const jcal = icalendarCodec.parse(
      ical(
        'BEGIN:VTIMEZONE',
        'TZID:Half',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0100',
        'END:STANDARD',
        'END:VTIMEZONE',
        'BEGIN:VTIMEZONE',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0100',
        'END:STANDARD',
        'END:VTIMEZONE',
      ),
    )
    assert.equal(vtimezoneZone(jcal[2][0] as never), null)
    const event: JSCalendarEvent = {
      ...base,
      timeZone: '',
      iCalendar: { name: 'vevent', components: [jcal[2][1] as never] },
    }
    assert.equal(take(event)[0]?.utcStart, Date.UTC(2024, 0, 1, 9))
  })

  it('a recurring VTODO in a custom zone; calendarIndex without a zone source; the codec without an expander', () => {
    const b = ical(
      'BEGIN:VTIMEZONE',
      'TZID:Plus Two',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0200',
      'TZOFFSETTO:+0200',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VTODO',
      'UID:t',
      'DTSTART;TZID=Plus Two:20240101T090000',
      'RRULE:FREQ=DAILY;COUNT=2',
      'END:VTODO',
    )
    const ix = icalendarCodec.index(icalendarCodec.parse(b), { window })
    assert.deepEqual(
      ix.instances.map((i) => i.start),
      [Date.UTC(2024, 0, 1, 7), Date.UTC(2024, 0, 2, 7)],
    )
    const direct = calendarIndex(
      icalendarCodec.parse(ical('BEGIN:VEVENT', 'UID:d', 'DTSTART:20240101T090000Z', 'END:VEVENT')),
      {
        window,
      },
    )
    assert.equal(direct.start, Date.UTC(2024, 0, 1, 9))
    const bare = createICalendarCodec({ expander: null })
    const event: JSCalendarEvent = {
      ...base,
      recurrenceRule: { frequency: 'daily' },
      recurrenceOverrides: { '2024-01-02T09:00:00': { title: 'x' } },
    }
    assert.equal(bare.fromJSCalendar([event])[2].filter((c) => c[0] === 'vevent').length, 2)
  })
})
