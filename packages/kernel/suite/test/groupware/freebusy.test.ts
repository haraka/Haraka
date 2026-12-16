import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  alarmReach,
  alarmTriggers,
  busyInstances,
  fbTypeOf,
  FREEBUSY_MAX_INSTANCES,
  GroupwareError,
  groupwareParser,
  indexWindow,
  instancesOf,
  overlaps,
  recurrenceExpander,
  zoneOffset,
} from '#groupware'
import { ical, vevent } from './support/codec.ts'

const T0 = Date.UTC(2026, 0, 1)
const utc = (s: string) => Date.parse(s)
const day = (s: string) => ({ start: utc(`${s}T00:00:00Z`), end: utc(`${s}T00:00:00Z`) + 86400_000 })
const parse = (bytes: Uint8Array) =>
  groupwareParser.parseObject('calendar', bytes, 'x.ics', { window: indexWindow(T0) })
const weekly = (...lines: string[]) =>
  parse(vevent('DTSTART:20260302T090000Z', 'DTEND:20260302T100000Z', 'RRULE:FREQ=WEEKLY', ...lines))
const spans = (
  parsed: ReturnType<typeof parse>,
  range: { start: number; end: number },
  zone: string | null,
  expander: Parameters<typeof busyInstances>[3],
  limit = 100,
) => [...busyInstances(parsed, range, zone, expander, limit)].map((i) => [i.start, i.end, i.freeBusy])

