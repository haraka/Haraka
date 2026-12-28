import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, it } from 'node:test'
import { clockServiceRef, type Server } from 'haraka'
import { directoryServiceRef } from 'haraka/sasl'
import { queueStoreRef } from 'haraka/queue'
import { createServer } from 'haraka-suite'
import { BOOKING_PROPERTY } from '../../src/booking/calendar.ts'
import { BookingApi } from '../../src/webmail/book.ts'
import { reachHostNamesLocally } from '../support/host-names.ts'

const ALICE = { username: 'alice@cal.test', password: 'alice-cal-password' }
// Monday 2 March 2026, 06:00 UTC (07:00 in Berlin)
const NOW = Date.UTC(2026, 2, 2, 6, 0)
const BOOKING = ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/booking']
const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
const PAGE_HTML =
  '<!doctype html><html lang="en"><title>Book a time</title><script type="module" src="%PREFIX%/assets/book.js"></script><div id="app"><div class="boot">Loading…</div></div></html>'

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

/** The iMIP message's text/calendar part, decoded (RFC 6047 §2.4). */
function calendarPart(raw: string): string {
  const at = raw.indexOf('Content-Type: text/calendar')
  if (at < 0) return ''
  const body = raw.slice(raw.indexOf('\r\n\r\n', at) + 4)
  return Buffer.from(body.slice(0, body.indexOf('\r\n--')), 'base64').toString('utf8')
}

