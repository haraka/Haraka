import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { clockServiceRef, type Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { openSqliteDb } from '#auth'
import { storeServiceRef } from '#store'
import { pageEntry } from '../../src/booking/pages.ts'
import { reachHostNamesLocally } from '../support/host-names.ts'

const NOW = Date.UTC(2026, 2, 2, 6, 0)
const BOOKING = ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/booking']
const PAGE_HTML = '<!doctype html><title>book</title><script type="module" src="%PREFIX%/assets/book.js"></script>'
const MATT = { username: 'matt@one.test', password: 'matt-one-password' }
const OTHER = { username: 'other@two.test', password: 'other-two-password' }

// biome-ignore lint/suspicious/noExplicitAny: tests walk JSON responses freely
type Json = Record<string, any>

describe('a server upgraded from directory schema v6 keeps its booking page', () => {
  let root: string
  let server: Server | undefined
  let port = 0

  const start = async () => {
    const clock = { now: (): number => NOW, monotonic: () => performance.now() }
    server = await createServer({
      config: { dir: path.join(root, 'config') },
      services: [{ ref: clockServiceRef, impl: clock }],
    })
    await server.listen()
    port = Number(server.http?.port)
    reachHostNamesLocally()
  }
  const jmap = async (user: typeof MATT, name: string, args: Json) => {
    const auth = `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`
    const session = (await (
      await fetch(`http://127.0.0.1:${port}/jmap/session`, { headers: { authorization: auth } })
    ).json()) as Json
    const res = await fetch(`http://127.0.0.1:${port}/jmap/api`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: BOOKING,
        methodCalls: [[name, { accountId: session.primaryAccounts[BOOKING[1] as string], ...args }, 'c0']],
      }),
    })
    return ((await res.json()) as Json).methodResponses[0][1] as Json
  }
  const title = async (host: string) => {
    const res = await fetch(
      `http://${host}:${port}/book/meet-with-matt/slots?from=2026-03-02T00:00:00Z&to=2026-03-03T00:00:00Z`,
    )
    return res.status === 200 ? ((await res.json()) as Json).page.title : res.status
  }
  const page = (t: string) => ({
    slug: 'meet-with-matt',
    title: t,
    hours: { mo: [{ start: '09:00', end: '17:00' }] },
    minNotice: 0,
  })

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'booking-upgrade-'))
    const dir = path.join(root, 'config')
    const assets = path.join(root, 'webmail')
    await mkdir(dir)
    await mkdir(assets)
    await writeFile(path.join(assets, 'index.html'), '<!doctype html><title>webmail</title>')
    await writeFile(path.join(assets, 'book.html'), PAGE_HTML)
    const files: Record<string, string> = {
      services: 'store\nauth\njmap\ndav\nwebmail\n',
      'dav.ini': '[main]\nallow_insecure=true\n',
      'store.ini': `[main]\ndriver=sqlite\nblob=memory\nsearch=none\n[sqlite]\ndir=${path.join(root, 'accounts')}\n[processes]\ncount=0\n[sharing]\ndirectory_book=false\n`,
      'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
      'jmap.ini': '[main]\nallow_insecure=true\n',
      'webmail.ini': `[main]\nassets=${assets}\n`,
      'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
      'log.ini': '[main]\nlevel=error\n',
      me: 'mx.one.test\n',
      'accounts.json': JSON.stringify({
        domains: ['one.test', 'two.test'],
        accounts: [MATT, OTHER].map(({ username, password }) => ({ login: username, password })),
      }),
      'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
    }
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
  })
  after(async () => {
    await server?.close()
    await rm(root, { recursive: true, force: true })
  })

  it('serves the page on its owner’s domain after the restart, and frees the address for other domains', async () => {
    await start()
    const made = await jmap(MATT, 'BookingPage/set', { create: { p: page('Meet with Matt') } })
    const id = made.created.p.id as string
    assert.equal(await title(`one.test`), 'Meet with Matt')

    // the page as v6 kept it: no domain in its record, the address alone in the registry
    const store = server?.services.get(storeServiceRef)
    const accountId = (await jmap(MATT, 'BookingPage/get', { ids: [id] })).accountId as string
    const opened = await store?.open(accountId as never)
    const [entry] = (await opened?.getMetadata(null, [pageEntry(id)], { depth: 0 })) ?? []
    const record = JSON.parse(Buffer.from(entry?.value ?? []).toString('utf8')) as Json
    assert.equal(record.domain, 'one.test')
    const { domain: _domain, ...v6 } = record
    await opened?.setMetadata(null, [{ name: pageEntry(id), value: new Uint8Array(Buffer.from(JSON.stringify(v6))) }])
    await opened?.close()
    await server?.close()
    server = undefined
    const db = openSqliteDb(path.join(root, 'directory.sqlite'))
    try {
      const [row] = await db.all("SELECT value FROM kv WHERE key = 'booking:slug:one.test:meet-with-matt'")
      const [owner, pageId] = JSON.parse(String(row?.value)) as [string, string]
      assert.equal(
        await db.run(
          "UPDATE kv SET key = 'booking:slug:meet-with-matt', value = $1 WHERE key = 'booking:slug:one.test:meet-with-matt'",
          [`${owner}\u0000${pageId}`],
        ),
        1,
      )
      // the v8 to v11 migrations add these columns and tables again
      await db.run('ALTER TABLE domains DROP COLUMN files_enabled')
      await db.run('ALTER TABLE domains DROP COLUMN language')
      await db.run('ALTER TABLE domains DROP COLUMN dmarc_reports')
      for (const table of ['dmarc_alerts', 'dmarc_auth', 'dmarc_records', 'dmarc_failures', 'dmarc_reports'])
        await db.run(`DROP TABLE ${table}`)
      await db.run('UPDATE schema_version SET version = 6')
    } finally {
      await db.close()
    }

    await start()
    assert.equal(await title('one.test'), 'Meet with Matt')
    assert.equal(await title('two.test'), 404)
    const again = await jmap(MATT, 'BookingPage/set', { create: { p: page('Again') } })
    assert.deepEqual(again.notCreated.p.properties, ['slug'])
    const other = await jmap(OTHER, 'BookingPage/set', { create: { p: page('Meet with Other') } })
    assert.ok(other.created.p.id)
    assert.equal(await title('two.test'), 'Meet with Other')
    assert.equal(await title('one.test'), 'Meet with Matt')
    // the page without a domain in its record reads as the one of its owner's primary address
    assert.equal((await jmap(MATT, 'BookingPage/get', { ids: [id] })).list[0].domain, 'one.test')
    assert.deepEqual((await jmap(MATT, 'BookingPage/get', { ids: [id], properties: ['domain'] })).list, [
      { id, domain: 'one.test' },
    ])
    // a page without a domain in its record is renamed and removed in the domain it is served in
    const renamed = await jmap(MATT, 'BookingPage/set', { update: { [id]: { slug: 'renamed-page' } } })
    assert.equal(renamed.updated[id], null)
    assert.equal(await title('one.test'), 404)
    assert.equal(
      (await jmap(MATT, 'BookingPage/set', { create: { p: page('Free again') } })).created.p.id !== undefined,
      true,
    )
  })
})
