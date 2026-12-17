import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Busy, freeSlots, isOffered } from '../../src/booking/availability.ts'
import { type BookingRules, PAGE_DEFAULTS } from '../../src/booking/model.ts'

const H = 3_600_000
const M = 60_000
const utc = (s: string) => Date.parse(s)
const iso = (t: number) => new Date(t).toISOString().slice(0, 16)
const rules = (o: Partial<BookingRules>): BookingRules => ({ ...PAGE_DEFAULTS, minNotice: 0, ...o })
const starts = (
  r: BookingRules,
  now: number,
  busy: Parameters<typeof freeSlots>[2] = [],
  range?: { start: number; end: number },
) => freeSlots(r, now, busy, range).map((s) => iso(s.start))

describe('booking availability', () => {
  it('offers the weekly hours in the page zone, several ranges a day, slot by slot', () => {
    const r = rules({
      timeZone: 'America/New_York',
      duration: 60,
      slotStep: 60,
      hours: {
        mo: [
          { start: '13:00', end: '15:30' },
          { start: '09:00', end: '11:00' },
        ],
      },
      maxDaysAhead: 2,
    })
    // Sunday 1 March 2026, noon UTC: only Monday is a working day in the next two days
    assert.deepEqual(starts(r, utc('2026-03-01T12:00:00Z')), [
      '2026-03-02T14:00',
      '2026-03-02T15:00',
      '2026-03-02T18:00',
      '2026-03-02T19:00',
    ])
    const s = freeSlots(r, utc('2026-03-01T12:00:00Z'), [])[0]
    assert.equal(s?.end, utc('2026-03-02T15:00:00Z'))
  })

  it('keeps wall-clock hours across a DST change and steps in slotStep', () => {
    const r = rules({
      timeZone: 'America/New_York',
      duration: 30,
      slotStep: 15,
      hours: { mo: [{ start: '09:00', end: '10:00' }] },
      maxDaysAhead: 9,
    })
    const got = starts(r, utc('2026-03-01T12:00:00Z'))
    // EST before 8 March, EDT after: 09:00 local is 14:00Z, then 13:00Z
    assert.deepEqual(got, [
      '2026-03-02T14:00',
      '2026-03-02T14:15',
      '2026-03-02T14:30',
      '2026-03-09T13:00',
      '2026-03-09T13:15',
      '2026-03-09T13:30',
    ])
  })

  it('skips wall times in a spring-forward gap and offers a repeated hour once', () => {
    const r = rules({
      timeZone: 'Europe/Berlin',
      duration: 30,
      slotStep: 30,
      hours: { su: [{ start: '01:00', end: '04:00' }] },
      maxDaysAhead: 7,
    })
    // 29 March 2026: 02:00 CET becomes 03:00 CEST
    assert.deepEqual(starts(r, utc('2026-03-28T00:00:00Z')), [
      '2026-03-29T00:00',
      '2026-03-29T00:30',
      '2026-03-29T01:00',
      '2026-03-29T01:30',
    ])
    // 25 October 2026: 03:00 CEST becomes 02:00 CET; 02:00 to 03:00 happens twice and is offered at its first time
    const fall = rules({ ...r, duration: 60, slotStep: 60 })
    assert.deepEqual(starts(fall, utc('2026-10-24T00:00:00Z')), [
      '2026-10-24T23:00',
      '2026-10-25T00:00',
      '2026-10-25T02:00',
    ])
  })

  it('drops slots that overlap busy time, keeping the buffers free', () => {
    const r = rules({
      timeZone: 'Etc/UTC',
      duration: 30,
      slotStep: 30,
      hours: { mo: [{ start: '09:00', end: '12:00' }] },
      maxDaysAhead: 1,
      bufferAfter: 30,
    })
    const now = utc('2026-03-02T00:00:00Z')
    // a meeting 10:00-10:30: a slot keeps 30 minutes after it free
    const busy = [{ start: utc('2026-03-02T10:00:00Z'), end: utc('2026-03-02T10:30:00Z') }]
    assert.deepEqual(starts(r, now, busy), [
      '2026-03-02T09:00',
      '2026-03-02T10:30',
      '2026-03-02T11:00',
      '2026-03-02T11:30',
    ])
    // a booking of the page keeps its own 30 minutes after it
    const booked = [{ ...(busy[0] as Busy), booking: true }]
    assert.deepEqual(starts(r, now, booked), ['2026-03-02T09:00', '2026-03-02T11:00', '2026-03-02T11:30'])
    // and a slot needs 15 minutes free before it
    assert.deepEqual(starts(rules({ ...r, bufferBefore: 15, bufferAfter: 0 }), now, busy), [
      '2026-03-02T09:00',
      '2026-03-02T09:30',
      '2026-03-02T11:00',
      '2026-03-02T11:30',
    ])
  })

  it('starts after the minimum notice and stops at the horizon', () => {
    const r = rules({
      timeZone: 'Etc/UTC',
      duration: 60,
      slotStep: 60,
      hours: Object.fromEntries(
        ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'].map((d) => [d, [{ start: '09:00', end: '12:00' }]]),
      ),
      minNotice: 240,
      maxDaysAhead: 1,
    })
    // 07:30 + 4 h = 11:30: today only the 11:00 slot is too early too; tomorrow up to 07:30 + 24 h
    assert.deepEqual(starts(r, utc('2026-03-02T07:30:00Z')), [])
    assert.deepEqual(starts(r, utc('2026-03-02T04:30:00Z')), [
      '2026-03-02T09:00',
      '2026-03-02T10:00',
      '2026-03-02T11:00',
    ])
    assert.deepEqual(starts(rules({ ...r, minNotice: 0 }), utc('2026-03-02T10:30:00Z')), [
      '2026-03-02T11:00',
      '2026-03-03T09:00',
      '2026-03-03T10:00',
    ])
  })

  it('caps the bookings a day, counted in the page zone', () => {
    const r = rules({
      timeZone: 'Pacific/Auckland',
      duration: 60,
      slotStep: 60,
      hours: { tu: [{ start: '09:00', end: '12:00' }], we: [{ start: '09:00', end: '11:00' }] },
      maxDaysAhead: 5,
      maxPerDay: 1,
    })
    const now = utc('2026-03-01T00:00:00Z')
    // Tuesday 3 March 09:00 NZDT is Monday 20:00Z: a booking that day closes it, Wednesday stays open
    const booked = [{ start: utc('2026-03-02T20:00:00Z'), end: utc('2026-03-02T21:00:00Z'), booking: true }]
    assert.deepEqual(starts(r, now, booked), ['2026-03-03T20:00', '2026-03-03T21:00'])
    // other busy time does not count against the cap
    assert.equal(starts(r, now, [{ ...booked[0], booking: false } as never]).length, 4)
  })

  it('answers whether one start is offered, and narrows to a range', () => {
    const r = rules({
      timeZone: 'Etc/UTC',
      duration: 30,
      slotStep: 30,
      hours: {
        mo: [
          { start: '09:00', end: '10:00' },
          { start: '09:30', end: '11:00' },
        ],
      },
      maxDaysAhead: 1,
    })
    const now = utc('2026-03-02T00:00:00Z')
    // overlapping ranges offer each start once
    assert.equal(starts(r, now).length, 4)
    assert.deepEqual(starts(r, now, [], { start: utc('2026-03-02T09:30:00Z'), end: utc('2026-03-02T10:30:00Z') }), [
      '2026-03-02T09:30',
      '2026-03-02T10:00',
    ])
    assert.equal(isOffered(r, now, [], utc('2026-03-02T10:00:00Z')), true)
    assert.equal(isOffered(r, now, [], utc('2026-03-02T10:10:00Z')), false)
    assert.equal(
      isOffered(
        r,
        now,
        [{ start: utc('2026-03-02T10:00:00Z'), end: utc('2026-03-02T10:00:00Z') + M }],
        utc('2026-03-02T10:00:00Z'),
      ),
      false,
    )
    assert.equal(isOffered(r, now + 48 * H, [], utc('2026-03-02T10:00:00Z')), false)
  })
})