describe('free-busy and alarm helpers', () => {
  it('reads RFC 4791 §9.9 overlap and zone offsets', () => {
    assert.equal(overlaps(5, 5, 5, 10), true)
    assert.equal(overlaps(5, 5, 6, 10), false)
    assert.equal(overlaps(0, 10, 5, 6), true)
    assert.equal(overlaps(0, 5, 5, 6), false)
    assert.equal(zoneOffset(null, 0), 0)
    assert.equal(zoneOffset('Europe/Berlin', utc('2026-07-01T00:00:00Z')), 2 * 3600_000)
    assert.equal(zoneOffset('America/New_York', utc('2026-01-15T00:00:00Z')), -5 * 3600_000)
  })

  it('maps an instance to its FBTYPE', () => {
    assert.equal(fbTypeOf({ status: 'cancelled' } as never), null)
    assert.equal(fbTypeOf({ freeBusyStatus: 'free' } as never), null)
    assert.equal(fbTypeOf({ status: 'tentative' } as never), 'BUSY-TENTATIVE')
    assert.equal(fbTypeOf({} as never), 'BUSY')
  })

  it('busy instances come from the index inside the window and from the expander outside it', () => {
    const floating = parse(vevent('DTSTART:20260302T090000', 'DTEND:20260302T100000'))
    assert.deepEqual(spans(floating, day('2026-03-02'), 'Europe/Berlin', recurrenceExpander), [
      [utc('2026-03-02T08:00:00Z'), utc('2026-03-02T09:00:00Z'), 'BUSY'],
    ])
    assert.deepEqual(spans(weekly(), day('2031-03-03'), null, recurrenceExpander), [
      [utc('2031-03-03T09:00:00Z'), utc('2031-03-03T10:00:00Z'), 'BUSY'],
    ])
    assert.deepEqual(spans(weekly('STATUS:TENTATIVE'), day('2031-03-03'), null, recurrenceExpander), [
      [utc('2031-03-03T09:00:00Z'), utc('2031-03-03T10:00:00Z'), 'BUSY-TENTATIVE'],
    ])
    assert.deepEqual(spans(weekly('STATUS:CANCELLED'), day('2031-03-03'), null, recurrenceExpander), [])
    assert.deepEqual(spans(weekly('TRANSP:TRANSPARENT'), day('2031-03-03'), null, recurrenceExpander), [])
    // without an expander the index answers as it is, inside the window or out
    assert.deepEqual(spans(weekly(), day('2026-03-02'), null, undefined), [
      [utc('2026-03-02T09:00:00Z'), utc('2026-03-02T10:00:00Z'), 'BUSY'],
    ])
    assert.deepEqual(spans(weekly(), day('2031-03-03'), null, undefined), [])
    const todo = parse(ical('BEGIN:VTODO', 'UID:t', 'DTSTAMP:20260101T000000Z', 'DUE:20260310T170000Z', 'END:VTODO'))
    assert.deepEqual(spans(todo, day('2026-03-10'), null, recurrenceExpander), [])
  })

  it('expands at most the limit and over open ranges', () => {
    const counted = parse(vevent('DTSTART:20260302T090000Z', 'DTEND:20260302T100000Z', 'RRULE:FREQ=DAILY;COUNT=3'))
    assert.equal(
      [
        ...instancesOf(
          counted,
          { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY },
          null,
          recurrenceExpander,
          10,
        ),
      ].length,
      3,
    )
    assert.throws(
      () => [...instancesOf(counted, { start: 0, end: FAR_END }, null, recurrenceExpander, 2)],
      (e: unknown) => e instanceof GroupwareError && e.code === 'GW_LIMIT',
    )
    assert.throws(
      () =>
        spans(
          weekly(),
          { start: utc('2031-03-01T00:00:00Z'), end: utc('2031-04-01T00:00:00Z') },
          null,
          recurrenceExpander,
          1,
        ),
      (e: unknown) => e instanceof GroupwareError && e.code === 'GW_LIMIT',
    )
    assert.equal(FREEBUSY_MAX_INSTANCES, 10_000)
  })

  it('builds only the repeats of a VALARM that fall in the window, and counts them against the cap', () => {
    const master = weekly(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:x',
      'TRIGGER:-PT10S',
      'REPEAT:1000',
      'DURATION:PT1S',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:x',
      'TRIGGER;VALUE=DATE-TIME:20200101T000000Z',
      'END:VALARM',
    ).ical[2][0]
    assert.ok(master)
    const start = utc('2026-03-02T09:00:00Z')
    const inst = { start, end: start + 3600_000, recurrenceId: null }
    const at = (window: { start: number; end: number }, max?: number) =>
      alarmTriggers(master, inst, max, true, window).map((a) => (a.at - start) / 1000)
    assert.deepEqual(at({ start: start - 3000, end: start + 2000 }), [-3, -2, -1, 0, 1])
    assert.deepEqual(at({ start: start + 2_000_000, end: start + 3_000_000 }), [])
    assert.equal(alarmTriggers(master, inst).length, 1002)
    assert.throws(
      () => at({ start: start - 3000, end: start + 2000 }, 4),
      (e: unknown) => e instanceof GroupwareError && e.code === 'GW_LIMIT',
    )
  })

  it('computes VALARM triggers and how far they reach', () => {
    const parsed = weekly(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:x',
      'TRIGGER:-PT15M',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:EMAIL',
      'TRIGGER;RELATED=END:PT10M',
      'REPEAT:2',
      'DURATION:PT5M',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:AUDIO',
      'TRIGGER;VALUE=DATE-TIME:20260301T070000Z',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:PROCEDURE',
      'END:VALARM',
      'BEGIN:VALARM',
      'TRIGGER:P1W',
      'END:VALARM',
    )
    const master = parsed.ical[2][0]
    assert.ok(master)
    const inst = { start: utc('2026-03-02T09:00:00Z'), end: utc('2026-03-02T10:00:00Z'), recurrenceId: null }
    const at = alarmTriggers(master, inst)
    assert.deepEqual(
      at.map((a) => [a.at, a.action, a.recurrenceId]),
      [
        [utc('2026-03-02T08:45:00Z'), 'display', null],
        [utc('2026-03-02T10:10:00Z'), 'email', null],
        [utc('2026-03-02T10:15:00Z'), 'email', null],
        [utc('2026-03-02T10:20:00Z'), 'email', null],
        [utc('2026-03-01T07:00:00Z'), 'audio', null],
        [utc('2026-03-09T09:00:00Z'), 'display', null],
      ],
    )
    assert.equal(alarmReach(parsed.ical), 7 * 86400_000)
    assert.equal(alarmReach(weekly('BEGIN:VALARM', 'TRIGGER;VALUE=DATE-TIME:20260301T070000Z', 'END:VALARM').ical), 0)
    assert.equal(alarmReach(parse(vevent('DTSTART:20260302T090000Z')).ical), 0)
  })
})
const FAR_END = Date.UTC(2100, 0, 1)
