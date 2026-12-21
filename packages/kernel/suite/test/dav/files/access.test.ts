import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { Grantee } from 'haraka/core'
import type { FileNodeId } from '#files'
import { type FilesServer, filesServer, hrefsOf, PROPFIND, propsOf, rawExchange, uniq, XML } from './support.ts'

let s: FilesServer
before(async () => {
  s = await filesServer({ http: { main: { body_idle_timeout: '300ms' } } })
})
after(() => s.stop())

const ORIGIN = { protocol: 'system', principal: null, session: null } as const
const AUTH = `Authorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}`
const propfind = (who: 'alice' | 'bob' | 'dave', path: string, depth = '0') =>
  s.call(who, 'PROPFIND', path, {
    body: PROPFIND('d:displayname', 'd:current-user-privilege-set'),
    headers: { ...XML, depth },
  })

describe('A: whose accounts a user sees', () => {
  it('A19, A20 and N17 another account is a 404 identical to a missing one, across tenants too', async () => {
    const missing = await propfind('bob', '/dav/files/nobody-at-all/')
    assert.equal(missing.status, 404)
    for (const who of ['bob', 'dave'] as const) {
      const res = await propfind(who, '/dav/files/alice/')
      assert.deepEqual(
        [res.status, res.text, [...res.headers.keys()].sort()],
        [404, missing.text, [...missing.headers.keys()].sort()],
      )
    }
  })
  it('A21 the root lists the user’s own account only', async () => {
    const res = await propfind('alice', '/dav/files/', '1')
    assert.deepEqual(hrefsOf(res.xml()), ['/dav/files/', '/dav/files/alice/'])
  })
})

describe('E23 and C30: what a share shows', () => {
  async function folder(rights: string) {
    const name = uniq('c30')
    const view = await s.view('alice')
    const root = await view.root()
    const dir = await view.mkdir(root.id, name, { onExists: 'fail', atomic: true, origin: ORIGIN })
    await view.put({ parent: dir.id, name: 'f.txt' }, new Blob(['data']).stream() as ReadableStream<Uint8Array>, {
      origin: ORIGIN,
    })
    await s.grant('alice', dir.id as FileNodeId, 'bob' as Grantee, rights)
    return `/dav/files/bob/Shared%20with%20me/${encodeURIComponent(`${name} (alice)`)}/`
  }
  it('C30 a read-only mount shows read and not write, bind or unbind', async () => {
    const mount = await folder('lr')
    const res = await propfind('bob', mount)
    const privileges = (propsOf(res.xml()).get(mount)?.get('{DAV:}current-user-privilege-set')?.el.children ?? []).map(
      (p) =>
        typeof p !== 'string' && typeof p.children[0] !== 'string' ? (p.children[0] as { name: string }).name : '',
    )
    assert.ok(privileges.includes('{DAV:}read'))
    for (const denied of ['write', 'write-content', 'bind', 'unbind'])
      assert.ok(!privileges.includes(`{DAV:}${denied}`), denied)
  })
  it('E23 and C31 a user who may only list sees names and gets 403 on content', async () => {
    const mount = await folder('l')
    const listing = await propfind('bob', mount, '1')
    assert.equal(listing.status, 207)
    const file = propsOf(listing.xml()).get(`${mount}f.txt`)
    assert.equal(file?.get('{DAV:}displayname')?.status, 200)
    const read = await s.call('bob', 'GET', `${mount}f.txt`)
    assert.equal(read.status, 403)
    assert.match(read.text, /need-privileges/)
  })
})

describe('N10: a stalled upload', () => {
  it('is dropped after the idle time and stores nothing', async () => {
    const f = uniq('n10')
    const started = Date.now()
    const reply = await rawExchange(
      s.port,
      [`PUT /dav/files/alice/${f} HTTP/1.1\r\nHost: x\r\n${AUTH}\r\nContent-Length: 100\r\n\r\n`, 'x'.repeat(10)],
      { settleMs: 4000 },
    )
    assert.ok(Date.now() - started < 2000, 'the server closed the connection on its own')
    assert.doesNotMatch(reply, /^HTTP\/1.1 20[14]/)
    assert.equal((await s.call('alice', 'GET', `/dav/files/alice/${f}`)).status, 404)
  })
})
