import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import ical from 'node-ical'
import rrulePkg from 'rrule'
import type { ExpandedInstance, JSCalendarEvent, Span } from '../../src/groupware/index.ts'
import { recurrenceExpander } from '../../src/groupware/index.ts'
import { eventOf } from './support/expand.ts'
import { horizonMs, ruleCase, startMs } from './support/rule-arb.ts'

const { RRule } = rrulePkg
const N = 30

const expand = (event: JSCalendarEvent, range: Span, max = Number.POSITIVE_INFINITY, floatingTimeZone = 'Etc/UTC') => {
  const out: ExpandedInstance[] = []
  if (max <= 0) return out
  for (const i of recurrenceExpander.expand(event, range, { floatingTimeZone, limit: 1e6 })) {
    out.push(i)
    if (out.length >= max) break
  }
  return out
}

describe('expansion properties (09 §5 oracles)', () => {
  it('agrees with rrule (BSD-3) on the rules it gets right', () => {
    // rrule mishandles BYSETPOS (unsorted sets, filtered days), MINUTELY with BYHOUR, and never returns from a
    // rule no instance meets; the dateutil differential (test/oracle) covers those.
    const cases = ruleCase({ frequencies: ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY'] })
    fc.assert(
      fc.property(cases, (c) => {
        const start = startMs(c.start)
        const end = start + horizonMs(c.rule)
        const theirs: number[] = RRule.fromString(`DTSTART:${c.start}Z\nRRULE:${c.rule}`)
          .between(new Date(start), new Date(end), true, (_d: Date, i: number) => i < 3 * N)
          .map((d: Date) => d.getTime())
          .filter((t: number, i: number, all: number[]) => i === 0 || t !== all[i - 1])
          .slice(0, N)
        const ours = expand(eventOf(`DTSTART:${c.start}`, `RRULE:${c.rule}`), { start, end: end + 1 }, N + 1).map(
          (i) => i.utcStart,
        )
        // rrule leaves out a DTSTART the rule does not generate; RFC 5545 and JSCalendar count it.
        if (ours[0] === start && theirs[0] !== start) ours.shift()
        assert.deepEqual(ours.slice(0, theirs.length), theirs)
        if (theirs.length < N) assert.equal(ours.length, theirs.length)
      }),
      { numRuns: 300, seed: 5 },
    )
  })

  const zones = [
    'America/New_York',
    'Europe/London',
    'Australia/Lord_Howe',
    'Pacific/Apia',
    'America/Sao_Paulo',
    'Asia/Kolkata',
  ]
  it('agrees with node-ical on zoned series with EXDATEs across DST changes', () => {
    const zoned = fc.record({
      zone: fc.constantFrom(...zones),
      rule: fc.constantFrom(
        'FREQ=DAILY',
        'FREQ=WEEKLY;BYDAY=MO,TH',
        'FREQ=MONTHLY;BYDAY=-1SU',
        'FREQ=DAILY;INTERVAL=3',
        'FREQ=MONTHLY;BYMONTHDAY=1,15',
      ),
      y: fc.integer({ min: 2009, max: 2026 }),
      mo: fc.integer({ min: 1, max: 12 }),
      d: fc.integer({ min: 1, max: 28 }),
      h: fc.integer({ min: 0, max: 23 }),
      mi: fc.constantFrom(0, 30),
      skip: fc.uniqueArray(fc.integer({ min: 1, max: 12 }), { maxLength: 3 }),
    })
    fc.assert(
      fc.property(zoned, (z) => {
        const pad = (n: number) => String(n).padStart(2, '0')
        const seed = `${z.y}${pad(z.mo)}${pad(z.d)}T${pad(z.h)}${pad(z.mi)}00`
        // node-ical leaves out a DTSTART the rule does not generate: start on the first one it does.
        const synced = expand(
          eventOf(`DTSTART;TZID=${z.zone}:${seed}`, `RRULE:${z.rule}`),
          { start: 0, end: 8.64e15 },
          2,
        )
        const dt = String(synced[1]?.recurrenceId).replaceAll('-', '').replaceAll(':', '')
        const rule = `${z.rule};COUNT=14`
        const first = expand(eventOf(`DTSTART;TZID=${z.zone}:${dt}`, `RRULE:${rule}`), { start: 0, end: 8.64e15 })
        const exdates = z.skip.map((k) => first[k]?.recurrenceId).filter((x) => x !== undefined && x !== null)
        const lines = [
          `DTSTART;TZID=${z.zone}:${dt}`,
          'DURATION:PT1H',
          `RRULE:${rule}`,
          ...exdates.map((x) => `EXDATE;TZID=${z.zone}:${String(x).replaceAll('-', '').replaceAll(':', '')}`),
        ]
        const ours = expand(eventOf(...lines), { start: 0, end: 8.64e15 }).map((i) => i.utcStart)
        const body = [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          'UID:x',
          'DTSTAMP:20240101T000000Z',
          ...lines,
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n')
        const event = Object.values(ical.sync.parseICS(body)).find((c) => c?.type === 'VEVENT')
        const theirs = ical
          .expandRecurringEvent(event as never, {
            from: new Date(Date.UTC(2000, 0, 1)),
            to: new Date(Date.UTC(2040, 0, 1)),
          })
          .map((i) => i.start.getTime())
        assert.deepEqual(ours, theirs)
      }),
      { numRuns: 150, seed: 9 },
    )
  })

  it('a sub-range gives exactly the instances of the whole range that overlap it (lazy, jumps ahead)', () => {
    const range = fc.record({ from: fc.integer({ min: 0, max: 3000 }), length: fc.integer({ min: 1, max: 600 }) })
    fc.assert(
      fc.property(
        ruleCase({ setPos: true, mixedDays: true }),
        range,
        fc.constantFrom('Etc/UTC', 'America/New_York'),
        (c, r, zone) => {
          const start = startMs(c.start)
          const unit = horizonMs(c.rule) / 3000
          const event = eventOf(`DTSTART;TZID=${zone}:${c.start}`, `RRULE:${c.rule}`, 'DURATION:PT2H')
          const whole = expand(event, { start: start - 86_400_000, end: start + 3600 * unit + 86_400_000 }, 2000)
          if (whole.length >= 2000) return
          const sub = { start: start + r.from * unit, end: start + (r.from + r.length) * unit }
          const expected = whole.filter((i) => i.utcStart < sub.end && i.utcEnd > sub.start)
          const got = expand(event, sub)
          assert.deepEqual(
            got.map((i) => [i.recurrenceId, i.utcStart]),
            expected.map((i) => [i.recurrenceId, i.utcStart]),
          )
          for (let k = 1; k < whole.length; k++)
            assert.ok((whole[k] as ExpandedInstance).utcStart >= (whole[k - 1] as ExpandedInstance).utcStart)
        },
      ),
      { numRuns: 300, seed: 3 },
    )
  })
})
