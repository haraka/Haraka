import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import icalGenerator from 'ical-generator'
import ical from 'node-ical'
import type { JSCalendarEvent } from '@haraka/groupware'
import { fromJSCalendar, intlTimeZones, parseICalendar, serializeICalendar, toJSCalendar } from '@haraka/groupware'
import { dec, enc } from './support/codec.ts'

/**
 * Black-box oracles (09 §5): node-ical (Apache-2.0) reads what we write, and we read what ical-generator (MIT) writes.
 * Both are devDependencies only.
 */
const zones = ['Europe/Berlin', 'America/New_York', 'Asia/Kolkata', 'Australia/Sydney', 'Etc/UTC', undefined] as const
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
// Daytime hours: DST transitions fall between 00:00 and 03:00 in these zones, where readers may resolve gaps differently.
const local = fc
  .record({
    y: fc.integer({ min: 2000, max: 2035 }),
    m: fc.integer({ min: 1, max: 12 }),
    d: fc.integer({ min: 1, max: 28 }),
    h: fc.integer({ min: 8, max: 20 }),
    mi: fc.integer({ min: 0, max: 59 }),
  })
  .map(({ y, m, d, h, mi }) => `${y}-${pad(m)}-${pad(d)}T${pad(h)}:${pad(mi)}:00`)
const units = ['a', 'Z', ' ', ',', ';', '\\', ':', 'é', '€', '😀', '\n']
const text = fc.string({ unit: fc.constantFrom(...units, '"'), minLength: 1, maxLength: 120 })
// node-ical strips double quotes from property values.
const textWithoutQuotes = fc.string({ unit: fc.constantFrom(...units), minLength: 1, maxLength: 120 })

const utcOf = (start: string, tz: string | undefined) =>
  tz === undefined || tz === 'Etc/UTC' ? Date.parse(`${start}Z`) : (intlTimeZones.toUtc(tz, start) as number)

describe('node-ical reads what fromJSCalendar writes', () => {
  it('agrees on start, end, summary and the rule', () => {
    fc.assert(
      fc.property(
        local,
        fc.constantFrom(...zones),
        fc.integer({ min: 1, max: 600 }),
        textWithoutQuotes,
        fc.option(fc.integer({ min: 1, max: 9 })),
        (start, timeZone, minutes, title, count) => {
          const ev = {
            '@type': 'Event',
            uid: 'p1',
            updated: '2024-01-01T00:00:00Z',
            start,
            ...(timeZone ? { timeZone } : {}),
            duration: `PT${minutes}M`,
            title,
            ...(count ? { recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily', count } } : {}),
          } as JSCalendarEvent
          const parsed = ical.sync.parseICS(dec(serializeICalendar(fromJSCalendar([ev]))))
          const got = parsed.p1 as unknown as {
            start: Date
            end: Date
            summary: string
            rrule?: { toString(): string }
          }
          const at = utcOf(start, timeZone)
          // node-ical reads floating times in the host zone; compare the wall clock for them.
          const shown =
            timeZone === undefined
              ? Date.parse(
                  `${got.start.getFullYear()}-${pad(got.start.getMonth() + 1)}-${pad(got.start.getDate())}T${pad(got.start.getHours())}:${pad(got.start.getMinutes())}:00Z`,
                )
              : got.start.getTime()
          assert.equal(shown, at)
          assert.equal(got.end.getTime() - got.start.getTime(), minutes * 60_000)
          assert.equal(got.summary, title.replace(/\r\n?/g, '\n'))
          if (count) assert.match(got.rrule?.toString() ?? '', new RegExp(`FREQ=DAILY;COUNT=${count}`))
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe('we read what ical-generator writes', () => {
  it('agrees on the event fields', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2035, 0, 1) }),
        fc.integer({ min: 1, max: 600 }),
        text,
        text,
        fc.integer({ min: 1, max: 120 }),
        (t, minutes, summary, description, alarm) => {
          const start = new Date(Math.floor(t / 60_000) * 60_000)
          const cal = icalGenerator({ name: 'oracle' })
          cal.createEvent({
            id: 'g1',
            start,
            end: new Date(start.getTime() + minutes * 60_000),
            summary,
            description,
            location: 'Room 1',
            organizer: { name: 'Ann', email: 'ann@example.org' },
            attendees: [{ email: 'bob@example.org', name: 'Bob', rsvp: true }],
            alarms: [{ type: 'display' as never, trigger: alarm * 60 }],
          })
          const [ev] = toJSCalendar(parseICalendar(enc(cal.toString()))).events
          assert.ok(ev)
          assert.equal(ev.uid, 'g1')
          assert.equal(`${ev.start}Z`, start.toISOString().replace('.000Z', 'Z'))
          assert.equal(ev.timeZone, 'Etc/UTC')
          assert.equal(
            ev.duration,
            `PT${minutes >= 60 ? `${Math.floor(minutes / 60)}H` : ''}${minutes % 60 ? `${minutes % 60}M` : ''}`,
          )
          assert.equal(ev.title, summary.replace(/\r\n?/g, '\n'))
          assert.equal(ev.description, description.replace(/\r\n?/g, '\n'))
          assert.deepEqual(
            Object.values(ev.locations ?? {}).map((l) => l.name),
            ['Room 1'],
          )
          assert.equal(ev.organizerCalendarAddress, 'mailto:ann@example.org')
          const bob = Object.values(ev.participants ?? {}).find(
            (p) => p.calendarAddress?.toLowerCase() === 'mailto:bob@example.org',
          )
          assert.equal(bob?.name, 'Bob')
          assert.equal(bob?.expectReply, true)
          assert.deepEqual(
            Object.values(ev.alerts ?? {}).map((a) => [a.action, (a.trigger as { offset: string }).offset]),
            [['display', `-PT${alarm >= 60 ? `${Math.floor(alarm / 60)}H` : ''}${alarm % 60 ? `${alarm % 60}M` : ''}`]],
          )
        },
      ),
      { numRuns: 200 },
    )
  })
})
