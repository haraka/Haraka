import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, it } from 'node:test'
import {
  clockServiceRef,
  joinPaths,
  type LogRecord,
  type Server,
  VideoProviderError,
  type VideoBooking,
  type VideoProvider,
  type VideoRole,
  videoProviderRef,
} from 'haraka'
import { queueStoreRef } from 'haraka/queue'
import { directoryServiceRef } from 'haraka/sasl'
import { createServer } from 'haraka-suite'

const ALICE = { username: 'alice@cal.test', password: 'alice-cal-password' }
const BOB = { username: 'bob@cal.test', password: 'bob-cal-password' }
// Monday 2 March 2026, 06:00 UTC
const NOW = Date.UTC(2026, 2, 2, 6, 0)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const BOOKING = 'https://harakamail.com/jmap/booking'
const VIDEO = 'harakamail.com:video'
const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
const PUBLIC_URL = 'https://public.example'
const OWN = 'mail.cal.test'

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

/** The iMIP message's text/calendar part, decoded (RFC 6047 §2.4) and unfolded (RFC 5545 §3.1). */
function calendarPart(raw: string): string {
  const at = raw.indexOf('Content-Type: text/calendar')
  if (at < 0) return ''
  const body = raw.slice(raw.indexOf('\r\n\r\n', at) + 4)
  const decoded = Buffer.from(body.slice(0, body.indexOf('\r\n--')), 'base64').toString('utf8')
  return decoded.replaceAll(/\r\n[ \t]/g, '')
}

type Behaviour = 'ok' | 'no-meeting' | 'no-join' | 'bad-join-url'

const provider = (behaviour: () => Behaviour): VideoProvider => ({
  id: 'fake',
  async meeting(b: VideoBooking) {
    if (behaviour() === 'no-meeting') throw new VideoProviderError('unavailable', 'the room service is down')
    return joinPaths(b.slug, b.token)
  },
  async join(b: VideoBooking, role: VideoRole) {
    if (behaviour() === 'no-join') throw new Error('the room service is down')
    if (behaviour() === 'bad-join-url') return 'javascript:alert(1)'
    return `https://meet.example/${role}/${b.id}`
  },
})

interface Suite {
  readonly server: Server
  readonly port: number
  readonly logs: LogRecord[]
  readonly clock: { now(): number }
  close(): Promise<void>
}

