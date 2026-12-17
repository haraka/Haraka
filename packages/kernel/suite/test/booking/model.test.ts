import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createInProcessNotifier, createGroupwareService, createMemoryGroupwareDriver } from '#store'
import { groupwareParser, indexWindow, recurrenceExpander } from '#groupware'
import { pageOf, scanCalendars, visitorOf } from '../../src/booking/calendar.ts'
import { invalidPageProperties, isSlug, minuteOfDay, PAGE_DEFAULTS } from '../../src/booking/model.ts'
import { toPage } from '../../src/booking/pages.ts'

describe('booking page model', () => {
  it('takes slugs of lower-case letters, digits and inner hyphens', () => {
    for (const s of ['abc', 'a-b-c', 'x9', 'room-12'.padEnd(64, 'z')].filter((s) => s.length >= 3))
      assert.equal(isSlug(s), true, s)
    for (const s of ['ab', '-abc', 'abc-', 'Abc', 'a_b', 'a b', 'ä-bc', 'x'.repeat(65), 7, null])
      assert.equal(isSlug(s), false, String(s))
  })

  it('reads HH:MM, 24:00 included', () => {
    assert.equal(minuteOfDay('00:00'), 0)
    assert.equal(minuteOfDay('09:30'), 570)
    assert.equal(minuteOfDay('24:00'), 1440)
    for (const t of ['24:01', '9:30', '09:60', '0930', '25:00', 'ab:cd', 930])
      assert.ok(Number.isNaN(minuteOfDay(t)), String(t))
  })

  it('names every unknown or invalid property', () => {
    const page = { ...PAGE_DEFAULTS, slug: 'ok-page', title: 'T' }
    assert.deepEqual(invalidPageProperties(page), [])
    assert.deepEqual(invalidPageProperties({ ...page, id: 'x' }), [])
    assert.deepEqual(invalidPageProperties({ ...page, colour: 'red' }), ['colour'])
    const bad = (o: Record<string, unknown>) => invalidPageProperties({ ...page, ...o })
    assert.deepEqual(bad({ title: '  ' }), ['title'])
    assert.deepEqual(bad({ duration: 4, slotStep: 1.5 }), ['duration', 'slotStep'])
    assert.deepEqual(bad({ timeZone: 'Mars/Olympus' }), ['timeZone'])
    assert.deepEqual(bad({ maxPerDay: 0 }), ['maxPerDay'])
    assert.deepEqual(bad({ calendarId: '' }), ['calendarId'])
    assert.deepEqual(bad({ notifyOwner: 'yes', enabled: 1 }), ['notifyOwner', 'enabled'])
    for (const hours of [
      null,
      [],
      { mo: 'all day' },
      { mo: [null] },
      { mo: [{ start: '10:00', end: '09:00' }] },
      { mo: [{ start: '09:00', end: '10:00', note: 'x' }] },
      { mo: Array.from({ length: 7 }, () => ({ start: '09:00', end: '10:00' })) },
    ])
      assert.deepEqual(bad({ hours }), ['hours'], JSON.stringify(hours))
    for (const busyCalendarIds of [{}, [], 'all', { a: false }, { '': true }])
      assert.deepEqual(bad({ busyCalendarIds }), ['busyCalendarIds'], JSON.stringify(busyCalendarIds))
    assert.deepEqual(bad({ busyCalendarIds: { a: true } }), [])
  })

  it('reads a stored page with the defaults of properties it predates', () => {
    assert.equal(toPage({ id: 'b1', slug: 'old', title: 'Old' }).bufferAfter, 0)
  })
})

describe('scanning the owner calendars', () => {
  const ics = (lines: string[]) =>
    new TextEncoder().encode(
      ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n'),
    )

  it('marks a runaway recurrence busy for the whole range, and skips tasks', async () => {
    const service = createGroupwareService({
      driver: createMemoryGroupwareDriver(),
      notifier: createInProcessNotifier(),
    })
    const store = await service.open('acc' as never)
    const calendar = (await store.collections('calendar')).find((c) => c.role === 'default')?.id as never
    const put = async (name: string, lines: string[]) => {
      const bytes = ics(lines)
      const opts = { window: indexWindow(Date.UTC(2026, 2, 1)) }
      await store.put(calendar, name, bytes, groupwareParser.parseObject('calendar', bytes, name, opts), {
        precondition: { type: 'absent' },
        contentType: 'text/calendar',
        origin: { via: 'jmap', session: null, principal: null },
      })
    }
    await put('busy.ics', [
      'BEGIN:VEVENT',
      'UID:busy',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260301T000000Z',
      'DURATION:PT1M',
      'RRULE:FREQ=MINUTELY;COUNT=10001',
      'END:VEVENT',
    ])
    await put('free.ics', [
      'BEGIN:VEVENT',
      'UID:free',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260310T090000Z',
      'DURATION:PT1H',
      'TRANSP:TRANSPARENT',
      'END:VEVENT',
    ])
    await put('task.ics', ['BEGIN:VTODO', 'UID:task', 'DTSTAMP:20260101T000000Z', 'DUE:20260302T000000Z', 'END:VTODO'])
    const range = { start: Date.UTC(2026, 2, 1), end: Date.UTC(2026, 2, 20) }
    const found = await scanCalendars(store, { range, ownerEmails: [], expander: recurrenceExpander })
    assert.deepEqual(
      found.map((i) => [i.uid, i.start, i.end, i.busy, i.page]),
      [
        ['busy', range.start, range.end, true, null],
        ['free', Date.UTC(2026, 2, 10, 9), Date.UTC(2026, 2, 10, 10), false, null],
      ],
    )
    assert.equal(visitorOf(found[0]?.event as never, []), null)
    assert.equal(pageOf({ 'harakamail.com:booking': 'b1' } as never), null)
    await store.close()
    await service.close()
  })
})
