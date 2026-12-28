import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger, joinPaths, type KeyValueStore, textSink, type VideoProvider } from 'haraka/core'
import { type GroupwareService, recurrenceExpander } from '#groupware'
import { BookingEngine, type BookingError } from '../../src/booking/engine.ts'
import { EventMeetings } from '../../src/booking/meetings.ts'
import { bookingHandler } from '../../src/booking/http.ts'
import { readPage } from '../../src/booking/pages.ts'
import { SlugRegistry } from '../../src/booking/registry.ts'
import { ALICE, BOB, type Harness, harness, type Json, only } from '../jmap/support.ts'

const USING = ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/booking']
const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
const NOW = Date.UTC(2026, 2, 2, 6, 0)
const A = ALICE.accountId
let withVideo = false
const at = (slug: string) => ({ domain: 'example.com', slug })
const domainOf = async () => 'example.com'

const provider: VideoProvider = {
  id: 'fake',
  meeting: async (b) => joinPaths(b.slug, b.token),
  join: async () => 'https://meet.example/room',
}
const meetings = new EventMeetings({
  groupware: {} as GroupwareService,
  key: new Uint8Array(32).fill(7),
  video: () => (withVideo ? provider : undefined),
  allowed: async () => true,
  owner: async () => ({}),
  now: () => NOW,
  log: createLogger({ sinks: [textSink(() => {})], level: 'warn' }, { scope: 'boot' }),
})