/** The real server with the store, auth, JMAP, DAV (the scheduler) and the webmail. */
async function start(video: VideoProvider | undefined, publicUrl?: string): Promise<Suite> {
  const root = await mkdtemp(path.join(tmpdir(), 'event-video-'))
  const dir = path.join(root, 'config')
  const assets = path.join(root, 'webmail')
  await mkdir(dir)
  await mkdir(assets)
  await writeFile(path.join(assets, 'index.html'), '<!doctype html><title>webmail</title>')
  await writeFile(path.join(assets, 'book.html'), '<!doctype html><title>book</title>')
  const files: Record<string, string> = {
    services: 'store\nauth\njmap\ndav\nwebmail\n',
    'dav.ini': '[main]\nallow_insecure=true\n',
    'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n[sharing]\ndirectory_book=false\n',
    'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
    'jmap.ini': `[main]\nallow_insecure=true\n${publicUrl ? `public_url=${publicUrl}\n` : ''}[booking]\nper_ip=0\nper_page=0\n`,
    'webmail.ini': `[main]\nassets=${assets}\n`,
    'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
    'log.ini': '[main]\nlevel=warn\n',
    me: `${OWN}\n`,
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
    services: [{ ref: clockServiceRef, impl: clock }, ...(video ? [{ ref: videoProviderRef, impl: video }] : [])],
  }).catch(async (err: unknown) => {
    await rm(root, { recursive: true, force: true })
    throw err
  })
  await server.listen()
  return {
    server,
    port: Number(server.http?.port),
    logs,
    clock,
    close: async () => {
      await server.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

const basic = (u: { username: string; password: string }) =>
  `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

/** One HTTP request with an explicit Host header: fetch cannot send one to 127.0.0.1. */
const call = (
  s: Suite,
  host: string,
  method: string,
  p: string,
  o: { body?: unknown; headers?: Record<string, string> } = {},
) =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>(
    (resolve, reject) => {
      const payload = o.body === undefined ? undefined : JSON.stringify(o.body)
      const req = request(
        {
          host: '127.0.0.1',
          port: s.port,
          path: p,
          method,
          headers: { host, ...(payload ? { 'content-type': 'application/json' } : {}), ...o.headers },
        },
        (res) => {
          void text(res).then((t) => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: t }), reject)
        },
      )
      req.on('error', reject)
      req.end(payload)
    },
  )

/** Alice's and Bob's JMAP, the join links and the mail the server queued, on one running server. */
function client(s: () => Suite) {
  const accounts: Record<string, string> = {}
  const url = () => `http://127.0.0.1:${s().port}`
  const jmap = async (user: typeof ALICE, calls: unknown[][], host = `127.0.0.1:${s().port}`) => {
    const res = await call(s(), host, 'POST', '/jmap/api', {
      headers: { authorization: basic(user) },
      body: {
        using: [...CALENDARS, BOOKING],
        methodCalls: calls.map(([n, a], i) => [n, { accountId: accounts[user.username], ...(a as Json) }, `c${i}`]),
      },
    })
    assert.equal(res.status, 200, res.text)
    return (JSON.parse(res.text) as Json).methodResponses.map((r: Json[]) => r[1]) as Json[]
  }
  const one = async (name: string, args: Json, user = ALICE, host?: string) =>
    (await jmap(user, [[name, args]], host))[0] as Json
  const session = async (user = ALICE) => {
    const res = await fetch(`${url()}/jmap/session`, { headers: { authorization: basic(user) } })
    const body = (await res.json()) as Json
    accounts[user.username] = body.primaryAccounts[BOOKING]
    return body
  }
  const calendarId = async (user = ALICE) =>
    ((await one('Calendar/get', { properties: ['id', 'isDefault'] }, user)).list as Json[]).find((c) => c.isDefault)
      ?.id as string
  const bobAsGuest = {
    participants: {
      bob: {
        '@type': 'Participant',
        name: 'Bob',
        email: 'bob@cal.test',
        calendarAddress: 'mailto:bob@cal.test',
        roles: { attendee: true },
        expectReply: true,
      },
    },
  }
  const veraAsGuest = {
    participants: {
      vera: {
        '@type': 'Participant',
        email: 'vera@remote.test',
        calendarAddress: 'mailto:vera@remote.test',
        roles: { attendee: true },
        expectReply: true,
      },
    },
  }
  const create = async (extra: Json = {}, host?: string) => {
    const cal = await calendarId()
    return one(
      'CalendarEvent/set',
      {
        sendSchedulingMessages: true,
        create: {
          e: {
            calendarIds: { [cal]: true },
            title: 'Planning',
            start: '2026-03-02T09:00:00',
            timeZone: 'Etc/UTC',
            duration: 'PT30M',
            ...extra,
          },
        },
      },
      ALICE,
      host,
    )
  }
  const get = async (id: string, user = ALICE) =>
    ((await one('CalendarEvent/get', { ids: [id] }, user)).list as Json[])[0] as Json
  const update = (id: string, patch: Json, host?: string) =>
    one('CalendarEvent/set', { sendSchedulingMessages: true, update: { [id]: patch } }, ALICE, host)
  const queued = async () => {
    const queue = s().server.services.get(queueStoreRef)
    const { items } = await queue.list({}, { limit: 100 })
    return Promise.all(
      items.map(async (i) => {
        const raw = await text(await queue.body(i.id))
        return { to: i.rcpts.map((r) => r.address.address), body: `${raw}\n${calendarPart(raw)}` }
      }),
    )
  }
  const calDav = async () => {
    const res = await fetch(`${url()}/dav/calendars/${accounts[ALICE.username]}/`, {
      method: 'REPORT',
      headers: { authorization: basic(ALICE), 'content-type': 'application/xml', depth: '1' },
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
  const signIn = async (user: typeof ALICE) => {
    const res = await fetch(`${url()}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(user),
    })
    assert.equal(res.status, 200)
    return res.headers.get('set-cookie')?.split(';')[0] as string
  }
  const visit = (p: string, cookie?: string) =>
    fetch(`${url()}${p}`, { headers: cookie ? { cookie } : {}, redirect: 'manual' })
  return {
    accounts,
    jmap,
    one,
    session,
    calendarId,
    create,
    get,
    update,
    queued,
    calDav,
    signIn,
    visit,
    bobAsGuest,
    veraAsGuest,
    url,
  }
}

const hostPath = (e: Json) => new URL(e.virtualLocations.video.uri).pathname as string
const tokenOf = (e: Json) => hostPath(e).slice(hostPath(e).lastIndexOf('/') + 1)
const guestPath = (e: Json) => hostPath(e).replace('/h/', '/j/')
const escaped = (s: string) => s.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')

describe('an event with a video provider loaded', () => {
  let s: Suite
  let behaviour: Behaviour = 'ok'
  const c = client(() => s)
  let event: Json
  let eventId: string
  let token: string

  before(async () => {
    s = await start(provider(() => behaviour))
    await c.session(ALICE)
    await c.session(BOB)
  })
  after(async () => {
    await s?.close()
  })

  it('tells the webmail whether a new meeting may get a video call', async () => {
    const cap = (await c.session(ALICE)).capabilities[BOOKING]
    assert.equal(cap.videoProvider, 'fake')
    assert.equal(cap.videoCalls, true)
    const dir = s.server.services.get(directoryServiceRef)
    const domain = (await dir.domain('cal.test')) as NonNullable<Awaited<ReturnType<typeof dir.domain>>>
    await dir.admin?.upsertDomain({ ...domain, videoCalls: false })
    assert.equal((await c.session(ALICE)).capabilities[BOOKING].videoCalls, false)
    assert.equal((await c.session(ALICE)).capabilities[BOOKING].videoProvider, 'fake')
    await dir.admin?.upsertDomain(domain)
    assert.equal((await c.session(ALICE)).capabilities[BOOKING].videoCalls, true)
  })

  it('mints a video call by default for a new event with an invitee, and none without one', async () => {
    const made = await c.create(c.veraAsGuest)
    assert.ok(made.created.e, JSON.stringify(made))
    eventId = made.created.e.id
    // the response tells the client what the server added
    assert.match(made.created.e.virtualLocations.video.uri, /\/book\/ev\/h\//)
    assert.equal(made.created.e[VIDEO], true)
    event = await c.get(eventId)
    assert.equal(event[VIDEO], true)
    assert.equal(event.virtualLocations.video['@type'], 'VirtualLocation')
    assert.match(hostPath(event), /^\/book\/ev\/h\/[A-Za-z0-9_.-]+$/)
    assert.ok(event.virtualLocations.video.uri.startsWith(`http://127.0.0.1:${s.port}/book/ev/h/`))
    assert.ok(event.description.includes(`Video call: ${event.virtualLocations.video.uri}`), event.description)
    token = tokenOf(event)

    const solo = await c.create({ title: 'Solo' })
    assert.ok(solo.created.e)
    const alone = await c.get(solo.created.e.id)
    assert.equal(alone.virtualLocations, undefined)
    assert.equal(alone[VIDEO], undefined)
    // the organizer alone among the participants is no invitee
    const mine = await c.create({
      title: 'Me only',
      participants: {
        me: {
          '@type': 'Participant',
          email: 'alice@cal.test',
          calendarAddress: 'mailto:alice@cal.test',
          roles: { owner: true, attendee: true },
        },
      },
    })
    assert.equal((await c.get(mine.created.e.id)).virtualLocations, undefined)
  })

  it('honours an explicit choice either way, and stores no vendor flag', async () => {
    const off = await c.create({ ...c.veraAsGuest, title: 'Unticked', [VIDEO]: false })
    const unticked = await c.get(off.created.e.id)
    assert.equal(unticked.virtualLocations, undefined)
    assert.equal(unticked[VIDEO], undefined)
    const on = await c.create({ title: 'Ticked', [VIDEO]: true })
    const ticked = await c.get(on.created.e.id)
    assert.match(hostPath(ticked), /^\/book\/ev\/h\//)
    // a guest link for a meeting with nobody invited is still a meeting the owner can host
    assert.equal(ticked[VIDEO], true)
    const exported = await c.calDav()
    assert.ok(!exported.includes('harakamail.com:video'), 'the request flag is stored')
    assert.ok(!exported.includes('X-HARAKAMAIL-VIDEO'), 'the request flag is stored')
  })

  it('keeps the host link in the owner’s event and CalDAV export, and the guest link in everything sent', async () => {
    const exported = await c.calDav()
    const host = event.virtualLocations.video.uri as string
    assert.match(exported, new RegExp(`CONFERENCE;JSID=video:${escaped(host)}\r\n`))
    assert.ok(exported.includes(`Video call: ${host}`), exported)
    assert.ok(!exported.includes('/book/ev/j/'), 'the guest link is in the CalDAV export')
    const mail = (await c.queued()).filter(
      (m) => m.to.includes('vera@remote.test') && m.body.includes(host.replace('/h/', '/j/')),
    )
    assert.equal(mail.length, 1)
    const invite = mail[0]?.body ?? ''
    assert.match(invite, /METHOD:REQUEST/)
    const guest = host.replace('/h/', '/j/')
    assert.match(invite, new RegExp(`CONFERENCE[^:]*:${escaped(guest)}\r?\n`))
    assert.ok(invite.includes(`Video call: ${guest}`), 'the invitation says the guest link')
    assert.ok(!invite.includes('/book/ev/h/'), 'the invitation carries the host link')
    assert.ok(!invite.includes(token) || invite.includes(`/j/${token}`))
  })

  it('gives a local invitee the guest link in their own copy of the event', async () => {
    const made = await c.create({ ...c.bobAsGuest, title: 'With Bob' })
    const mine = await c.get(made.created.e.id)
    const ids = ((await c.one('CalendarEvent/query', { filter: { text: 'With Bob' } }, BOB)).ids ?? []) as string[]
    assert.equal(ids.length, 1, 'bob has the event')
    const copy = await c.get(ids[0] as string, BOB)
    assert.equal(copy.virtualLocations.video.uri, mine.virtualLocations.video.uri.replace('/h/', '/j/'))
    assert.equal(copy[VIDEO], undefined)
    assert.ok(!JSON.stringify(copy).includes('/book/ev/h/'), 'the host link reached the invitee')
  })

  it('lets a guest in from 15 minutes before the start to an hour after the end, and says why not otherwise', async () => {
    const start = Date.UTC(2026, 2, 2, 9, 0)
    const end = start + 30 * MINUTE
    const at = async (t: number) => {
      s.clock.now = () => t
      return c.visit(guestPath(event))
    }
    const early = await at(start - 15 * MINUTE - 1)
    assert.equal(early.status, 403)
    assert.match(await early.text(), /video call is not open yet/)
    const open = await at(start - 15 * MINUTE)
    assert.equal(open.status, 302)
    assert.equal(open.headers.get('location'), `https://meet.example/guest/${token.split('.').pop()?.slice(0, 22)}`)
    assert.equal((await at(end + HOUR)).status, 302)
    const late = await at(end + HOUR + 1)
    assert.equal(late.status, 403)
    assert.match(await late.text(), /video call has ended/)
    s.clock.now = () => NOW
  })

  it('leads the owner to host through a signed-in session, and nobody else', async () => {
    const signedOut = await c.visit(hostPath(event))
    assert.equal(signedOut.status, 302)
    assert.equal(signedOut.headers.get('location'), `/webmail/?return=${encodeURIComponent(hostPath(event))}`)
    const other = await c.visit(hostPath(event), await c.signIn(BOB))
    assert.equal(other.status, 403)
    assert.match(await other.text(), /Only its owner can host this meeting/)
    const owner = await c.visit(hostPath(event), await c.signIn(ALICE))
    assert.equal(owner.status, 302)
    assert.equal(owner.headers.get('location'), `https://meet.example/host/${token.split('.').pop()?.slice(0, 22)}`)
    // the host may join well before the window opens
    const early = await c.visit(hostPath(event), await c.signIn(ALICE))
    assert.equal(early.status, 302)
  })

  it('answers the same 404 for a forged, cut, foreign or moved token', async () => {
    const [account, uid, secret] = token.split('.') as [string, string, string]
    const forged = `${account}.${uid}.${secret.slice(0, 22)}${'A'.repeat(22)}`
    const other = await c.create({ ...c.veraAsGuest, title: 'Other' })
    const otherEvent = await c.get(other.created.e.id)
    const [, otherUid] = tokenOf(otherEvent).split('.') as [string, string, string]
    const graft = `${account}.${otherUid}.${secret}`
    const nobody = `${Buffer.from('nobody').toString('base64url')}.${uid}.${secret}`
    const probes = [forged, graft, nobody, `${account}.${uid}`, 'short', `${account}.${uid}.${secret}x`, '..']
    for (const t of probes)
      for (const role of ['j', 'h']) assert.equal((await c.visit(`/book/ev/${role}/${t}`)).status, 404, `${role} ${t}`)
    // the page's own routes answer likewise
    for (const p of [`/book/ev`, `/book/ev/`, `/book/ev/b/${token}`, `/book/ev/slots`])
      assert.equal((await c.visit(p)).status, 404, p)
    const body = await (await c.visit(`/book/ev/j/${forged}`)).text()
    assert.ok(!body.includes('Planning') && !body.includes('Alice'), body)
  })

  it('refuses a link whose signature is not the server’s, whoever wrote it into an event', async () => {
    // an invitee who knows a meeting's room id writes a link of their own with it into their own event
    const roomId = token.split('.')[2]?.slice(0, 22)
    const bob = c.accounts[BOB.username] as string
    const uid = 'crafted-by-bob@cal.test'
    const forged = `${Buffer.from(bob).toString('base64url')}.${Buffer.from(uid).toString('base64url')}.${roomId}${'A'.repeat(22)}`
    const cal = await c.calendarId(BOB)
    const made = await c.one(
      'CalendarEvent/set',
      {
        create: {
          e: {
            calendarIds: { [cal]: true },
            uid,
            title: 'Crafted',
            start: '2026-03-02T09:00:00',
            timeZone: 'Etc/UTC',
            duration: 'PT30M',
            virtualLocations: { video: { '@type': 'VirtualLocation', uri: `${c.url()}/book/ev/h/${forged}` } },
          },
        },
      },
      BOB,
    )
    assert.ok(made.created.e, JSON.stringify(made))
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 0)
    const cookie = await c.signIn(BOB)
    for (const [role, ck] of [
      ['j', undefined],
      ['h', cookie],
    ] as const)
      assert.equal((await c.visit(`/book/ev/${role}/${forged}`, ck)).status, 404, role)
    s.clock.now = () => NOW
  })

  it('keeps the same link when the event moves, and moves the window with it', async () => {
    const later = Date.UTC(2026, 2, 3, 14, 0)
    s.clock.now = () => later - 5 * MINUTE
    assert.equal((await c.visit(guestPath(event))).status, 403, 'the old window is not open at the new time')
    const moved = await c.update(eventId, { start: '2026-03-03T14:00:00' })
    assert.ok(moved.updated[eventId] !== undefined, JSON.stringify(moved))
    const after = await c.get(eventId)
    assert.equal(after.virtualLocations.video.uri, event.virtualLocations.video.uri)
    assert.equal((await c.visit(guestPath(event))).status, 302)
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 5)
    const old = await c.visit(guestPath(event))
    assert.equal(old.status, 403)
    assert.match(await old.text(), /not open yet/)
    s.clock.now = () => NOW
    const sent = (await c.queued()).filter((m) => m.to.includes('vera@remote.test'))
    const update = sent.find((m) => /DTSTART[^:]*:20260303T140000/.test(m.body))
    assert.ok(update, 'the update went to the invitee')
    assert.ok(update.body.includes(guestPath(event)) && !update.body.includes('/book/ev/h/'), update.body)
    // a title-only change keeps it too
    await c.update(eventId, { title: 'Planning (renamed)' })
    assert.equal((await c.get(eventId)).virtualLocations.video.uri, event.virtualLocations.video.uri)
  })

  it('kills both links when the video call is unticked, and a new one is a new link', async () => {
    const made = await c.create({ ...c.veraAsGuest, title: 'Untick me' })
    const id = made.created.e.id as string
    const first = await c.get(id)
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 0)
    const alice = await c.signIn(ALICE)
    assert.equal((await c.visit(guestPath(first))).status, 302)
    assert.equal((await c.visit(hostPath(first), alice)).status, 302)
    const off = await c.update(id, { [VIDEO]: false })
    assert.ok(off.updated[id] !== undefined, JSON.stringify(off))
    const after = await c.get(id)
    assert.equal(after.virtualLocations, undefined)
    assert.equal(after[VIDEO], undefined)
    assert.ok(!(after.description ?? '').includes('Video call'), after.description)
    for (const p of [guestPath(first), hostPath(first)]) assert.equal((await c.visit(p, alice)).status, 404, p)
    const on = await c.update(id, { [VIDEO]: true })
    assert.ok(on.updated[id] !== undefined, JSON.stringify(on))
    const again = await c.get(id)
    assert.notEqual(tokenOf(again), tokenOf(first))
    assert.equal((await c.visit(guestPath(first))).status, 404)
    assert.equal((await c.visit(guestPath(again))).status, 302)
    // a patch that leaves the video call alone keeps it
    await c.update(id, { title: 'Still here' })
    assert.equal(tokenOf(await c.get(id)), tokenOf(again))
    s.clock.now = () => NOW
  })

  it('writes the call’s line in the organizer’s language, and unticking removes it by the address', async () => {
    const accountId = (await c.session(ALICE)).primaryAccounts[BOOKING]
    const setLanguage = async (language: string) => {
      const res = await fetch(`http://127.0.0.1:${s.port}/jmap/api`, {
        method: 'POST',
        headers: { authorization: basic(ALICE), 'content-type': 'application/json' },
        body: JSON.stringify({
          using: ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/webmail'],
          methodCalls: [['WebmailSettings/set', { accountId, update: { singleton: { language } } }, 'a']],
        }),
      })
      assert.equal(res.status, 200)
    }
    await setLanguage('fr-CA')
    try {
      const made = await c.create({ ...c.veraAsGuest, title: 'Appel' })
      const id = made.created.e.id as string
      const french = await c.get(id)
      assert.ok(
        french.description.includes(`Appel vidéo\u00a0: ${french.virtualLocations.video.uri}`),
        french.description,
      )
      assert.ok(!french.description.includes('Video call'))
      await c.update(id, { [VIDEO]: false })
      const after = await c.get(id)
      assert.equal(after.description, undefined)
      assert.equal(after.virtualLocations, undefined)
    } finally {
      await setLanguage('')
    }
  })

  it('kills both links when the event is deleted, and tells the invitee with the guest link', async () => {
    const made = await c.create({ ...c.veraAsGuest, title: 'Delete me' })
    const id = made.created.e.id as string
    const e = await c.get(id)
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 0)
    const alice = await c.signIn(ALICE)
    assert.equal((await c.visit(guestPath(e))).status, 302)
    const gone = await c.one('CalendarEvent/set', { sendSchedulingMessages: true, destroy: [id] })
    assert.deepEqual(gone.destroyed, [id])
    for (const p of [guestPath(e), hostPath(e)]) assert.equal((await c.visit(p, alice)).status, 404, p)
    const cancel = (await c.queued()).find((m) => /METHOD:CANCEL/.test(m.body) && m.body.includes('Delete me'))
    assert.ok(cancel, 'a cancellation')
    assert.ok(!cancel.body.includes('/book/ev/h/'), cancel.body)
    s.clock.now = () => NOW
  })

  it('offers no video call to a recurring event, and drops it when an event becomes one', async () => {
    const weekly = { recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly' } }
    const asked = await c.create({ ...c.veraAsGuest, ...weekly, title: 'Weekly', [VIDEO]: true })
    assert.equal(asked.notCreated.e.type, 'invalidProperties')
    assert.deepEqual(asked.notCreated.e.properties, [VIDEO])
    const quiet = await c.create({ ...c.veraAsGuest, ...weekly, title: 'Weekly quiet' })
    assert.equal((await c.get(quiet.created.e.id)).virtualLocations, undefined)
    const single = await c.create({ ...c.veraAsGuest, title: 'Becomes weekly' })
    const id = single.created.e.id as string
    const before = await c.get(id)
    assert.ok(before.virtualLocations)
    const becomes = await c.update(id, weekly)
    assert.ok(becomes.updated[id] !== undefined, JSON.stringify(becomes))
    const after = await c.get(id)
    assert.equal(after.virtualLocations, undefined)
    assert.ok(!(after.description ?? '').includes('Video call'))
    assert.equal((await c.visit(guestPath(before))).status, 404)
    const on = await c.update(id, { [VIDEO]: true })
    assert.equal(on.notUpdated[id].type, 'invalidProperties')
  })

  it('refuses a video call on an event someone else organizes, and on a bad value', async () => {
    const theirs = await c.create({
      ...c.veraAsGuest,
      title: 'Theirs',
      organizerCalendarAddress: 'mailto:vera@remote.test',
      [VIDEO]: true,
    })
    assert.equal(theirs.notCreated.e.type, 'invalidProperties')
    const bad = await c.create({ title: 'Bad', [VIDEO]: 'yes' })
    assert.equal(bad.notCreated.e.type, 'invalidProperties')
    assert.deepEqual(bad.notCreated.e.properties, [VIDEO])
  })

  it('saves the event without video, and says so, when the provider cannot serve a meeting', async () => {
    behaviour = 'no-meeting'
    const made = await c.create({ ...c.veraAsGuest, title: 'No room' })
    behaviour = 'ok'
    assert.ok(made.created.e)
    assert.equal((await c.get(made.created.e.id)).virtualLocations, undefined)
    assert.ok(
      s.logs.some((l) => /room service is down/.test(l.msg)),
      JSON.stringify(s.logs.map((l) => l.msg)),
    )
  })

  it('answers 503 when the provider cannot join, and never redirects elsewhere', async () => {
    const made = await c.create({ ...c.veraAsGuest, title: 'Provider down' })
    const e = await c.get(made.created.e.id)
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 0)
    for (const b of ['no-join', 'bad-join-url'] as const) {
      behaviour = b
      const res = await c.visit(guestPath(e))
      assert.equal(res.status, 503, b)
      assert.equal(res.headers.get('location'), null)
    }
    behaviour = 'ok'
    s.clock.now = () => NOW
  })

  it('ends the links of a cancelled event', async () => {
    const made = await c.create({ ...c.veraAsGuest, title: 'Cancelled by status' })
    const id = made.created.e.id as string
    const e = await c.get(id)
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 0)
    assert.equal((await c.visit(guestPath(e))).status, 302)
    await c.update(id, { status: 'cancelled' })
    assert.equal((await c.visit(guestPath(e))).status, 404)
    s.clock.now = () => NOW
  })

  it('leaves bookings alone: a page without video gets none from the event default', async () => {
    const made = await c.one('BookingPage/set', {
      create: {
        p: {
          slug: 'alice-plain',
          title: 'Plain',
          hours: { mo: [{ start: '09:00', end: '17:00' }] },
          timeZone: 'Etc/UTC',
          minNotice: 0,
          video: false,
        },
      },
    })
    assert.ok(made.created.p, JSON.stringify(made))
    const res = await call(s, `cal.test:${s.port}`, 'POST', '/book/alice-plain/book', {
      body: { start: '2026-03-02T10:00:00Z', name: 'Vera', email: 'v2@remote.test' },
    })
    assert.equal(res.status, 201, res.text)
    const events = (await c.one('CalendarEvent/query', { filter: { text: 'Plain' } })).ids as string[]
    const booked = await c.get(events[0] as string)
    assert.equal(booked.virtualLocations, undefined)
    assert.ok(!booked.description.includes('Video call'))
  })
})

