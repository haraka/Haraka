import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, it } from 'node:test'
import { clockServiceRef, type Server } from 'haraka'
import { directoryServiceRef } from 'haraka/sasl'
import { createServer } from 'haraka-suite'

const NOW = Date.UTC(2026, 2, 2, 6, 0)
const BOOKING = ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/booking']
const PAGE_HTML = '<!doctype html><title>book</title><script type="module" src="%PREFIX%/assets/book.js"></script>'
const ADDRESS = 'meet-with-matt'

const USERS = {
  alice: { username: 'alice@one.test', password: 'alice-one-password', title: 'Meet with Matt (one)' },
  dave: { username: 'dave@one.test', password: 'dave-one-password', title: 'Dave' },
  bob: { username: 'bob@two.test', password: 'bob-two-password', title: 'Meet with Matt (two)' },
  carol: { username: 'carol@eu.two.test', password: 'carol-eu-password', title: 'Meet with Matt (eu)' },
} as const
type User = keyof typeof USERS

// biome-ignore lint/suspicious/noExplicitAny: tests walk JSON responses freely
type Json = Record<string, any>

describe('booking page addresses are per mail domain', () => {
  let root: string
  let server: Server
  let port: number
  const accountIds = {} as Record<User, string>

  /** A request with an explicit Host header: the server picks the mail domain by it. */
  const call = (host: string, method: string, p: string, body?: unknown) =>
    new Promise<{ status: number; json: Json | null; text: string }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: p,
          method,
          headers: { host: `${host}:${port}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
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

  const jmap = async (user: User, name: string, args: Json) => {
    const { username, password } = USERS[user]
    const res = await fetch(`http://127.0.0.1:${port}/jmap/api`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ using: BOOKING, methodCalls: [[name, { accountId: accountIds[user], ...args }, 'c0']] }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).methodResponses[0][1] as Json
  }
  const session = async (user: User) => {
    const { username, password } = USERS[user]
    const res = await fetch(`http://127.0.0.1:${port}/jmap/session`, {
      headers: { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` },
    })
    return (await res.json()) as Json
  }
  const page = (title: string, slug = ADDRESS) => ({
    slug,
    title,
    hours: { mo: [{ start: '09:00', end: '17:00' }] },
    timeZone: 'Etc/UTC',
    minNotice: 0,
  })
  const slots = (host: string, slug = ADDRESS) =>
    call(host, 'GET', `/book/${slug}/slots?from=2026-03-02T00:00:00Z&to=2026-03-03T00:00:00Z`)
  const book = (host: string, start: string, slug = ADDRESS) =>
    call(host, 'POST', `/book/${slug}/book`, { start, name: 'Vera Visitor', email: 'vera@remote.test' })
  const tokenOf = (url: string) => url.slice(url.lastIndexOf('/') + 1)

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'booking-domains-'))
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
      'jmap.ini': '[main]\nallow_insecure=true\n[booking]\nper_ip=0\nper_page=12\n',
      'webmail.ini': `[main]\nassets=${assets}\n`,
      'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
      'log.ini': '[main]\nlevel=error\n',
      me: 'mx.one.test\n',
      'accounts.json': JSON.stringify({
        domains: ['one.test', 'two.test', 'eu.two.test'],
        accounts: Object.values(USERS).map(({ username, password }) => ({ login: username, password })),
      }),
      'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
    }
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
    const clock = { now: (): number => NOW, monotonic: () => performance.now() }
    server = await createServer({ config: { dir }, services: [{ ref: clockServiceRef, impl: clock }] })
    await server.listen()
    port = Number(server.http?.port)
    for (const user of Object.keys(USERS) as User[])
      accountIds[user] = (await session(user)).primaryAccounts['https://harakamail.com/jmap/booking']
  })
  after(async () => {
    await server?.close()
    await rm(root, { recursive: true, force: true })
  })

  it('refuses an address twice in one domain and allows it in every other', async () => {
    const first = await jmap('alice', 'BookingPage/set', { create: { p: page(USERS.alice.title) } })
    assert.ok(first.created.p.id, JSON.stringify(first))
    const stored = (await jmap('alice', 'BookingPage/get', { ids: [first.created.p.id] })).list[0]
    assert.equal(stored.domain, 'one.test')
    const serverSet = await jmap('alice', 'BookingPage/set', {
      create: { x: { ...page('Mine', 'domain-set'), domain: 'two.test' } },
      update: { [first.created.p.id]: { domain: 'two.test' } },
    })
    assert.deepEqual(serverSet.notCreated.x.properties, ['domain'])
    assert.deepEqual(serverSet.notUpdated[first.created.p.id].properties, ['domain'])
    const again = await jmap('alice', 'BookingPage/set', { create: { p: page('Again') } })
    assert.deepEqual(again.notCreated.p.properties, ['slug'])
    assert.match(again.notCreated.p.description, /one\.test/)
    const colleague = await jmap('dave', 'BookingPage/set', { create: { p: page(USERS.dave.title) } })
    assert.deepEqual(colleague.notCreated.p.properties, ['slug'])
    for (const user of ['bob', 'carol'] as const) {
      const made = await jmap(user, 'BookingPage/set', { create: { p: page(USERS[user].title) } })
      assert.ok(made.created.p.id, JSON.stringify(made))
    }
  })

  it('advertises each user’s pages on the user’s own mail domain', async () => {
    const url = async (user: User) => (await session(user)).capabilities['https://harakamail.com/jmap/booking'].url
    assert.equal(await url('alice'), `http://one.test:${port}/book/`)
    assert.equal(await url('dave'), `http://one.test:${port}/book/`)
    assert.equal(await url('bob'), `http://two.test:${port}/book/`)
    assert.equal(await url('carol'), `http://eu.two.test:${port}/book/`)
  })

  it('serves the page of the request host’s domain: the host itself or its longest local parent', async () => {
    const titleAt = async (host: string) => {
      const res = await slots(host)
      assert.equal(res.status, 200, `${host}: ${res.text}`)
      return res.json?.page.title
    }
    assert.equal(await titleAt('one.test'), USERS.alice.title)
    assert.equal(await titleAt('two.test'), USERS.bob.title)
    assert.equal(await titleAt('mx.two.test'), USERS.bob.title)
    assert.equal(await titleAt('a.b.two.test'), USERS.bob.title)
    assert.equal(await titleAt('eu.two.test'), USERS.carol.title)
    assert.equal(await titleAt('www.eu.two.test'), USERS.carol.title)
    assert.equal(await titleAt('MX.One.Test.'), USERS.alice.title)
    assert.equal((await call('two.test', 'GET', `/book/${ADDRESS}`)).status, 200)
  })

  it('answers 404 for a host under no local domain, whoever else has the page', async () => {
    for (const host of ['other.example', '127.0.0.1', 'notone.test', 'one.test.example', 'test', 'localhost']) {
      assert.equal((await call(host, 'GET', `/book/${ADDRESS}`)).status, 404, host)
      assert.equal((await slots(host)).status, 404, host)
      assert.equal((await book(host, '2026-03-02T09:00:00Z')).status, 404, host)
    }
  })

  it('books, shows, moves and cancels on the domain of its page, and a token is no good on another', async () => {
    const made = await book('one.test', '2026-03-02T09:00:00Z')
    assert.equal(made.status, 201, made.text)
    const b = made.json as Json
    assert.equal(b.url, `http://one.test:${port}/book/${ADDRESS}/b/${tokenOf(b.url)}`)
    const token = tokenOf(b.url)
    const onTwo = `/book/${ADDRESS}/b/${token}`
    for (const host of ['two.test', 'mx.two.test', 'eu.two.test']) {
      assert.equal((await call(host, 'GET', `${onTwo}/info`)).status, 404, host)
      assert.equal((await call(host, 'GET', `${onTwo}/event.ics`)).status, 404, host)
      assert.equal((await call(host, 'GET', onTwo)).status, 404, host)
      assert.equal((await call(host, 'POST', `${onTwo}/cancel`)).status, 404, host)
      assert.equal(
        (await call(host, 'POST', `${onTwo}/reschedule`, { start: '2026-03-02T10:00:00Z' })).status,
        404,
        host,
      )
      assert.equal((await call(host, 'GET', `/book/${ADDRESS}/j/${token}`)).status, 404, host)
    }
    const info = await call('one.test', 'GET', `${onTwo}/info`)
    assert.equal(info.status, 200)
    assert.equal(info.json?.page.title, USERS.alice.title)

    const startsOn = async (host: string): Promise<string[]> =>
      ((await slots(host)).json as Json).slots.map((s: Json) => s.start)
    assert.ok(!(await startsOn('one.test')).includes('2026-03-02T09:00:00.000Z'))
    assert.ok((await startsOn('two.test')).includes('2026-03-02T09:00:00.000Z'))

    const moved = await call('one.test', 'POST', `${onTwo}/reschedule`, { start: '2026-03-02T10:00:00Z' })
    assert.equal(moved.status, 200, moved.text)
    assert.ok((await startsOn('one.test')).includes('2026-03-02T09:00:00.000Z'))
    assert.equal((await call('one.test', 'POST', `${onTwo}/cancel`)).status, 200)
    assert.equal((await call('one.test', 'GET', `${onTwo}/info`)).status, 404)
  })

  it('counts requests per domain and address', async () => {
    for (const user of ['alice', 'bob'] as const) {
      const made = await jmap(user, 'BookingPage/set', { create: { p: page(USERS[user].title, 'limited-page') } })
      assert.ok(made.created.p.id, JSON.stringify(made))
    }
    const cancel = (host: string) => call(host, 'POST', `/book/limited-page/b/${'x'.repeat(44)}/cancel`)
    for (let i = 0; i < 12; i++) assert.equal((await cancel('one.test')).status, 404)
    assert.equal((await cancel('one.test')).status, 429)
    assert.equal((await cancel('two.test')).status, 404)
  })

  it('keeps a page in the domain it was made in when its owner’s primary address changes', async () => {
    const admin = server.services.get(directoryServiceRef).admin
    if (!admin) throw new Error('no directory admin')
    const alice = (await admin.listPrincipals({})).items.find((p) => p.name === USERS.alice.username)
    assert.ok(alice)
    await admin.upsertPrincipal({ ...alice, emails: ['alice@two.test', 'alice@one.test'] })
    try {
      assert.equal((await slots('one.test')).json?.page.title, USERS.alice.title)
      assert.equal((await slots('two.test')).json?.page.title, USERS.bob.title)
      const own = (await jmap('alice', 'BookingPage/get', {})).list as Json[]
      assert.deepEqual(own.map((p) => [p.slug, p.domain]).sort(), [
        ['limited-page', 'one.test'],
        [ADDRESS, 'one.test'],
      ])
      const clash = await jmap('alice', 'BookingPage/set', { create: { p: page('Clash') } })
      assert.deepEqual(clash.notCreated.p.properties, ['slug'])
      assert.match(clash.notCreated.p.description, /two\.test/)
      const fresh = await jmap('alice', 'BookingPage/set', { create: { p: page('Fresh page', 'fresh-page') } })
      assert.ok(fresh.created.p.id, JSON.stringify(fresh))
      const fresh0 = (await jmap('alice', 'BookingPage/get', { ids: [fresh.created.p.id] })).list[0]
      assert.equal(fresh0.domain, 'two.test')
      assert.deepEqual(
        (await jmap('alice', 'BookingPage/get', { ids: [fresh.created.p.id], properties: ['title'] })).list,
        [{ id: fresh.created.p.id, title: 'Fresh page' }],
      )
      assert.equal((await slots('two.test', 'fresh-page')).json?.page.title, 'Fresh page')
      assert.equal((await slots('one.test', 'fresh-page')).status, 404)
      assert.equal(
        (await session('alice')).capabilities['https://harakamail.com/jmap/booking'].url,
        `http://two.test:${port}/book/`,
      )
      const renamed = await jmap('alice', 'BookingPage/set', {
        update: { [fresh.created.p.id]: { slug: 'moved-page' } },
      })
      assert.equal(renamed.updated[fresh.created.p.id], null)
      assert.equal((await slots('two.test', 'fresh-page')).status, 404)
      assert.equal((await slots('two.test', 'moved-page')).status, 200)
      const gone = await jmap('alice', 'BookingPage/set', { destroy: [fresh.created.p.id] })
      assert.deepEqual(gone.destroyed, [fresh.created.p.id])
      assert.equal((await slots('two.test', 'moved-page')).status, 404)
    } finally {
      await admin.upsertPrincipal({ ...alice, emails: alice.emails })
    }
  })
})
