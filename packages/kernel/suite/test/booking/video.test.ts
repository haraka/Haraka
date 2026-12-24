import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, it } from 'node:test'
import { clockServiceRef, type LogRecord, videoProviderRef, VideoProviderError, type Server } from 'haraka'
import { definePlugin, kvServiceRef, type VideoBooking, joinPaths, type VideoProvider, type VideoRole } from 'haraka'
import { queueStoreRef } from 'haraka/queue'
import { createServer } from 'haraka-suite'
import { reachHostNamesLocally } from '../support/host-names.ts'

const ALICE = { username: 'alice@cal.test', password: 'alice-cal-password' }
const BOB = { username: 'bob@cal.test', password: 'bob-cal-password' }
// Monday 2 March 2026, 06:00 UTC
const NOW = Date.UTC(2026, 2, 2, 6, 0)
const BOOKING = ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/booking']
const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
const PAGE_HTML = '<!doctype html><title>book</title><script type="module" src="%PREFIX%/assets/book.js"></script>'

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

/** The iMIP message's text/calendar part, decoded (RFC 6047 §2.4) and unfolded (RFC 5545 §3.1). */
function calendarPart(raw: string): string {
  const at = raw.indexOf('Content-Type: text/calendar')
  if (at < 0) return ''
  const body = raw.slice(raw.indexOf('\r\n\r\n', at) + 4)
  const text = Buffer.from(body.slice(0, body.indexOf('\r\n--')), 'base64').toString('utf8')
  return text.replaceAll(/\r\n[ \t]/g, '')
}

interface Suite {
  readonly server: Server
  readonly url: string
  readonly logs: LogRecord[]
  readonly clock: { now(): number }
  close(): Promise<void>
}