describe('an event with no video provider, or a domain that switched video calls off', () => {
  it('has no capability, and refuses a request for one, but saves events as ever', async () => {
    const s = await start(undefined)
    const c = client(() => s)
    try {
      const cap = (await c.session(ALICE)).capabilities[BOOKING]
      assert.equal(cap.videoProvider, null)
      assert.equal(cap.videoCalls, false)
      const quiet = await c.create(c.veraAsGuest)
      assert.ok(quiet.created.e)
      assert.equal((await c.get(quiet.created.e.id)).virtualLocations, undefined)
      const asked = await c.create({ ...c.veraAsGuest, [VIDEO]: true })
      assert.equal(asked.notCreated.e.type, 'invalidProperties')
      assert.deepEqual(asked.notCreated.e.properties, [VIDEO])
      assert.equal((await c.visit('/book/ev/j/a.b.c')).status, 404)
    } finally {
      await s.close()
    }
  })

  it('adds none to a new event once the domain switched them off, and keeps those it has', async () => {
    const s = await start(provider(() => 'ok'))
    const c = client(() => s)
    try {
      await c.session(ALICE)
      const had = await c.create({ ...c.veraAsGuest, title: 'Before' })
      const dir = s.server.services.get(directoryServiceRef)
      const domain = (await dir.domain('cal.test')) as NonNullable<Awaited<ReturnType<typeof dir.domain>>>
      await dir.admin?.upsertDomain({ ...domain, videoCalls: false })
      const quiet = await c.create({ ...c.veraAsGuest, title: 'After' })
      assert.equal((await c.get(quiet.created.e.id)).virtualLocations, undefined)
      const asked = await c.create({ ...c.veraAsGuest, title: 'Asked', [VIDEO]: true })
      assert.equal(asked.notCreated.e.type, 'invalidProperties')
      // an event that has one is still editable, and the owner may untick it
      const kept = await c.get(had.created.e.id)
      assert.ok(kept.virtualLocations)
      await c.update(had.created.e.id, { title: 'Before (renamed)' })
      assert.ok((await c.get(had.created.e.id)).virtualLocations)
      await c.update(had.created.e.id, { [VIDEO]: false })
      assert.equal((await c.get(had.created.e.id)).virtualLocations, undefined)
    } finally {
      await s.close()
    }
  })
})

