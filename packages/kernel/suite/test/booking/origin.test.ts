import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, it } from 'node:test'
import { clockServiceRef, joinPaths, type Server, videoProviderRef, type VideoBooking } from 'haraka'
import { queueStoreRef } from 'haraka/queue'
import { createServer } from 'haraka-suite'

const ALICE = { username: 'alice@cal.test', password: 'alice-cal-password' }
// Monday 2 March 2026, 06:00 UTC
const NOW = Date.UTC(2026, 2, 2, 6, 0)
const PUBLIC_URL = 'https://public.example'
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
  const decoded = Buffer.from(body.slice(0, body.indexOf('\r\n--')), 'base64').toString('utf8')
  return decoded.replaceAll(/\r\n[ \t]/g, '')
}

describe('booking links follow the request host when it is one of the server’s names, else public_url', () => {
  let root: string
  let server: Server
  let port: number
  let accountId: string
  const OWN = 'mail.cal.test'
  const FOREIGN = 'forged.cal.test'

  /** A request with an explicit Host header: fetch cannot send one to 127.0.0.1. */
  const call = (host: string, method: string, p: string, body?: unknown) =>
    new Promise<{ status: number; json: Json | null; text: string }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: p,
          method,
          headers: { host, ...(payload ? { 'content-type': 'application/json' } : {}) },
        },
        (res) => {
          void text(res).then((t) => {
            let json: Json | null = null
            try {
              json = JSON.parse(t) as Json
            } catch {}
            resolve({ status: res.statusCode ?? 0, json, text: t })
          }, reject)
        },
      )
      req.on('error', reject)
      req.end(payload)
    })

  const jmap = async (using: string[], name: string, args: Json) => {
    const res = await fetch(`http://127.0.0.1:${port}/jmap/api`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ using, methodCalls: [[name, { accountId, ...args }, 'c0']] }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).methodResponses[0][1] as Json
  }
  const book = (host: string, start: string, email: string) =>
    call(host, 'POST', '/book/alice-video/book', { start, name: 'Vera Visitor', email })
  const tokenOf = (url: string) => url.slice(url.lastIndexOf('/') + 1)
  const events = async () => {
    const ids = (await jmap(CALENDARS, 'CalendarEvent/query', { filter: { inCalendars: null } })).ids as string[]
    return (await jmap(CALENDARS, 'CalendarEvent/get', { ids })).list as Json[]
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

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'booking-origin-'))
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
      'jmap.ini': `[main]\nallow_insecure=true\npublic_url=${PUBLIC_URL}\n[booking]\nper_ip=0\nper_page=0\n`,
      'webmail.ini': `[main]\nassets=${assets}\n`,
      'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
      'log.ini': '[main]\nlevel=warn\n',
      me: `${OWN}\n`,
      'accounts.json': JSON.stringify({
        domains: ['cal.test'],
        accounts: [{ login: ALICE.username, password: ALICE.password }],
      }),
      'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
    }
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
    const clock = { now: (): number => NOW, monotonic: () => performance.now() }
    const provider = {
      id: 'fake',
      meeting: async (b: VideoBooking) => joinPaths(b.slug, b.token),
      join: async () => 'https://meet.example/room',
    }
    server = await createServer({
      config: { dir },
      services: [
        { ref: clockServiceRef, impl: clock },
        { ref: videoProviderRef, impl: provider },
      ],
    })
    await server.listen()
    port = Number(server.http?.port)
    const session = (await (
      await fetch(`http://127.0.0.1:${port}/jmap/session`, {
        headers: { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` },
      })
    ).json()) as Json
    accountId = session.primaryAccounts['https://harakamail.com/jmap/booking']
    const made = await jmap(BOOKING, 'BookingPage/set', {
      create: {
        v: {
          slug: 'alice-video',
          title: 'Intro call',
          hours: { mo: [{ start: '09:00', end: '17:00' }] },
          timeZone: 'Etc/UTC',
          minNotice: 0,
          video: true,
          notifyOwner: true,
        },
      },
    })
    assert.ok(made.created.v)
  })
  after(async () => {
    await server?.close()
    await rm(root, { recursive: true, force: true })
  })

  it('puts the booking, its event and its invitation on the host of a request to an own name', async () => {
    const base = `http://${OWN}:${port}`
    const res = await book(`${OWN}:${port}`, '2026-03-02T09:00:00Z', 'own@remote.test')
    assert.equal(res.status, 201, res.text)
    const b = res.json as Json
    assert.match(b.url, new RegExp(`^${base}/book/alice-video/b/[A-Za-z0-9_-]{44}$`))
    assert.equal(b.videoUrl, `${base}/book/alice-video/j/${tokenOf(b.url)}`)
    const event = (await events()).find((e) => e.description.includes(b.url))
    assert.equal(event?.virtualLocations.video.uri, `${base}/book/alice-video/h/${tokenOf(b.url)}`)
    assert.match(event?.description, new RegExp(`Cancel or reschedule: ${b.url.replaceAll('.', '\\.')}`))
    const invite = (await queued()).find((m) => m.to.includes('own@remote.test'))
    assert.ok(invite?.body.includes(b.url), 'the invitation carries the own-host link')
    assert.ok(invite?.body.includes(b.videoUrl), 'the invitation carries the own-host guest video link')
    assert.ok(!invite?.body.includes(PUBLIC_URL), 'public_url is not in the invitation')

    const info = await call(`${OWN}:${port}`, 'GET', `/book/alice-video/b/${tokenOf(b.url)}/info`)
    assert.equal(info.json?.booking.url, b.url)
    const moved = await call(`${OWN}:${port}`, 'POST', `/book/alice-video/b/${tokenOf(b.url)}/reschedule`, {
      start: '2026-03-02T09:30:00Z',
    })
    assert.equal(moved.json?.url, b.url)
  })

  it('gives a request to any other Host public_url, so a forged Host never names the links', async () => {
    const res = await book(`${FOREIGN}:${port}`, '2026-03-02T11:00:00Z', 'foreign@remote.test')
    assert.equal(res.status, 201, res.text)
    const b = res.json as Json
    assert.match(b.url, new RegExp(`^${PUBLIC_URL}/book/alice-video/b/[A-Za-z0-9_-]{44}$`))
    assert.equal(b.videoUrl, `${PUBLIC_URL}/book/alice-video/j/${tokenOf(b.url)}`)
    const event = (await events()).find((e) => e.description.includes(b.url))
    assert.equal(event?.virtualLocations.video.uri, `${PUBLIC_URL}/book/alice-video/h/${tokenOf(b.url)}`)
    const info = await call(`${FOREIGN}:${port}`, 'GET', `/book/alice-video/b/${tokenOf(b.url)}/info`)
    assert.equal(info.json?.booking.url, b.url)
    // the same booking, asked on an own name, is shown with that name's link
    const own = await call(`${OWN}:${port}`, 'GET', `/book/alice-video/b/${tokenOf(b.url)}/info`)
    assert.equal(own.json?.booking.url, `http://${OWN}:${port}/book/alice-video/b/${tokenOf(b.url)}`)
  })
})