/** The real server with the store, auth, JMAP, DAV (the scheduler), the webmail and the to-do counts. */
async function start(provider: VideoProvider | undefined): Promise<Suite> {
  const root = await mkdtemp(path.join(tmpdir(), 'booking-video-'))
  const dir = path.join(root, 'config')
  const assets = path.join(root, 'webmail')
  await mkdir(dir)
  await mkdir(assets)
  await writeFile(path.join(assets, 'index.html'), '<!doctype html><title>webmail</title>')
  await writeFile(path.join(assets, 'book.html'), PAGE_HTML)
  const files: Record<string, string> = {
    services: 'store\nauth\njmap\ndav\nwebmail\nonboard\n',
    'dav.ini': '[main]\nallow_insecure=true\n',
    'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n[sharing]\ndirectory_book=false\n',
    'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
    'jmap.ini': '[main]\nallow_insecure=true\n[booking]\nper_ip=0\nper_page=0\n',
    'webmail.ini': `[main]\nassets=${assets}\n`,
    'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
    'log.ini': '[main]\nlevel=warn\n',
    'onboard.ini': '[monitor]\nenabled=false\n[dnsbl]\nenabled=false\n',
    me: 'mail.cal.test\n',
    'accounts.json': JSON.stringify({
      domains: ['cal.test'],
      accounts: [
        { login: ALICE.username, password: ALICE.password },
        { login: BOB.username, password: BOB.password },
      ],
    }),
    'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
  }
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
  const logs: LogRecord[] = []
  const clock = { now: (): number => NOW, monotonic: () => performance.now() }
  const server = await createServer({
    config: { dir },
    log: { sinks: [{ format: 'json', write: (r) => void logs.push(r) }], level: 'warn' },
    services: [{ ref: clockServiceRef, impl: clock }, ...(provider ? [{ ref: videoProviderRef, impl: provider }] : [])],
  }).catch(async (err: unknown) => {
    await rm(root, { recursive: true, force: true })
    throw err
  })
  await server.listen()
  reachHostNamesLocally()
  return {
    server,
    url: `http://cal.test:${server.http?.port}`,
    logs,
    clock,
    close: async () => {
      await server.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** The provider's behaviour a test picks; one registered service, switched in place. */
type Behaviour = 'ok' | 'no-meeting' | 'bad-paths' | 'no-join' | 'bad-join-url'

const fakeProvider = (behaviour: () => Behaviour): VideoProvider => ({
  id: 'fake',
  async meeting(b: VideoBooking) {
    if (behaviour() === 'no-meeting') throw new VideoProviderError('unavailable', 'the room service is down')
    if (behaviour() === 'bad-paths') return { hostPath: 'https://evil.example/h', guestPath: 'https://evil.example/j' }
    return joinPaths(b.slug, b.token)
  },
  async join(b: VideoBooking, role: VideoRole) {
    if (behaviour() === 'no-join') throw new Error('the room service is down')
    if (behaviour() === 'bad-join-url') return 'javascript:alert(1)'
    return `https://meet.example/${role}/${b.id}`
  },
})

describe('a booking page that asks for video calls, with no provider loaded', () => {
  let s: Suite
  let accountId: string
  let pageId: string
  const jmap = async (calls: unknown[][]) => {
    const res = await fetch(`${s.url}/jmap/api`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        using: BOOKING,
        methodCalls: calls.map(([n, a], i) => [n, { accountId, ...(a as Json) }, `c${i}`]),
      }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).methodResponses.map((r: Json[]) => r[1]) as Json[]
  }
  const one = async (name: string, args: Json) => (await jmap([[name, args]]))[0] as Json
  const todo = async () => {
    const res = await fetch(`${s.url}/api/v1/todo`, { headers: { authorization: `Bearer ${s.server.adminToken}` } })
    assert.equal(res.status, 200)
    return (await res.json()) as Json
  }
  const book = (start: string, email: string) =>
    fetch(`${s.url}/book/alice-video/book`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ start, name: 'Vera Visitor', email }),
    })

  before(async () => {
    s = await start(undefined)
    const session = (await (
      await fetch(`${s.url}/jmap/session`, {
        headers: { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` },
      })
    ).json()) as Json
    accountId = session.primaryAccounts['https://harakamail.com/jmap/booking']
    assert.equal(session.capabilities['https://harakamail.com/jmap/booking'].videoProvider, null)
    const made = await one('BookingPage/set', {
      create: {
        v: {
          slug: 'alice-video',
          title: 'Intro call',
          hours: { mo: [{ start: '09:00', end: '11:00' }] },
          timeZone: 'Etc/UTC',
          minNotice: 0,
          video: true,
        },
      },
    })
    assert.ok(made.created.v)
    pageId = made.created.v.id
  })
  after(async () => {
    await s?.close()
  })

  it('keeps the page, and tells the visitor and the webmail that no video call is coming', async () => {
    const got = await one('BookingPage/get', { ids: [pageId] })
    assert.equal(got.list[0].video, true)
    const slots = (await (await fetch(`${s.url}/book/alice-video/slots`)).json()) as Json
    assert.equal(slots.page.video, false)
  })

  it('books without video, warns once per page per process, and counts the page for the operator', async () => {
    const first = await book('2026-03-02T09:00:00Z', 'a@remote.test')
    assert.equal(first.status, 201)
    const b = (await first.json()) as Json
    assert.equal(b.videoUrl, null)
    const again = await book('2026-03-02T09:30:00Z', 'b@remote.test')
    assert.equal(again.status, 201)
    const warnings = s.logs.filter((l) => /no video provider/.test(l.msg))
    assert.equal(warnings.length, 1, JSON.stringify(warnings))
    assert.match(warnings[0]?.msg ?? '', /page alice-video asks for video calls but no video provider is registered/)
    const counts = await todo()
    assert.deepEqual(
      { video: counts.video, videoPages: counts.videoPages },
      { video: 1, videoPages: [{ slug: 'alice-video', owner: 'alice@cal.test' }] },
    )
    assert.ok(counts.total >= 1)
    // nothing sent to the visitor carries a video link
    const ics = await (
      await fetch(`${s.url}/book/alice-video/b/${b.url.slice(b.url.lastIndexOf('/') + 1)}/event.ics`)
    ).text()
    assert.ok(!ics.includes('/book/alice-video/j/'), ics)
    assert.ok(!ics.includes('URL:'), ics)
  })

  it('forgets the page once it stops asking for video, and an index entry whose page is gone', async () => {
    await one('BookingPage/set', { update: { [pageId]: { video: false } } })
    const counts = await todo()
    assert.deepEqual({ video: counts.video, videoPages: counts.videoPages }, { video: 0, videoPages: [] })
    // a page deleted with its account leaves its entry behind: reading the count drops it
    const kv = s.server.services.get(kvServiceRef)
    await kv.set('booking:video-pages', JSON.stringify([{ account: accountId, page: 'gone', slug: 'gone-page' }]), {
      keep: true,
    })
    const after = await todo()
    assert.deepEqual({ video: after.video, videoPages: after.videoPages }, { video: 0, videoPages: [] })
    assert.equal(await kv.get('booking:video-pages'), '[]')
  })
})

describe('a booking page with a video provider', () => {
  let s: Suite
  let accountId: string
  let behaviour: Behaviour = 'ok'
  let token = ''
  let guestUrl = ''
  let hostUrl = ''
  const jmap = async (using: string[], calls: unknown[][], user = ALICE) => {
    const res = await fetch(`${s.url}/jmap/api`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        using,
        methodCalls: calls.map(([n, a], i) => [n, { accountId, ...(a as Json) }, `c${i}`]),
      }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).methodResponses.map((r: Json[]) => r[1]) as Json[]
  }
  const one = async (name: string, args: Json, using = BOOKING) => (await jmap(using, [[name, args]]))[0] as Json
  const queued = async () => {
    const queue = s.server.services.get(queueStoreRef)
    const { items } = await queue.list({}, { limit: 100 })
    return Promise.all(
      items.map(async (i) => {
        const raw = await text(await queue.body(i.id))
        return { to: i.rcpts.map((r) => r.address.address), body: `${raw}\n${calendarPart(raw)}` }
      }),
    )
  }
  /** Every calendar object of Alice as her CalDAV client reads it (RFC 4791 §7.8), unescaped from its XML. */
  const calDav = async () => {
    const res = await fetch(`${s.url}/dav/calendars/${accountId}/`, {
      method: 'REPORT',
      headers: {
        authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`,
        'content-type': 'application/xml',
        depth: '1',
      },
      body: '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>',
    })
    assert.equal(res.status, 207)
    return (await res.text())
      .replaceAll('&#13;', '\r')
      .replaceAll(/\r\n[ \t]/g, '')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
  }
  const signIn = async (user: { username: string; password: string }) => {
    const res = await fetch(`${s.url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(user),
    })
    assert.equal(res.status, 200)
    const cookie = res.headers.get('set-cookie')?.split(';')[0] as string
    assert.match(cookie, /^__Host-haraka_session=/)
    return cookie
  }
  const page = () =>
    one('BookingPage/set', {
      create: {
        v: {
          slug: 'alice-video',
          title: 'Intro call',
          shownAs: 'Alice Example',
          hours: { mo: [{ start: '09:00', end: '17:00' }] },
          timeZone: 'Etc/UTC',
          minNotice: 0,
          location: 'https://meet.example/alice',
          video: true,
          notifyOwner: true,
        },
      },
    })
  const book = (start: string, email: string) =>
    fetch(`${s.url}/book/alice-video/book`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ start, name: 'Vera Visitor', email }),
    })

  before(async () => {
    s = await start(fakeProvider(() => behaviour))
    const session = (await (
      await fetch(`${s.url}/jmap/session`, {
        headers: { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` },
      })
    ).json()) as Json
    accountId = session.primaryAccounts['https://harakamail.com/jmap/booking']
    assert.equal(session.capabilities['https://harakamail.com/jmap/booking'].videoProvider, 'fake')
    const made = await page()
    assert.ok(made.created.v)
  })
  after(async () => {
    await s?.close()
  })

  it('gives the owner the host link in the event and the guest the guest link everywhere else', async () => {
    const slots = (await (await fetch(`${s.url}/book/alice-video/slots`)).json()) as Json
    assert.equal(slots.page.video, true)
    const res = await book('2026-03-02T09:00:00Z', 'vera@remote.test')
    assert.equal(res.status, 201)
    const b = (await res.json()) as Json
    token = b.url.slice(b.url.lastIndexOf('/') + 1)
    guestUrl = `${s.url}/book/alice-video/j/${token}`
    hostUrl = `${s.url}/book/alice-video/h/${token}`
    assert.equal(b.videoUrl, guestUrl)

    // the owner's event: the host link only, in the call's location and in the description
    const events = (await one('CalendarEvent/query', { filter: { inCalendars: null } }, CALENDARS)).ids as string[]
    const event = (await one('CalendarEvent/get', { ids: events }, CALENDARS)).list[0] as Json
    assert.equal(event.virtualLocations.video.uri, hostUrl)
    assert.equal(event.virtualLocations.v.uri, 'https://meet.example/alice')
    assert.match(event.description, new RegExp(`Video call: ${hostUrl.replaceAll('.', '\\.')}`))
    assert.ok(!JSON.stringify(event).includes('/j/'), 'the guest link is in the event')
    // the owner's CalDAV client reads the same
    const exported = await calDav()
    assert.match(exported, new RegExp(`CONFERENCE;JSID=video:${hostUrl.replaceAll('.', '\\.')}\r\n`))
    assert.ok(exported.includes(`Video call: ${hostUrl}`), exported)
    assert.ok(!exported.includes('/j/'), 'the guest link is in the CalDAV export')

    // the visitor's page, its JSON and its calendar file
    const info = (await (await fetch(`${s.url}/book/alice-video/b/${token}/info`)).json()) as Json
    assert.equal(info.booking.videoUrl, guestUrl)
    assert.ok(!JSON.stringify(info).includes('/h/'), "the host link is in the visitor's JSON")
    // RFC 5545 §3.1 folds long lines: unfold before reading the URL
    const ics = (await (await fetch(`${s.url}/book/alice-video/b/${token}/event.ics`)).text()).replaceAll(
      /\r\n[ \t]/g,
      '',
    )
    assert.match(ics, new RegExp(`LOCATION:${guestUrl.replaceAll('.', '\\.')}\r\n`))
    assert.match(ics, new RegExp(`URL:${guestUrl.replaceAll('.', '\\.')}\r\n`))
    assert.ok(!ics.includes('/h/'), ics)

    // the invitation: its CONFERENCE and its description say the guest link
    const mail = await queued()
    const invite = mail.find((m) => m.to.includes('vera@remote.test'))
    assert.match(invite?.body ?? '', /METHOD:REQUEST/)
    assert.match(invite?.body ?? '', new RegExp(`CONFERENCE[^:]*:${guestUrl.replaceAll('.', '\\.')}\r?\n`))
    assert.ok(invite?.body.includes(`Video call: ${guestUrl}`), 'the invitation says the guest link')
    assert.ok(!invite?.body.includes('/h/'), 'the invitation carries the host link')
    // the owner's own link to host the call, in their bookings
    const list = await one('Booking/get', {})
    assert.equal(list.list[0].hostUrl, hostUrl)
  })

  it('lets a guest in inside the booking window, and tells them otherwise', async () => {
    const get = (p: string, headers: Record<string, string> = {}) =>
      fetch(`${s.url}${p}`, { headers, redirect: 'manual' })
    // the booking runs 09:00-09:30 UTC; the clock stands at 06:00
    const early = await get(`/book/alice-video/j/${token}`)
    assert.equal(early.status, 403)
    assert.match(await early.text(), /video call is not open yet/)
    const notYet = await get(`/book/alice-video/j/${token}`, { 'accept-language': 'fr' })
    assert.match(await notYet.text(), /pas encore ouvert/)
    s.clock.now = () => Date.UTC(2026, 2, 2, 8, 55)
    const open = await get(`/book/alice-video/j/${token}`)
    assert.equal(open.status, 302)
    assert.equal(open.headers.get('location'), `https://meet.example/guest/${token.slice(0, 22)}`)
    s.clock.now = () => Date.UTC(2026, 2, 2, 10, 31)
    const late = await get(`/book/alice-video/j/${token}`)
    assert.equal(late.status, 403)
    assert.match(await late.text(), /video call has ended/)
    const french = await get(`/book/alice-video/j/${token}`, { 'accept-language': 'fr-CA' })
    assert.equal(french.status, 403)
    assert.equal(french.headers.get('content-language'), 'fr-CA')
    const page = await french.text()
    assert.match(page, /<html lang="fr-CA">/)
    assert.match(page, /<p>L’appel vidéo de cette réunion est terminé\.<\/p>/)
  })

  it('leads the owner to host, and nobody else', async () => {
    const get = (p: string, cookie?: string) =>
      fetch(`${s.url}${p}`, { headers: cookie ? { cookie } : {}, redirect: 'manual' })
    const signedOut = await get(`/book/alice-video/h/${token}`)
    assert.equal(signedOut.status, 302)
    assert.equal(
      signedOut.headers.get('location'),
      `/webmail/?return=${encodeURIComponent(`/book/alice-video/h/${token}`)}`,
    )
    const bob = await signIn(BOB)
    const other = await get(`/book/alice-video/h/${token}`, bob)
    assert.equal(other.status, 403)
    assert.match(await other.text(), /Only Alice Example can host this meeting/)
    const french = await fetch(`${s.url}/book/alice-video/h/${token}`, {
      headers: { cookie: bob, 'accept-language': 'fr-CA' },
      redirect: 'manual',
    })
    assert.match(await french.text(), /Cette réunion ne peut être animée que par Alice Example\./)
    const alice = await signIn(ALICE)
    const owner = await get(`/book/alice-video/h/${token}`, alice)
    assert.equal(owner.status, 302)
    assert.equal(owner.headers.get('location'), `https://meet.example/host/${token.slice(0, 22)}`)
  })

  it('answers the same 404 for a bad link, an unknown page and a cancelled booking', async () => {
    const forged = `${token.slice(0, 22)}${'A'.repeat(22)}`
    for (const p of [
      `/book/alice-video/j/${forged}`,
      `/book/alice-video/h/${forged}`,
      `/book/alice-video/j/short`,
      `/book/alice-nobody/j/${token}`,
      `/book/alice-nobody/h/${token}`,
    ])
      assert.equal((await fetch(`${s.url}${p}`, { redirect: 'manual' })).status, 404, p)
    const cancelled = await fetch(`${s.url}/book/alice-video/b/${token}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(cancelled.status, 200)
    for (const p of [`/book/alice-video/j/${token}`, `/book/alice-video/h/${token}`])
      assert.equal((await fetch(`${s.url}${p}`, { redirect: 'manual' })).status, 404, p)
  })

  it('keeps the same links when the visitor moves or cancels the booking', async () => {
    s.clock.now = () => NOW
    const res = await book('2026-03-02T10:00:00Z', 'mover@remote.test')
    assert.equal(res.status, 201)
    const b = (await res.json()) as Json
    const t = b.url.slice(b.url.lastIndexOf('/') + 1)
    const before = (await (await fetch(`${s.url}/book/alice-video/b/${t}/info`)).json()) as Json
    assert.equal(before.booking.videoUrl, `${s.url}/book/alice-video/j/${t}`)
    const moved = await fetch(`${s.url}/book/alice-video/b/${t}/reschedule`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ start: '2026-03-02T10:30:00Z' }),
    })
    assert.equal(moved.status, 200)
    assert.equal(((await moved.json()) as Json).videoUrl, before.booking.videoUrl)
    const events = (await one('CalendarEvent/query', { filter: { inCalendars: null } }, CALENDARS)).ids as string[]
    const all = (await one('CalendarEvent/get', { ids: events }, CALENDARS)).list as Json[]
    const event = all.find((e) => e.description.includes(`/b/${t}`))
    assert.equal(event?.virtualLocations.video.uri, `${s.url}/book/alice-video/h/${t}`)
    const mail = (await queued()).filter((m) => m.to.includes('mover@remote.test'))
    assert.ok(mail.length >= 2, 'an invitation and its update')
    for (const m of mail) {
      assert.ok(!m.body.includes('/h/'), m.body)
      assert.ok(m.body.includes(`/book/alice-video/j/${t}`), m.body)
    }
    const cancelled = await fetch(`${s.url}/book/alice-video/b/${t}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(cancelled.status, 200)
    const cancel = (await queued()).find((m) => m.to.includes('mover@remote.test') && /METHOD:CANCEL/.test(m.body))
    assert.ok(cancel, 'a cancellation')
    assert.ok(!cancel.body.includes('/h/'), cancel.body)
  })

  it('books without video when the provider cannot serve a meeting, and says so', async () => {
    s.clock.now = () => NOW
    behaviour = 'no-meeting'
    const res = await book('2026-03-02T11:00:00Z', 'off@remote.test')
    assert.equal(res.status, 201)
    assert.equal(((await res.json()) as Json).videoUrl, null)
    behaviour = 'bad-paths'
    const off = await book('2026-03-02T11:30:00Z', 'off2@remote.test')
    assert.equal(off.status, 201)
    assert.equal(((await off.json()) as Json).videoUrl, null)
    behaviour = 'ok'
    const warnings = s.logs.filter((l) => /gave page alice-video no meeting/.test(l.msg))
    assert.equal(warnings.length, 2, JSON.stringify(s.logs.map((l) => l.msg)))
    assert.match(warnings[0]?.msg ?? '', /room service is down/)
    assert.match(warnings[1]?.msg ?? '', /join paths are not/)
  })

  it('answers 503 when the provider cannot join, and never redirects elsewhere', async () => {
    s.clock.now = () => NOW
    const res = await book('2026-03-02T12:00:00Z', 'down@remote.test')
    assert.equal(res.status, 201)
    const b = (await res.json()) as Json
    const t = b.url.slice(b.url.lastIndexOf('/') + 1)
    behaviour = 'no-join'
    s.clock.now = () => Date.UTC(2026, 2, 2, 12, 0)
    const refused = await fetch(`${s.url}/book/alice-video/j/${t}`, { redirect: 'manual' })
    assert.equal(refused.status, 503)
    assert.match(await refused.text(), /could not be started/)
    // a URL that is not one is refused the same way: never a redirect elsewhere
    behaviour = 'bad-join-url'
    const elsewhere = await fetch(`${s.url}/book/alice-video/j/${t}`, { redirect: 'manual' })
    assert.equal(elsewhere.status, 503)
    assert.equal(elsewhere.headers.get('location'), null)
    behaviour = 'ok'
  })
})

describe('two video providers', () => {
  it('fail the start, naming both', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'booking-video-dup-'))
    try {
      const dir = path.join(root, 'config')
      await mkdir(dir)
      const provider: VideoProvider = {
        id: 'a',
        meeting: async () => ({ hostPath: '', guestPath: '' }),
        join: async () => '',
      }
      const files = {
        services: 'store\nauth\n',
        'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n',
        'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
        'log.ini': '[main]\nlevel=warn\n',
        'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n`,
        plugins: 'jitsi\nzoom\n',
      }
      for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
      const make = (name: string) =>
        definePlugin({
          name,
          setup(env) {
            env.provideService(videoProviderRef, provider)
          },
        })
      await assert.rejects(
        createServer({ config: { dir }, plugins: [make('jitsi'), make('zoom')] }),
        (err: unknown) =>
          err instanceof Error && err.message === 'service video.provider is provided by jitsi and zoom',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
