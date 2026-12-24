import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createInProcessNotifier, createGroupwareService, createMemoryGroupwareDriver } from '#store'
import { groupwareParser, indexWindow, recurrenceExpander } from '#groupware'
import { BOOKING_PROPERTY, bookingLanguage, pageOf, scanCalendars, visitorOf } from '../../src/booking/calendar.ts'
import { invalidPageProperties, isSlug, minuteOfDay, PAGE_DEFAULTS } from '../../src/booking/model.ts'
import { toPage } from '../../src/booking/pages.ts'
import { checkedMeeting, guestVideoUrl, httpUrl, videoOf, withGuestVideoLinks } from '../../src/booking/video.ts'
import { VideoPages } from '../../src/booking/video-pages.ts'
import { createMemoryKv } from 'haraka/ban'
import { joinPaths } from 'haraka/core'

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
    for (const language of ['', 'en', 'fr-CA']) assert.deepEqual(bad({ language }), [], language)
    for (const language of ['fr', 'fr-ca', 'en-GB', 'de', null, 5])
      assert.deepEqual(bad({ language }), ['language'], String(language))
    assert.deepEqual(toPage({ id: 'x', slug: 'ok-page', title: 'T' }).language, '')
    assert.equal(bookingLanguage({ [BOOKING_PROPERTY]: { page: 'p', language: 'fr-CA' } } as never), 'fr-CA')
    assert.equal(bookingLanguage({ [BOOKING_PROPERTY]: { page: 'p' } } as never), null)
    assert.equal(bookingLanguage({ [BOOKING_PROPERTY]: { page: 'p', language: 'xx' } } as never), null)
    assert.equal(bookingLanguage({} as never), null)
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

describe('the video call of a booking', () => {
  const booking = {
    id: 'r'.repeat(22),
    slug: 'alice-intro',
    token: 't'.repeat(44),
    title: 'Intro call',
    start: 0,
    end: 1_800_000,
    timeZone: 'Etc/UTC',
  }

  it('is the host link of the event, from which the guest link is derived', () => {
    const host = 'https://mail.example/book/alice-intro/h/tok'
    assert.equal(videoOf({ virtualLocations: { video: { '@type': 'VirtualLocation', uri: host } } } as never), host)
    assert.equal(videoOf({ virtualLocations: { video: { '@type': 'VirtualLocation' } } } as never), null)
    assert.equal(videoOf({} as never), null)
    assert.equal(guestVideoUrl(host), 'https://mail.example/book/alice-intro/j/tok')
    // anything else is nobody's to join
    for (const other of ['https://mail.example/book/a/b/t', '//mail.example/book/a/h/t', 'javascript:alert(1)', ''])
      assert.equal(guestVideoUrl(other), null, other)
  })

  it('has the host link of each booking swapped for its guest link in what goes to a guest', () => {
    const host = 'https://mail.example/book/alice-intro/h/tok'
    const guest = 'https://mail.example/book/alice-intro/j/tok'
    const ical = [
      'vcalendar',
      [['version', {}, 'text', '2.0']],
      [
        [
          'vevent',
          [
            ['description', {}, 'text', `Video call: ${host}\n\nCancel: https://mail.example/book/alice-intro/b/tok`],
            ['conference', { feature: ['VIDEO'] }, 'uri', host],
            ['conference', {}, 'uri', 'https://meet.example/alice'],
            ['categories', {}, 'text', 'a', ['b', host]],
          ],
          [],
        ],
      ],
    ] as never
    const out = JSON.stringify(withGuestVideoLinks(ical))
    assert.ok(!out.includes('/h/'), out)
    assert.equal(out.split(guest).length, 4)
    assert.ok(out.includes('https://meet.example/alice'))
    assert.ok(out.includes('"feature":["VIDEO"]'))
    // nothing to swap: the same object
    const plain = [
      'vcalendar',
      [],
      [['vevent', [['conference', {}, 'uri', 'https://meet.example/alice']], []]],
    ] as never
    assert.equal(withGuestVideoLinks(plain), plain)
  })

  it('takes only the two join paths of its booking', () => {
    const meeting = joinPaths(booking.slug, booking.token)
    assert.deepEqual(checkedMeeting(booking, meeting), meeting)
    for (const bad of [
      { hostPath: 'https://evil.example/h', guestPath: meeting.guestPath },
      { hostPath: meeting.hostPath, guestPath: '//evil.example/j' },
      { hostPath: '/book/alice-intro/h/other', guestPath: meeting.guestPath },
      { hostPath: '/book/../alice-intro/h/t', guestPath: meeting.guestPath },
    ])
      assert.throws(() => checkedMeeting(booking, bad), { code: 'unavailable' })
    // a query string is still the same route
    assert.equal(
      checkedMeeting(booking, { ...meeting, guestPath: `${meeting.guestPath}?x=1` }).guestPath,
      `${meeting.guestPath}?x=1`,
    )
  })

  it('is joined only through an absolute http(s) URL', () => {
    assert.equal(httpUrl('https://meet.example/room'), true)
    assert.equal(httpUrl('http://meet.example/room'), true)
    for (const bad of [
      'meet.example/room',
      'javascript:alert(1)',
      'https://meet.example/a b',
      'https://meet.example/\r\nX: y',
      '',
      7,
      null,
    ])
      assert.equal(httpUrl(bad), false, String(bad))
  })

  it('is counted for the operator only while it is on, from an index that forgets a stale page', async () => {
    const kv = createMemoryKv({ now: () => 0, monotonic: () => 0 })
    const pages = new VideoPages(() => kv)
    assert.deepEqual(await pages.list(), [])
    await pages.set({ account: 'a', page: 'b1', slug: 'one', video: true })
    await pages.set({ account: 'a', page: 'b2', slug: 'two', video: true })
    assert.deepEqual(await pages.list(), [
      { account: 'a', page: 'b1', slug: 'one' },
      { account: 'a', page: 'b2', slug: 'two' },
    ])
    await pages.set({ account: 'a', page: 'b1', slug: 'one', video: false })
    assert.deepEqual(await pages.list(), [{ account: 'a', page: 'b2', slug: 'two' }])
    // an index nobody can read counts nothing
    await kv.set('booking:video-pages', '{', { keep: true })
    assert.deepEqual(await pages.list(), [])
    await kv.set('booking:video-pages', '{"account":"a"}', { keep: true })
    assert.deepEqual(await pages.list(), [])
    // without the key-value service there is nothing to count and nothing to keep
    const none = new VideoPages(() => undefined)
    assert.deepEqual(await none.list(), [])
    await none.set({ account: 'a', page: 'b3', slug: 'three', video: true })
    assert.deepEqual(await none.list(), [])
    kv.close()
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