describe('BookingPage and Booking over JMAP', () => {
  let h: Harness
  let kv: ReturnType<typeof createMemoryKv>
  let live: KeyValueStore | undefined
  let refused = false
  let registry: SlugRegistry
  /** The first response's arguments; an error response's carry its `type`. */
  const one = async (name: string, args: Json, token?: string) =>
    (
      await h.call([[name, { accountId: token === 'bob-token' ? BOB.accountId : A, ...args }, 'c']], {
        using: USING,
        ...(token ? { token } : {}),
      })
    )[0][1]
  before(async () => {
    kv = createMemoryKv({ now: () => NOW, monotonic: () => 0 })
    live = kv
    let store: Harness['store'] | undefined
    registry = new SlugRegistry(
      () => live,
      async (ref, slug) => (await readPage(store as Harness['store'], ref.account as never, ref.page))?.slug === slug,
    )
    h = await harness({
      now: () => NOW,
      server: {
        schedule: async () => null,
        booking: { registry, allowed: async () => !refused, meetings },
      },
    })
    store = h.store
  })
  after(async () => {
    kv.close()
    await h.close()
  })

  it('advertises the capability with the pages address on the mail domain of the user', async () => {
    const res = await h.fetch('/jmap/session')
    const session = (await res.json()) as Json
    assert.match(session.capabilities['https://harakamail.com/jmap/booking'].url, /^http:\/\/example\.com:\d+\/book\/$/)
  })

  it('leaves booking out of the session of a domain that refuses pages, unless events keep video calls', async () => {
    const capabilities = async () => ((await (await h.fetch('/jmap/session')).json()) as Json).capabilities
    const key = 'https://harakamail.com/jmap/booking'
    refused = true
    try {
      assert.equal((await capabilities())[key], undefined)
      withVideo = true
      assert.equal((await capabilities())[key].pages, false)
      refused = false
      assert.equal((await capabilities())[key].pages, undefined)
    } finally {
      refused = false
      withVideo = false
    }
  })

  it('creates, renames, refuses and destroys pages, keeping addresses unique within the mail domain', async () => {
    const made = await one('BookingPage/set', { create: { a: { slug: 'alice-1', title: 'One' } } })
    const id = made.created.a.id
    // Bob cannot take Alice's slug
    await h.call([['Calendar/get', { accountId: BOB.accountId }, 'c']], { using: CALENDARS, token: 'bob-token' })
    const bob = await one('BookingPage/set', { create: { b: { slug: 'alice-1', title: 'Mine' } } }, 'bob-token')
    assert.deepEqual(bob.notCreated.b.properties, ['slug'])
    const renamed = await one('BookingPage/set', { update: { [id]: { slug: 'alice-2', duration: 45 } } })
    assert.deepEqual(renamed.updated, { [id]: null })
    await one('BookingPage/set', { update: { [id]: { maxPerDay: 3 } } })
    const cleared = await one('BookingPage/set', { update: { [id]: { maxPerDay: null, calendarId: null } } })
    assert.deepEqual(cleared.updated, { [id]: null })
    assert.equal((await one('BookingPage/get', { ids: [id] })).list[0].maxPerDay, null)
    // the old slug is free again
    const bob2 = await one('BookingPage/set', { create: { b: { slug: 'alice-1', title: 'Mine' } } }, 'bob-token')
    assert.ok(bob2.created.b.id)
    const clash = await one('BookingPage/set', { update: { [id]: { slug: 'alice-1' } } })
    assert.deepEqual(clash.notUpdated[id].properties, ['slug'])
    const bad = await one('BookingPage/set', {
      create: {
        x: { id: 'mine', slug: 'x-x-x', title: 't' },
        y: { slug: 'y-y-y', title: 't', busyCalendarIds: { nope: true } },
      },
      update: { [id]: { id: 'other' }, nope: { title: 'x' } },
      destroy: ['nope'],
    })
    assert.deepEqual(bad.notCreated.x.properties, ['id'])
    assert.deepEqual(bad.notCreated.y.properties, ['busyCalendarIds'])
    assert.deepEqual(bad.notUpdated[id].properties, ['id'])
    assert.equal(bad.notUpdated.nope.type, 'notFound')
    assert.equal(bad.notDestroyed.nope.type, 'notFound')
    const state = (await one('BookingPage/get', { ids: [id] })).state
    const gone = await one('BookingPage/set', { destroy: [id] })
    assert.deepEqual(gone.destroyed, [id])
    const changes = await one('BookingPage/changes', { sinceState: state })
    assert.deepEqual(changes.destroyed, [id])
    assert.equal((await one('BookingPage/changes', { sinceState: 'x' })).type, 'cannotCalculateChanges')
    // destroyed: the slug is free for anyone
    assert.ok(await registry.claim(at('alice-2'), { account: 'other', page: 'p' }))
  })

  it('mails the owner about bookings of a new page unless the page says otherwise', async () => {
    const made = await one('BookingPage/set', {
      create: { on: { slug: 'notice-on', title: 'On' }, off: { slug: 'notice-off', title: 'Off', notifyOwner: false } },
    })
    const list = (await one('BookingPage/get', { ids: [made.created.on.id, made.created.off.id] })).list as Json[]
    assert.deepEqual(list.map((p) => [p.slug, p.notifyOwner]).sort(), [
      ['notice-off', false],
      ['notice-on', true],
    ])
    await one('BookingPage/set', { destroy: [made.created.on.id, made.created.off.id] })
  })

  it('refuses pages where the domain does not allow them, and past the per-account cap', async () => {
    refused = true
    const off = await one('BookingPage/set', { create: { a: { slug: 'refused', title: 't' } } })
    assert.equal(off.notCreated.a.type, 'forbidden')
    refused = false
    const create = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`p${i}`, { slug: `many-${i}`, title: 't' }]),
    )
    const many = await one('BookingPage/set', { create })
    assert.equal(Object.values(many.notCreated as Json).filter((e) => (e as Json).type === 'overQuota').length, 1)
    const all = (await one('BookingPage/get', {})).list as Json[]
    await one('BookingPage/set', { destroy: all.map((p) => p.id) })
  })

  it('fills in a lost slug entry when its owner reads the pages, and needs the key-value service', async () => {
    const id = (await one('BookingPage/set', { create: { a: { slug: 'kept-slug', title: 't' } } })).created.a.id
    await kv.delete('booking:slug:example.com:kept-slug')
    assert.equal(await registry.lookup(at('kept-slug')), null)
    await one('BookingPage/get', {})
    assert.deepEqual(await registry.lookup(at('kept-slug')), { account: A, page: id })
    live = undefined
    assert.equal((await one('BookingPage/get', {})).type, 'serverUnavailable')
    assert.equal((await one('BookingPage/set', {})).type, 'serverUnavailable')
    await assert.rejects(registry.lookup(at('kept-slug')), /key-value service/)
    live = kv
    // a release by a page that does not hold the slug changes nothing
    await registry.release(at('kept-slug'), { account: A, page: 'other' })
    assert.deepEqual(await registry.lookup(at('kept-slug')), { account: A, page: id })
    await one('BookingPage/set', { destroy: [id] })
  })

  it('reads an entry that is no page reference as free', async () => {
    await kv.set('booking:slug:example.com:garbled', 'not json')
    await kv.set('booking:slug:example.com:wrong-shape', '[1]')
    assert.equal(await registry.lookup(at('garbled')), null)
    assert.equal(await registry.lookup(at('wrong-shape')), null)
    assert.equal(await registry.claim(at('garbled'), { account: A, page: 'p' }), true)
    await registry.release(at('garbled'), { account: A, page: 'p' })
  })

  describe('the engine on this server', () => {
    let engine: BookingEngine
    let calendar: string
    let failNext = false
    const mailed: string[] = []
    const who = { ip: '192.0.2.7', base: 'https://mail.example' }
    before(async () => {
      calendar = (only(await h.call([['Calendar/get', { accountId: A }, 'c']], { using: CALENDARS })) as Json).list[0]
        .id
      engine = new BookingEngine({
        store: h.store,
        groupware: h.groupware,
        expander: recurrenceExpander,
        registry,
        kv: () => live,
        owner: async (account) => (account === A ? ALICE : null),
        call: async (p, request, signal) => {
          if (failNext) {
            failNext = false
            return { methodResponses: [['error', { type: 'serverFail' }, 'b']], sessionState: '' }
          }
          return h.jmap.call(p, request, signal)
        },
        notification: async () => {
          throw new Error('notifications are down')
        },
        mail: async (to, message) => {
          mailed.push(`${to}\n${Buffer.from(message).toString()}`)
        },
        key: new Uint8Array(32),
        hostname: 'mail.example',
        limits: { perIp: 0, perPage: 0, openPerEmail: 0 },
        now: () => NOW,
        log: createLogger({ sinks: [] }, { scope: 'boot' }),
      })
      await one('BookingPage/set', {
        create: {
          p: {
            slug: 'engine-page',
            title: 'Größe',
            hours: { mo: [{ start: '09:00', end: '10:00' }] },
            timeZone: 'Etc/UTC',
            minNotice: 0,
            location: 'Room 4',
            notifyOwner: true,
            calendarId: calendar,
          },
        },
      })
    })

    it('books into the calendar, mails an encoded notice, and lists the booking', async () => {
      const b = await engine.book(
        at('engine-page'),
        { start: '2026-03-02T09:00:00Z', name: 'Zoë', email: 'z@remote.test' },
        who,
      )
      assert.match(b.url, /^https:\/\/mail\.example\/book\/engine-page\/b\//)
      assert.match(mailed[0] ?? '', /^Subject: =\?UTF-8\?B\?/m)
      const list = await one('Booking/get', { pageId: (await one('BookingPage/get', {})).list[0].id })
      assert.equal(list.list[0].name, 'Zoë')
      const other = await one('Booking/get', { pageId: 'nope', properties: ['email'] })
      assert.deepEqual(other.list, [])
      const byId = await one('Booking/get', { ids: [list.list[0].id, 'missing'], properties: ['email'] })
      assert.deepEqual(byId.list, [{ id: list.list[0].id, email: 'z@remote.test' }])
      assert.deepEqual(byId.notFound, ['missing'])
      const event = (
        only(
          await h.call([['CalendarEvent/get', { accountId: A, ids: [list.list[0].id] }, 'c']], { using: CALENDARS }),
        ) as Json
      ).list[0]
      assert.equal((Object.values(event.locations)[0] as Json).name, 'Room 4')
      // another owner's account, an unknown account: no page
      assert.equal(await engine.page(at('nobody')), null)
      assert.equal(await readPage(h.store, 'acc-gone' as never, 'x'), null)
    })

    it("answers failed when the owner's calendar refuses the write", async () => {
      failNext = true
      await assert.rejects(
        engine.book(at('engine-page'), { start: '2026-03-02T09:30:00Z', name: 'Y', email: 'y@remote.test' }, who),
        (err: BookingError) => err.code === 'failed',
      )
    })

    it('falls back to the default calendar, checks only the chosen calendars, and needs the KV', async () => {
      const cal = (calls: unknown[][]) => h.call(calls, { using: CALENDARS })
      const made = only(
        await cal([['Calendar/set', { accountId: A, create: { c: { name: 'Gone soon' } } }, 'c']]),
      ) as Json
      const gone = made.created.c.id
      const quiet = only(await cal([['Calendar/set', { accountId: A, create: { q: { name: 'Quiet' } } }, 'c']])) as Json
      const page = await one('BookingPage/set', {
        create: {
          p: {
            slug: 'fallback-page',
            title: 'Fallback',
            hours: { mo: [{ start: '12:00', end: '13:00' }] },
            timeZone: 'Etc/UTC',
            minNotice: 0,
            calendarId: gone,
            busyCalendarIds: { [quiet.created.q.id]: true },
          },
        },
      })
      const pageId = page.created.p.id
      await cal([['Calendar/set', { accountId: A, destroy: [gone], onDestroyRemoveEvents: true }, 'c']])
      // only "Quiet" is checked, besides the calendar bookings go to: an event elsewhere leaves the time free
      const other = only(await cal([['Calendar/set', { accountId: A, create: { o: { name: 'Other' } } }, 'c']])) as Json
      const event = (calendarId: string, start: string) => ({
        calendarIds: { [calendarId]: true },
        title: 'Busy',
        start,
        timeZone: 'Etc/UTC',
        duration: 'PT30M',
      })
      await cal([
        [
          'CalendarEvent/set',
          {
            accountId: A,
            create: {
              a: event(other.created.o.id, '2026-03-02T12:00:00'),
              b: event(quiet.created.q.id, '2026-03-02T12:30:00'),
            },
          },
          'c',
        ],
      ])
      const { slots } = await engine.slots(at('fallback-page'), { from: NOW })
      assert.deepEqual(
        slots.map((s) => new Date(s.start).toISOString()),
        ['2026-03-02T12:00:00.000Z'],
      )
      await engine.book(
        at('fallback-page'),
        { start: '2026-03-02T12:00:00Z', name: 'F', email: 'f@remote.test' },
        { ...who, ip: null },
      )
      const list = (await one('Booking/get', { pageId })).list
      assert.equal(list[0].calendarId, calendar)
      await assert.rejects(engine.reschedule(at('fallback-page'), 'x'.repeat(44), '2026-03-02T12:30:00Z', who), {
        code: 'not-found',
      })
      assert.equal(await readPage(h.store, A, 'no-such-page'), null)
      await one('BookingPage/set', { destroy: [pageId] })
      assert.equal(await readPage(h.store, A, pageId), null)
      live = undefined
      assert.equal(await engine.page(at('engine-page')), null)
      await assert.rejects(
        engine.book(at('engine-page'), { start: '2026-03-02T09:30:00Z', name: 'K', email: 'k@x.test' }, who),
        {
          code: 'failed',
        },
      )
      live = kv
    })

    it('rejects malformed visitor input field by field', async () => {
      const bad = async (input: Json, field: string) =>
        assert.rejects(
          engine.book(
            at('engine-page'),
            { start: '2026-03-02T09:30:00Z', name: 'N', email: 'n@x.test', ...input },
            who,
          ),
          (err: BookingError) => err.field === field,
        )
      await bad({ name: '' }, 'name')
      await bad({ name: 7 }, 'name')
      await bad({ name: 'a\u0007b' }, 'name')
      await bad({ note: 'line\nbreak\u0000' }, 'note')
      await bad({ email: 'a@b' }, 'email')
      await bad({ email: 'a b@x.test' }, 'email')
      await bad({ email: `${'l'.repeat(65)}@x.test` }, 'email')
      await bad({ start: 'never' }, 'start')
      await bad({ start: 5 }, 'start')
    })

    it('serves nothing without an engine or a built page, and refuses odd requests', async () => {
      const req = (p: string, init?: RequestInit) => new Request(`https://mail.example${p}`, init)
      const none = bookingHandler({ engine: () => undefined, page: () => undefined, domainOf })
      assert.equal((await none(req('/book/engine-page'), undefined, null)).status, 404)
      const handler = bookingHandler({ engine: () => engine, page: () => undefined, domainOf })
      assert.equal((await handler(req('/book/engine-page'), undefined, null)).status, 503)
      assert.equal((await handler(req('/book/'), undefined, null)).status, 404)
      const odd = await handler(req('/book/engine-page/whatever'), undefined, null)
      assert.equal(odd.status, 404)
      assert.equal(odd.headers.get('content-type'), 'application/json; charset=utf-8')
      const notJson = await handler(req('/book/engine-page/book', { method: 'POST', body: '[1]' }), undefined, null)
      assert.equal(notJson.status, 400)
      const huge = await handler(
        req('/book/engine-page/book', { method: 'POST', body: 'x'.repeat(20_000) }),
        undefined,
        null,
      )
      assert.equal(huge.status, 400)
      const garbled = await handler(
        req('/book/engine-page/b/t/reschedule', { method: 'POST', body: '{' }),
        undefined,
        null,
      )
      assert.equal(garbled.status, 400)
      const slots = await handler(req('/book/engine-page/slots?from=x&to=2026-03-01T00:00:00Z'), undefined, null)
      assert.deepEqual(((await slots.json()) as Json).slots, [])
      failNext = true
      const failed = await handler(
        req('/book/engine-page/book', {
          method: 'POST',
          body: JSON.stringify({ start: '2026-03-02T09:30:00Z', name: 'F', email: 'f@x.test' }),
        }),
        undefined,
        '192.0.2.9',
      )
      assert.equal(failed.status, 503)
    })
  })
})