describe('the links of an event follow the request host when it is one of the server’s names, else public_url', () => {
  let s: Suite
  const c = client(() => s)
  const FOREIGN = 'forged.example'
  before(async () => {
    s = await start(
      provider(() => 'ok'),
      PUBLIC_URL,
    )
    await c.session(ALICE)
  })
  after(async () => {
    await s?.close()
  })

  it('names the own host in the event and the invitation of a request to an own name', async () => {
    const base = `http://${OWN}:${s.port}`
    const made = await c.create({ ...c.veraAsGuest, title: 'Own host' }, `${OWN}:${s.port}`)
    assert.ok(made.created.e, JSON.stringify(made))
    const e = await c.get(made.created.e.id)
    assert.ok(e.virtualLocations.video.uri.startsWith(`${base}/book/ev/h/`), e.virtualLocations.video.uri)
    const invite = (await c.queued()).find((m) => m.to.includes('vera@remote.test'))
    assert.ok(invite?.body.includes(`${base}/book/ev/j/`), 'the invitation has the own-host guest link')
    assert.ok(!invite?.body.includes(PUBLIC_URL), 'public_url is in the invitation')
  })

  it('names public_url for a request to any other Host', async () => {
    const made = await c.create({ ...c.veraAsGuest, title: 'Foreign host' }, `${FOREIGN}:${s.port}`)
    const e = await c.get(made.created.e.id)
    assert.ok(e.virtualLocations.video.uri.startsWith(`${PUBLIC_URL}/book/ev/h/`), e.virtualLocations.video.uri)
    assert.ok(!e.virtualLocations.video.uri.includes(FOREIGN))
    // the link works on the server's own name whatever origin it was written with
    const path = new URL(e.virtualLocations.video.uri).pathname.replace('/h/', '/j/')
    s.clock.now = () => Date.UTC(2026, 2, 2, 9, 0)
    const res = await call(s, `${OWN}:${s.port}`, 'GET', path)
    assert.equal(res.status, 302)
    s.clock.now = () => NOW
  })
})
