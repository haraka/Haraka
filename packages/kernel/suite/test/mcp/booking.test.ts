import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import type { AccountId } from 'haraka/core'
import { principalFromDirectory } from '#jmap'
import { readPage } from '../../src/booking/pages.ts'
import { SlugRegistry } from '../../src/booking/registry.ts'
import { bookingTools } from '../../src/mcp/jmap/booking.ts'
import { ALICE, call, caller, type World, world } from './support.ts'

const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

describe('booking page tools', () => {
  let w: World
  let refused = false
  const kv = createMemoryKv()
  const principal = principalFromDirectory(ALICE) as NonNullable<ReturnType<typeof principalFromDirectory>>
  const jmap = async (method: string, args: Record<string, unknown>) =>
    (
      await w.jmap.call(principal, {
        using: CALENDARS,
        methodCalls: [[method, { accountId: ALICE.account, ...args }, 'c']],
      })
    ).methodResponses[0]?.[1] as { list: { id: string }[]; created?: unknown }
  before(async () => {
    const registry = new SlugRegistry(
      () => kv,
      async (ref, slug) => (await readPage(w.store, ref.account as AccountId, ref.page))?.slug === slug,
    )
    w = await world({ booking: { registry, allowed: async () => !refused, publicUrl: 'https://mail.example' } })
  })
  after(async () => {
    kv.close()
    await w.close()
  })
  const server = () => w.server(bookingTools(w.jmap))
  const rw = caller(['calendar:write'])
  const read = caller(['calendar:read'])

  it('creates a page with defaults, lists it with its link, and changes or disables it', async () => {
    const s = server()
    const made = await call(s, rw, 'booking_page_create', {
      slug: 'alice-chat',
      title: 'A chat',
      duration: 45,
      hours: { tu: [{ start: '10:00', end: '12:00' }] },
      busyCalendarIds: [],
    })
    assert.equal(made.isError, false, made.content[0]?.text)
    const page = made.structuredContent
    assert.deepEqual(
      [page.slug, page.title, page.duration, page.slotStep, page.enabled, page.busyCalendarIds],
      ['alice-chat', 'A chat', 45, 30, true, null],
    )
    assert.deepEqual(page.hours, { tu: [{ start: '10:00', end: '12:00' }] })
    assert.equal(page.link, 'https://example.com/book/alice-chat')
    const list = await call(s, read, 'booking_page_list')
    assert.deepEqual(
      list.structuredContent.pages.map((p: { id: string; link: string }) => [p.id, p.link]),
      [[page.id, 'https://example.com/book/alice-chat']],
    )
    assert.equal(list.structuredContent.total, 1)
    const calendar = (await jmap('Calendar/get', {})).list[0] as { id: string }
    const off = await call(s, rw, 'booking_page_update', {
      id: page.id,
      enabled: false,
      maxPerDay: 3,
      busyCalendarIds: [calendar.id],
    })
    assert.equal(off.isError, false, off.content[0]?.text)
    assert.deepEqual(
      [off.structuredContent.enabled, off.structuredContent.maxPerDay, off.structuredContent.busyCalendarIds],
      [false, 3, [calendar.id]],
    )
    const cleared = await call(s, rw, 'booking_page_update', { id: page.id, maxPerDay: null, busyCalendarIds: [] })
    assert.equal(cleared.isError, false, cleared.content[0]?.text)
    assert.deepEqual([cleared.structuredContent.maxPerDay, cleared.structuredContent.busyCalendarIds], [null, null])
  })

  it('lists upcoming bookings, of every page or one', async () => {
    const s = server()
    const pageId = (await call(s, read, 'booking_page_list')).structuredContent.pages[0].id
    assert.deepEqual((await call(s, read, 'booking_list')).structuredContent, { bookings: [], total: 0 })
    const calendar = (await jmap('Calendar/get', {})).list[0] as { id: string }
    const start = new Date(Date.now() + 86_400_000).toISOString().slice(0, 19)
    const made = await jmap('CalendarEvent/set', {
      create: {
        b: {
          calendarIds: { [calendar.id]: true },
          title: 'A chat with Zoë',
          start,
          timeZone: 'Etc/UTC',
          duration: 'PT45M',
          'harakamail.com:booking': { page: pageId, note: 'Hello' },
          participants: {
            z: {
              '@type': 'Participant',
              name: 'Zoë',
              calendarAddress: 'mailto:z@remote.test',
              roles: { attendee: true },
            },
          },
        },
      },
    })
    assert.ok(made.created, JSON.stringify(made))
    const all = await call(s, read, 'booking_list')
    assert.equal(all.isError, false, all.content[0]?.text)
    assert.deepEqual(
      all.structuredContent.bookings.map((b: Record<string, string>) => [b.pageId, b.title, b.name, b.email, b.note]),
      [[pageId, 'A chat with Zoë', 'Zoë', 'z@remote.test', 'Hello']],
    )
    assert.equal((await call(s, read, 'booking_list', { pageId })).structuredContent.total, 1)
    assert.equal((await call(s, read, 'booking_list', { pageId: 'other' })).structuredContent.total, 0)
  })

  it('reports what it cannot do', async () => {
    const s = server()
    const text = async (name: string, args: Record<string, unknown>) =>
      String((await call(s, rw, name, args)).content[0]?.text)
    assert.match(
      await text('booking_page_create', { slug: 'alice-chat', title: 'Again' }),
      /p: invalidProperties \[slug\] \(another booking page at example.com has this address\)/,
    )
    // an invalid value the schema lets through names its property
    assert.match(
      await text('booking_page_create', { slug: 'zone-x', title: 't', timeZone: 'Mars/Olympus' }),
      /invalidProperties \[timeZone\]/,
    )
    assert.match(await text('booking_page_create', { slug: 'short', title: 't', duration: 1 }), /duration: below 5/)
    assert.match(await text('booking_page_create', { title: 't' }), /slug: required/)
    assert.match(await text('booking_page_update', { id: 'nope', enabled: true }), /notFound/)
    assert.match(await text('booking_page_update', { id: 'nope' }), /give a property to change/)
    refused = true
    assert.match(await text('booking_page_create', { slug: 'refused', title: 't' }), /forbidden/)
    refused = false
    await assert.rejects(call(s, read, 'booking_page_create', { slug: 'x-x-x', title: 't' }), /calendar:write/)
  })

  it('links each page on the mail domain it lives in, also after its owner’s primary address changed', async () => {
    const s = server()
    const moved = { ...ALICE, emails: ['alice@moved.example', ...ALICE.emails] }
    const rwMoved = caller(['calendar:write'], moved)
    const readMoved = caller(['calendar:read'], moved)
    const links = async () =>
      Object.fromEntries(
        (await call(s, readMoved, 'booking_page_list')).structuredContent.pages.map(
          (p: { slug: string; domain: string; link: string }) => [p.slug, [p.domain, p.link]],
        ),
      )
    const made = await call(s, rwMoved, 'booking_page_create', { slug: 'alice-moved', title: 'After the move' })
    assert.equal(made.isError, false, made.content[0]?.text)
    assert.equal(made.structuredContent.link, 'https://moved.example/book/alice-moved')
    assert.deepEqual(await links(), {
      'alice-chat': ['example.com', 'https://example.com/book/alice-chat'],
      'alice-moved': ['moved.example', 'https://moved.example/book/alice-moved'],
    })
    const sent = await call(s, rwMoved, 'booking_page_update', { id: made.structuredContent.id, enabled: false })
    assert.equal(sent.structuredContent.link, 'https://moved.example/book/alice-moved')
  })
})