describe('booking pages on the real server', () => {
  let root: string
  let server: Server
  let url: string
  let accountId: string
  let calendarId: string
  let pageId: string

  const jmap = async (using: string[], calls: unknown[][]): Promise<Json[]> => {
    const res = await fetch(`${url}/jmap/api`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        using,
        methodCalls: calls.map(([n, a], i) => [n, { accountId, ...(a as Json) }, `c${i}`]),
      }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).methodResponses.map((r: Json[]) => r[1])
  }
  const one = async (using: string[], name: string, args: Json) => (await jmap(using, [[name, args]]))[0] as Json
  const get = (p: string) => fetch(`${url}${p}`)
  const post = (p: string, body: unknown) =>
    fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const slots = async (slug = 'alice-intro') => {
    const res = await get(`/book/${slug}/slots?from=2026-03-02T00:00:00Z&to=2026-03-04T00:00:00Z`)
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).slots.map((s: Json) => s.start) as string[]
  }
  const queued = async () => {
    const queue = server.services.get(queueStoreRef)
    const { items } = await queue.list({}, { limit: 100 })
    return Promise.all(
      items.map(async (i) => {
        const raw = await text(await queue.body(i.id))
        return { to: i.rcpts.map((r) => r.address.address), body: `${raw}\n${calendarPart(raw)}` }
      }),
    )
  }
  const visitor = (email: string, start: string, extra: Json = {}) => ({ start, name: 'Vera Visitor', email, ...extra })

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'booking-flow-'))
    const dir = path.join(root, 'config')
    const assets = path.join(root, 'webmail')
    await mkdir(dir)
    await mkdir(assets)
    await writeFile(path.join(assets, 'index.html'), '<!doctype html><title>webmail</title>')
    await writeFile(path.join(assets, 'book.html'), PAGE_HTML)
    const files: Record<string, string> = {
      services: 'store\nauth\njmap\ndav\nwebmail\n',
      'dav.ini': '[main]\nallow_insecure=true\n',
      'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n[sharing]\ndirectory_book=false\n',
      'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
      'jmap.ini': '[main]\nallow_insecure=true\n[booking]\nper_ip=40\n',
      'webmail.ini': `[main]\nassets=${assets}\n`,
      'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
      'log.ini': '[main]\nlevel=warn\n',
      me: 'mail.cal.test\n',
      'accounts.json': JSON.stringify({
        domains: ['cal.test'],
        accounts: [{ login: ALICE.username, password: ALICE.password }],
      }),
      'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
    }
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
    const clock = { now: () => NOW, monotonic: () => performance.now() }
    server = await createServer({ config: { dir }, services: [{ ref: clockServiceRef, impl: clock }] })
    await server.listen()
    reachHostNamesLocally()
    url = `http://cal.test:${server.http?.port}`
    const session = (await (
      await fetch(`${url}/jmap/session`, {
        headers: { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` },
      })
    ).json()) as Json
    accountId = session.primaryAccounts['https://harakamail.com/jmap/booking']
    assert.equal(session.capabilities['https://harakamail.com/jmap/booking'].url, `${url}/book/`)
    calendarId = (await one(CALENDARS, 'Calendar/get', {})).list[0].id
  })
  after(async () => {
    await server?.close()
    await rm(root, { recursive: true, force: true })
  })

  it('makes a page with a unique slug through JMAP', async () => {
    const page = {
      slug: 'alice-intro',
      title: 'Intro call',
      description: 'Twenty minutes to meet.',
      duration: 30,
      slotStep: 30,
      timeZone: 'Europe/Berlin',
      hours: { mo: [{ start: '09:00', end: '11:00' }], tu: [{ start: '09:00', end: '10:00' }] },
      minNotice: 60,
      maxDaysAhead: 30,
      location: 'https://meet.example/alice',
      calendarId,
      notifyOwner: true,
    }
    const set = await one(BOOKING, 'BookingPage/set', { create: { p: page, q: { ...page, title: 'Copy' } } })
    pageId = set.created.p.id
    assert.equal(set.notCreated.q.type, 'invalidProperties')
    assert.deepEqual(set.notCreated.q.properties, ['slug'])
    const bad = await one(BOOKING, 'BookingPage/set', {
      create: { x: { ...page, slug: 'Bad Slug', hours: { xx: [] }, calendarId: 'nope' } },
    })
    assert.deepEqual(bad.notCreated.x.properties.sort(), ['hours', 'slug'])
    const got = await one(BOOKING, 'BookingPage/get', { ids: [pageId] })
    assert.equal(got.list[0].slug, 'alice-intro')
    assert.equal(got.list[0].bufferBefore, 0)
  })

  it('serves the page to anyone, and the same 404 for an unknown, disabled or refused page', async () => {
    const page = await get('/book/alice-intro')
    assert.equal(page.status, 200)
    // the shipped page names its language for the app, which reads it before the first paint
    assert.equal(
      await page.text(),
      PAGE_HTML.replace('%PREFIX%', '/webmail').replace('<html lang="en">', '<html lang="en" data-lang="en">'),
    )
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'; script-src 'self'/)
    const unknown = await get('/book/nobody-here')
    assert.equal(unknown.status, 404)
    const body = await unknown.text()
    await one(BOOKING, 'BookingPage/set', { create: { d: { slug: 'alice-off', title: 'Off', enabled: false } } })
    const off = await get('/book/alice-off')
    assert.equal(off.status, 404)
    assert.equal(await off.text(), body)
    assert.equal((await get('/book/alice-off/slots')).status, 404)
    assert.equal((await get('/book/x/../../etc')).status, 404)
  })

  it('offers the free slots in UTC, not the busy ones', async () => {
    const info = (await (
      await get('/book/alice-intro/slots?from=2026-03-02T00:00:00Z&to=2026-03-04T00:00:00Z')
    ).json()) as Json
    assert.deepEqual(info.page, {
      slug: 'alice-intro',
      title: 'Intro call',
      description: 'Twenty minutes to meet.',
      location: 'https://meet.example/alice',
      duration: 30,
      timeZone: 'Europe/Berlin',
      // the account has no display name, and its address is never shown
      shownAs: '',
      video: false,
      language: '',
      daysAhead: 30,
    })
    const page = (await one(BOOKING, 'BookingPage/get', {})).list.find((p: Json) => p.slug === 'alice-intro')
    await one(BOOKING, 'BookingPage/set', { update: { [page.id]: { shownAs: 'Alice Example' } } })
    const named = (await (await get('/book/alice-intro/slots')).json()) as Json
    assert.equal(named.page.shownAs, 'Alice Example')
    // 09:00-11:00 Berlin is 08:00-10:00 UTC on Monday; Tuesday 09:00-10:00
    assert.deepEqual(await slots(), [
      '2026-03-02T08:00:00.000Z',
      '2026-03-02T08:30:00.000Z',
      '2026-03-02T09:00:00.000Z',
      '2026-03-02T09:30:00.000Z',
      '2026-03-03T08:00:00.000Z',
      '2026-03-03T08:30:00.000Z',
    ])
    // a weekly meeting on Tuesdays at 09:00 Berlin blocks both of Tuesday's slots; a declined one blocks nothing
    const event = (title: string, partstat: string) => ({
      calendarIds: { [calendarId]: true },
      title,
      start: '2026-02-24T09:00:00',
      timeZone: 'Europe/Berlin',
      duration: 'PT1H',
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly' },
      participants: {
        a: { '@type': 'Participant', calendarAddress: 'mailto:alice@cal.test', participationStatus: partstat },
        o: { '@type': 'Participant', calendarAddress: 'mailto:org@remote.test', roles: { owner: true } },
      },
    })
    const made = await one(CALENDARS, 'CalendarEvent/set', {
      create: { w: event('Weekly', 'accepted'), x: event('Declined', 'declined') },
    })
    assert.deepEqual(Object.keys(made.created).sort(), ['w', 'x'])
    assert.deepEqual(await slots(), [
      '2026-03-02T08:00:00.000Z',
      '2026-03-02T08:30:00.000Z',
      '2026-03-02T09:00:00.000Z',
      '2026-03-02T09:30:00.000Z',
    ])
    await one(CALENDARS, 'CalendarEvent/set', { destroy: [made.created.w.id, made.created.x.id] })
  })

  let token = ''
  it('books a slot: the event in the target calendar, the invitation queued, the slot gone', async () => {
    const res = await post(
      '/book/alice-intro/book',
      visitor('vera@remote.test', '2026-03-02T08:30:00.000Z', { note: 'About <b>the</b> plan' }),
    )
    assert.equal(res.status, 201)
    const b = (await res.json()) as Json
    assert.equal(b.end, '2026-03-02T09:00:00.000Z')
    assert.match(b.url, new RegExp(`^${url}/book/alice-intro/b/[A-Za-z0-9_-]{44}$`))
    token = b.url.split('/').at(-1)
    const events = await one(CALENDARS, 'CalendarEvent/query', { filter: { inCalendars: [calendarId] } })
    const [event] = (await one(CALENDARS, 'CalendarEvent/get', { ids: events.ids })).list
    assert.equal(event.title, 'Intro call (Vera Visitor)')
    assert.equal(event.start, '2026-03-02T09:30:00')
    assert.equal(event.timeZone, 'Europe/Berlin')
    const people = Object.values(event.participants) as Json[]
    const vera = people.find((p) => p.calendarAddress === 'mailto:vera@remote.test')
    assert.equal(vera?.participationStatus, 'accepted')
    assert.equal(event.organizerCalendarAddress, 'mailto:alice@cal.test')
    assert.match(event.description, /About <b>the<\/b> plan/)
    assert.equal((Object.values(event.virtualLocations)[0] as Json).uri, 'https://meet.example/alice')
    const mail = await queued()
    const invite = mail.find((m) => m.to.includes('vera@remote.test'))
    assert.match(invite?.body ?? '', /METHOD:REQUEST/)
    assert.match(invite?.body ?? '', /BEGIN:VTIMEZONE/)
    assert.match(invite?.body ?? '', /book\/alice-intro\/b\//)
    const notice = mail.find((m) => m.to.includes('alice@cal.test'))
    assert.match(notice?.body ?? '', /^Subject: New booking: Intro call with Vera Visitor\r$/m)
    assert.ok(!(await slots()).includes('2026-03-02T08:30:00.000Z'))
    const list = await one(BOOKING, 'Booking/get', {})
    assert.deepEqual(
      list.list.map((x: Json) => [x.pageId, x.email, x.start, x.note]),
      [[pageId, 'vera@remote.test', '2026-03-02T08:30:00Z', 'About <b>the</b> plan']],
    )
  })

  it('lets one of two visitors racing for one slot win', async () => {
    const both = await Promise.all([
      post('/book/alice-intro/book', visitor('a@remote.test', '2026-03-02T09:00:00.000Z')),
      post('/book/alice-intro/book', visitor('b@remote.test', '2026-03-02T09:00:00.000Z')),
    ])
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409])
    const lost = both.find((r) => r.status === 409) as Response
    assert.equal(((await lost.json()) as Json).error, 'taken')
  })

  it('shows, exports, moves and cancels a booking by its link; a bad link is 404', async () => {
    const info = (await (await get(`/book/alice-intro/b/${token}/info`)).json()) as Json
    assert.equal(info.booking.email, 'vera@remote.test')
    assert.equal((await get(`/book/alice-intro/b/${token}`)).status, 200)
    // the visitor's own pages name the owner, never the owner's address
    assert.ok(!JSON.stringify(info).includes('alice@cal.test'))
    const ics = await get(`/book/alice-intro/b/${token}/event.ics`)
    assert.equal(ics.headers.get('content-type'), 'text/calendar; charset=utf-8')
    const calendar = await ics.text()
    assert.match(calendar, /BEGIN:VEVENT\r\n/)
    assert.match(calendar, /DTSTART:20260302T083000Z\r\n/)
    assert.match(calendar, /SUMMARY;LANGUAGE=en:Intro call with Alice Example\r\n/)
    assert.ok(!calendar.includes('alice@cal.test'), calendar)
    const forged = `${token.slice(0, 22)}${'A'.repeat(22)}`
    for (const p of [
      `/book/alice-intro/b/${forged}`,
      `/book/alice-intro/b/${forged}/info`,
      '/book/alice-intro/b/short/info',
    ])
      assert.equal((await get(p)).status, 404)
    assert.equal((await post(`/book/alice-intro/b/${forged}/cancel`, {})).status, 404)
    assert.equal((await post(`/book/alice-off/b/${token}/cancel`, {})).status, 404)

    const before = (await queued()).length
    const taken = await post(`/book/alice-intro/b/${token}/reschedule`, { start: '2026-03-02T09:00:00.000Z' })
    assert.equal(taken.status, 409)
    const moved = await post(`/book/alice-intro/b/${token}/reschedule`, { start: '2026-03-03T08:00:00.000Z' })
    assert.equal(moved.status, 200)
    const mail = await queued()
    const update = mail.slice(before).find((m) => m.to.includes('vera@remote.test'))
    assert.match(update?.body ?? '', /METHOD:REQUEST/)
    assert.match(update?.body ?? '', /SEQUENCE:1/)
    assert.match(update?.body ?? '', /DTSTART;TZID=Europe\/Berlin:20260303T090000/)
    assert.ok((await slots()).includes('2026-03-02T08:30:00.000Z'))
    assert.ok(!(await slots()).includes('2026-03-03T08:00:00.000Z'))

    const cancel = await post(`/book/alice-intro/b/${token}/cancel`, {})
    assert.equal(cancel.status, 200)
    const after = await queued()
    assert.ok(after.some((m) => m.to.includes('vera@remote.test') && /METHOD:CANCEL/.test(m.body)))
    assert.ok(after.some((m) => m.to.includes('alice@cal.test') && /Booking cancelled/.test(m.body)))
    assert.equal((await get(`/book/alice-intro/b/${token}/info`)).status, 404)
    assert.ok((await slots()).includes('2026-03-03T08:00:00.000Z'))
  })

  it('refuses bad input, fakes success for the honeypot, and limits open bookings per address', async () => {
    const bad = await post('/book/alice-intro/book', visitor('not an address', '2026-03-02T08:00:00.000Z'))
    assert.equal(bad.status, 400)
    assert.equal(((await bad.json()) as Json).field, 'email')
    const long = await post('/book/alice-intro/book', {
      ...visitor('l@remote.test', '2026-03-02T08:00:00.000Z'),
      name: 'x'.repeat(201),
    })
    assert.equal(((await long.json()) as Json).field, 'name')
    assert.equal((await post('/book/alice-intro/book', visitor('v@remote.test', 'tomorrow'))).status, 400)
    assert.equal(
      (await post('/book/alice-intro/book', visitor('v@remote.test', '2026-03-02T08:00:30.000Z'))).status,
      400,
    )
    // a time off the page's grid is no slot it offers
    assert.equal(
      (await post('/book/alice-intro/book', visitor('v@remote.test', '2026-03-02T08:10:00.000Z'))).status,
      409,
    )
    assert.equal(
      (await post('/book/alice-intro/book', visitor('v@remote.test', '2026-03-02T07:00:00.000Z'))).status,
      409,
    )
    const trap = await post(
      '/book/alice-intro/book',
      visitor('bot@remote.test', '2026-03-02T08:00:00.000Z', { website: 'x' }),
    )
    assert.equal(trap.status, 201)
    assert.ok((await slots()).includes('2026-03-02T08:00:00.000Z'))

    const page = { slug: 'alice-many', title: 'Many', hours: { mo: [{ start: '09:00', end: '17:00' }] }, minNotice: 0 }
    assert.ok((await one(BOOKING, 'BookingPage/set', { create: { m: page } })).created.m)
    const free = await slots('alice-many')
    const tries = []
    for (const start of free.slice(0, 4))
      tries.push((await post('/book/alice-many/book', visitor('same@remote.test', start))).status)
    assert.deepEqual(tries, [201, 201, 201, 429])
  })

  it('answers 404 once the domain refuses booking pages', async () => {
    const dir = server.services.get(directoryServiceRef)
    const domain = await dir.domain('cal.test')
    await dir.admin?.upsertDomain({ ...(domain as NonNullable<typeof domain>), bookingPages: false })
    assert.equal((await get('/book/alice-intro')).status, 404)
    const refused = await one(BOOKING, 'BookingPage/set', { create: { r: { slug: 'alice-new', title: 'New' } } })
    assert.equal(refused.notCreated.r.type, 'forbidden')
    await dir.admin?.upsertDomain({ ...(domain as NonNullable<typeof domain>) })
    assert.equal((await get('/book/alice-intro')).status, 200)
  })

  it("works through the visitor app's client", async () => {
    const api = new BookingApi(`${url}/book/alice-intro`)
    const { page, slots: free } = await api.slots(new Date(NOW), new Date(NOW + 2 * 86_400_000))
    assert.equal(page.title, 'Intro call')
    const start = free[0]?.start as string
    const b = await api.book({ start, name: 'Cleo', email: 'cleo@remote.test', note: '', website: '' })
    const token = b.url.slice(b.url.lastIndexOf('/') + 1)
    await assert.rejects(api.book({ start, name: 'Dan', email: 'dan@remote.test', note: '', website: '' }), {
      name: 'BookingApiError',
      code: 'taken',
      message: 'Someone just took that time. Pick another one.',
    })
    await assert.rejects(api.book({ start, name: 'Dan', email: 'nope', note: '', website: '' }), {
      code: 'invalid',
      field: 'email',
    })
    assert.equal((await api.booking(token)).booking.name, 'Cleo')
    const moved = await api.reschedule(token, free[1]?.start as string)
    assert.equal(moved.start, free[1]?.start)
    await api.cancel(token)
    await assert.rejects(api.booking(token), { status: 404, message: 'This booking no longer exists.' })
  })

  describe('languages', () => {
    const FR = { 'accept-language': 'fr-CA,fr;q=0.9,en;q=0.8' }
    const EN = { 'accept-language': 'en-US,en;q=0.9' }
    const pageIn = async (headers: Record<string, string>, query = '') => {
      const res = await fetch(`${url}/book/alice-intro${query}`, { headers })
      return { res, html: await res.text() }
    }
    const eventOf = async (name: string): Promise<Json> => {
      const { ids } = await one(CALENDARS, 'CalendarEvent/query', { filter: { inCalendars: [calendarId] } })
      const { list } = await one(CALENDARS, 'CalendarEvent/get', { ids })
      return list.find((e: Json) => String(e.title).includes(name))
    }
    const setLanguage = async (language: unknown) =>
      one(BOOKING, 'BookingPage/set', { update: { [pageId]: { language } } })

    it('keeps a page’s language to "", English or French, and nothing else', async () => {
      assert.equal((await one(BOOKING, 'BookingPage/get', { ids: [pageId] })).list[0].language, '')
      for (const bad of ['fr', 'de', 'fr-CA ', 5, false]) {
        const res = await setLanguage(bad)
        assert.deepEqual(res.notUpdated?.[pageId]?.properties, ['language'], String(bad))
      }
      for (const good of ['en', 'fr-CA', '']) assert.ok((await setLanguage(good)).updated, good)
    })

    it('writes the visitor page in the language of the request, then of the page, and ?lang= first', async () => {
      const fr = await pageIn(FR)
      assert.match(fr.html, /<html lang="fr-CA" data-lang="fr-CA">/)
      assert.match(fr.html, /<title>Réserver une plage horaire<\/title>/)
      assert.match(fr.html, /<div class="boot">Chargement…<\/div>/)
      assert.equal(fr.res.headers.get('content-language'), 'fr-CA')
      assert.match(fr.res.headers.get('vary') ?? '', /accept-language/i)
      assert.match((await pageIn(EN)).html, /<html lang="en" data-lang="en">/)
      assert.match((await pageIn({})).html, /<title>Book a time<\/title>/)
      assert.match((await pageIn(EN, '?lang=fr')).html, /data-lang="fr-CA"/)

      await setLanguage('en')
      assert.match((await pageIn(FR)).html, /data-lang="en"/)
      assert.match((await pageIn(FR, '?lang=fr-CA')).html, /data-lang="fr-CA"/)
      await setLanguage('fr-CA')
      const owner = await pageIn(EN)
      assert.match(owner.html, /data-lang="fr-CA"/)
      assert.equal(owner.res.headers.get('content-language'), 'fr-CA')
      await setLanguage('')
    })

    it('writes the not-found page and the video join pages in the visitor’s language', async () => {
      const gone = await fetch(`${url}/book/nobody-here`, { headers: FR })
      assert.equal(gone.status, 404)
      const html = await gone.text()
      assert.match(html, /<html lang="fr-CA">/)
      assert.match(html, /<title>Introuvable<\/title><p>Cette page de réservation n’existe pas\.<\/p>/)
      assert.equal(gone.headers.get('content-language'), 'fr-CA')
      const plain = await (await fetch(`${url}/book/nobody-here`)).text()
      assert.match(
        plain,
        /<html lang="en"><meta charset="utf-8"><title>Not found<\/title><p>This booking page does not exist\.<\/p>/,
      )
      // the JSON API keeps its codes
      const json = await fetch(`${url}/book/nobody-here/slots`, { headers: FR })
      assert.deepEqual(await json.json(), { error: 'not-found' })
    })

    it('freezes the event text, the .ics and the booking property in the visitor’s language', async () => {
      const [start] = await slots()
      const res = await fetch(`${url}/book/alice-intro/book`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...FR },
        body: JSON.stringify(visitor('lea@remote.test', start as string, { name: 'Léa Visiteuse', note: 'À bientôt' })),
      })
      assert.equal(res.status, 201)
      const booked = (await res.json()) as Json
      const token = booked.url.split('/').at(-1)
      const event = await eventOf('Léa Visiteuse')
      const lines = String(event.description).split('\n\n')
      assert.deepEqual(lines.slice(1, 3), [
        'Réservation faite par Léa Visiteuse <lea@remote.test>',
        'Note\u00a0: À bientôt',
      ])
      assert.match(lines.at(-1) as string, /^Annuler ou modifier la réservation\u00a0: http/)
      assert.equal(event[BOOKING_PROPERTY].language, 'fr-CA')
      assert.equal(event.locale, 'fr-CA')

      // the page and the later requests are English: the booking stays French
      await setLanguage('en')
      const ics = await (await fetch(`${url}/book/alice-intro/b/${token}/event.ics`, { headers: EN })).text()
      assert.match(ics, /SUMMARY;LANGUAGE=fr-CA:Intro call avec Alice Example\r\n/)
      const info = await fetch(`${url}/book/alice-intro/b/${token}/event.ics`, { headers: EN })
      assert.equal(info.headers.get('content-language'), 'fr-CA')
      await setLanguage('')
      assert.equal((await eventOf('Léa Visiteuse')).description, event.description)

      const mail = (await queued()).find((m) => m.to.includes('alice@cal.test') && m.body.includes('L=C3=A9a'))
      assert.match(mail?.body ?? '', /^Content-Language: en\r$/m)
      await post(`/book/alice-intro/b/${token}/cancel`, {})
    })

    it('writes the owner’s notice in the owner’s language, not the visitor’s', async () => {
      await jmap(
        ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/webmail'],
        [['WebmailSettings/set', { update: { singleton: { language: 'fr-CA' } } }]],
      )
      const before = (await queued()).length
      const [start] = await slots()
      const res = await fetch(`${url}/book/alice-intro/book`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...EN },
        body: JSON.stringify(visitor('eve@remote.test', start as string, { name: 'Eve Visitor' })),
      })
      assert.equal(res.status, 201)
      const notice = (await queued()).slice(before).find((m) => m.to.includes('alice@cal.test'))
      assert.match(notice?.body ?? '', /^Content-Language: fr-CA\r$/m)
      assert.match(notice?.body ?? '', /Nouvelle r=C3=A9servation/)
      assert.match(String((await eventOf('Eve Visitor')).description), /Booked by Eve Visitor/)
      await jmap(
        ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/webmail'],
        [['WebmailSettings/set', { update: { singleton: { language: '' } } }]],
      )
    })

    it('answers errors with a code, a reason and parameters beside the English message', async () => {
      const [start] = await slots()
      const bad = async (body: Json) => {
        const res = await post('/book/alice-intro/book', body)
        return { status: res.status, body: (await res.json()) as Json }
      }
      assert.deepEqual(await bad(visitor('a@remote.test', start as string, { name: '' })), {
        status: 400,
        body: { error: 'invalid', message: 'name is required', field: 'name', reason: 'required' },
      })
      assert.deepEqual((await bad(visitor('a@remote.test', start as string, { name: 'x'.repeat(201) }))).body, {
        error: 'invalid',
        message: 'name is longer than 200',
        field: 'name',
        reason: 'too-long',
        params: { max: 200 },
      })
      assert.equal((await bad(visitor('nope', start as string))).body.reason, 'email')
      assert.equal((await bad(visitor('a@remote.test', start as string, { note: 5 }))).body.reason, 'text')
      assert.equal((await bad(visitor('a@remote.test', start as string, { note: 'a\u0001' }))).body.reason, 'control')
    })
  })

  it('keeps the links of coming bookings working after the page is renamed or deleted, and holds the old address', async () => {
    const page = {
      title: 'Link page',
      timeZone: 'Etc/UTC',
      hours: { mo: [{ start: '09:00', end: '17:00' }] },
      minNotice: 0,
    }
    const made = await one(BOOKING, 'BookingPage/set', { create: { a: { ...page, slug: 'link-old' } } })
    const id = made.created.a.id
    const start = (await slots('link-old'))[0] as string
    const booked = await post('/book/link-old/book', visitor('lena@remote.test', start))
    assert.equal(booked.status, 201)
    const link = (((await booked.json()) as Json).url as string).replace(/.*\//, '')

    assert.ok((await one(BOOKING, 'BookingPage/set', { update: { [id]: { slug: 'link-new' } } })).updated)
    // the old address shows and cancels the booking; it offers no times and takes no booking
    assert.equal((await get(`/book/link-old/b/${link}`)).status, 200)
    const info = (await (await get(`/book/link-old/b/${link}/info`)).json()) as Json
    assert.equal(info.booking.email, 'lena@remote.test')
    assert.equal((await get('/book/link-old')).status, 404)
    assert.equal((await get('/book/link-old/slots')).status, 404)
    assert.equal((await post('/book/link-old/book', visitor('mo@remote.test', start))).status, 404)
    // and nobody else can take it while the booking is to come
    const taken = await one(BOOKING, 'BookingPage/set', { create: { b: { ...page, slug: 'link-old' } } })
    assert.deepEqual(taken.notCreated.b.properties, ['slug'])

    await one(BOOKING, 'BookingPage/set', { destroy: [id] })
    assert.equal((await get(`/book/link-old/b/${link}`)).status, 200)
    assert.equal((await get(`/book/link-new/b/${link}`)).status, 200)
    assert.equal((await get('/book/link-new/slots')).status, 404)
    assert.equal((await get(`/book/link-old/b/${link}/event.ics`)).status, 200)
    assert.equal((await post(`/book/link-old/b/${link}/reschedule`, { start })).status, 404)
    assert.equal((await post(`/book/link-old/b/${link}/cancel`, {})).status, 200)
    assert.equal((await get(`/book/link-old/b/${link}/info`)).status, 404)
  })

  it('gives up an address at once when no booking is to come on the page', async () => {
    const made = await one(BOOKING, 'BookingPage/set', { create: { a: { slug: 'link-free', title: 'Free' } } })
    await one(BOOKING, 'BookingPage/set', { update: { [made.created.a.id]: { slug: 'link-free-2' } } })
    const again = await one(BOOKING, 'BookingPage/set', { create: { b: { slug: 'link-free', title: 'Again' } } })
    assert.ok(again.created.b)
    await one(BOOKING, 'BookingPage/set', { destroy: [made.created.a.id, again.created.b.id] })
  })

  it('limits booking requests per client address', async () => {
    let status = 0
    for (let i = 0; i < 45 && status !== 429; i++)
      status = (await post('/book/alice-intro/book', visitor('x', '2026-03-02T08:00:00.000Z'))).status
    // a bad address is checked before the limit: these never count
    assert.equal(status, 400)
    for (let i = 0; i < 45 && status !== 429; i++)
      status = (await post('/book/alice-intro/book', visitor('r@remote.test', '2026-03-02T07:00:00.000Z'))).status
    assert.equal(status, 429)
  })
})
