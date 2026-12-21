import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import type { Grantee } from 'haraka/core'
import type { FileNodeId } from '#files'
import {
  type FilesServer,
  filesServer,
  hrefsOf,
  LOCK_BODY,
  PROPFIND,
  propsOf,
  rawExchange,
  textOfFirst,
  uniq,
  XML,
} from './support.ts'

let s: FilesServer
before(async () => {
  s = await filesServer()
})
after(() => s.stop())

const R = '/dav/files/alice'
const AUTH = `Authorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}`
const call = (
  method: string,
  path: string,
  over: { body?: string; headers?: Record<string, string> } = {},
  who: 'alice' | 'bob' = 'alice',
) => s.call(who, method, `${R}/${path}`, over)
const mk = async (path: string) => assert.equal((await call('MKCOL', path)).status, 201)
const put = (path: string, body = 'x', headers: Record<string, string> = {}) => call('PUT', path, { body, headers })
const ORIGIN = { protocol: 'system', principal: null, session: null } as const

describe('sync-collection', () => {
  const report = (path: string, token: string, extra = '<d:sync-level>1</d:sync-level>') =>
    call('REPORT', path, {
      body: `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token>${extra}<d:prop><d:getetag/></d:prop></d:sync-collection>`,
      headers: { ...XML, depth: '0' },
    })
  it('lists every member on the first sync and the changes after it', async () => {
    const d = uniq('sync')
    await mk(d)
    await put(`${d}/a`, 'a')
    await put(`${d}/b`, 'b')
    const first = await report(`${d}/`, '')
    assert.equal(first.status, 207)
    assert.deepEqual(hrefsOf(first.xml()).sort(), [`${R}/${d}/a`, `${R}/${d}/b`])
    const token = textOfFirst(first.xml(), '{DAV:}sync-token')
    assert.match(token, /^https:\/\/harakamail\.com\/ns\/files\/sync\/\d+$/)
    await put(`${d}/c`, 'c')
    await put(`${d}/a`, 'a2')
    await call('DELETE', `${d}/b`)
    const second = await report(`${d}/`, token)
    assert.equal(second.status, 207)
    const found = propsOf(second.xml())
    assert.ok(found.get(`${R}/${d}/c`)?.has('{DAV:}getetag'))
    assert.ok(found.get(`${R}/${d}/a`)?.has('{DAV:}getetag'))
    assert.match(second.text, new RegExp(`<d:href>${R}/${d}/b</d:href><d:status>HTTP/1.1 404`))
    const third = await report(`${d}/`, textOfFirst(second.xml(), '{DAV:}sync-token'))
    assert.deepEqual(hrefsOf(third.xml()), [])
  })
  it('reports the old name of a renamed member as gone', async () => {
    const d = uniq('sync')
    await mk(d)
    await put(`${d}/old`)
    const token = textOfFirst((await report(`${d}/`, '')).xml(), '{DAV:}sync-token')
    await call('MOVE', `${d}/old`, { headers: { destination: `http://127.0.0.1:${s.port}${R}/${d}/new` } })
    const res = await report(`${d}/`, token)
    assert.deepEqual(hrefsOf(res.xml()).sort(), [`${R}/${d}/new`, `${R}/${d}/old`])
    assert.match(res.text, new RegExp(`${R}/${d}/old</d:href><d:status>HTTP/1.1 404`))
  })
  it('refuses a token that is not ours with valid-sync-token', async () => {
    const d = uniq('sync')
    await mk(d)
    for (const token of ['https://example.com/other/1', 'https://harakamail.com/ns/files/sync/x', 'junk']) {
      const res = await report(`${d}/`, token)
      assert.equal(res.status, 403, token)
      assert.match(res.text, /valid-sync-token/)
    }
  })
  it('refuses a level other than 1, a file, and a missing resource', async () => {
    const d = uniq('sync')
    await mk(d)
    await put(`${d}/f`)
    assert.equal((await report(`${d}/`, '', '<d:sync-level>infinite</d:sync-level>')).status, 400)
    assert.equal((await report(`${d}/f`, '')).status, 403)
    assert.equal((await report(uniq('sync'), '')).status, 404)
    assert.equal((await call('REPORT', `${d}/`, { body: '<a/>', headers: XML })).status, 400)
  })
})

describe('Expect: 100-continue and raw requests', () => {
  it('F19 a valid upload gets 100 Continue and then 201', async () => {
    const f = uniq('f19')
    const reply = await rawExchange(s.port, [
      `PUT ${R}/${f} HTTP/1.1\r\nHost: x\r\n${AUTH}\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n`,
      'hello',
    ])
    assert.match(reply, /^HTTP\/1.1 100 Continue/)
    assert.match(reply, /HTTP\/1.1 201/)
    assert.equal((await call('GET', f)).text, 'hello')
  })
  it('F20 an unauthenticated upload is 401 without any 100', async () => {
    const reply = await rawExchange(s.port, [
      `PUT ${R}/x HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 1000000\r\n\r\n`,
    ])
    assert.match(reply, /^HTTP\/1.1 401/)
    assert.doesNotMatch(reply, /100 Continue/)
  })
  it('B10 a backslash in the target is a slash', async () => {
    const d = uniq('b10')
    await mk(d)
    const reply = await rawExchange(s.port, [`GET ${R}/${d}\\x\\y HTTP/1.1\r\nHost: x\r\n${AUTH}\r\n\r\n`])
    assert.match(reply, /^HTTP\/1.1 404/)
    assert.equal(
      (await call('PROPFIND', `${d}/`, { body: PROPFIND('d:displayname'), headers: { ...XML, depth: '1' } })).status,
      207,
    )
  })
})

describe('streaming', () => {
  it('F37 a 48 MiB upload and download keep memory flat and the bytes intact', async () => {
    const f = uniq('f37')
    const chunk = randomBytes(1024 * 1024)
    const sent = createHash('sha256')
    let count = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count === 48) return controller.close()
        count++
        sent.update(chunk)
        controller.enqueue(chunk)
      },
    })
    const authorization = `Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}`
    const rss = process.memoryUsage().rss
    const up = await fetch(`http://127.0.0.1:${s.port}${R}/${f}`, {
      method: 'PUT',
      headers: { authorization },
      body,
      duplex: 'half',
    } as RequestInit)
    assert.equal(up.status, 201)
    const down = await fetch(`http://127.0.0.1:${s.port}${R}/${f}`, { headers: { authorization } })
    const received = createHash('sha256')
    let bytes = 0
    for await (const part of down.body as unknown as AsyncIterable<Uint8Array>) {
      received.update(part)
      bytes += part.byteLength
    }
    assert.equal(bytes, 48 * 1024 * 1024)
    assert.equal(received.digest('hex'), sent.digest('hex'))
    assert.ok(process.memoryUsage().rss - rss < 160 * 1024 * 1024, 'memory grew by the file size')
  })
})

describe('sharing details', () => {
  const ORIG = ORIGIN
  async function shared(rights: string) {
    const name = uniq('sd')
    const view = await s.view('alice')
    const root = await view.root()
    const dir = await view.mkdir(root.id, name, { onExists: 'fail', atomic: true, origin: ORIG })
    await view.put({ parent: dir.id, name: 'f.txt' }, new Blob(['data']).stream() as ReadableStream<Uint8Array>, {
      origin: ORIG,
    })
    await s.grant('alice', dir.id as FileNodeId, 'bob' as Grantee, rights)
    return { name, mount: `/dav/files/bob/Shared%20with%20me/${encodeURIComponent(`${name} (alice)`)}/` }
  }
  it('F33 a user with insert only adds files and cannot replace them', async () => {
    const { mount } = await shared('lri')
    assert.equal((await s.call('bob', 'PUT', `${mount}new.txt`, { body: 'x' })).status, 201)
    const res = await s.call('bob', 'PUT', `${mount}f.txt`, { body: 'y' })
    assert.equal(res.status, 403)
    assert.match(res.text, /need-privileges/)
  })
  it('I20 a file is copied from a read-only mount into the own root with the same etag', async () => {
    const { mount } = await shared('lr')
    const src = await s.call('bob', 'GET', `${mount}f.txt`)
    const res = await s.call('bob', 'COPY', `${mount}f.txt`, {
      headers: { destination: `http://127.0.0.1:${s.port}/dav/files/bob/copied.txt` },
    })
    assert.equal(res.status, 201)
    assert.equal(res.headers.get('etag'), src.headers.get('etag'))
    assert.equal((await s.call('bob', 'GET', '/dav/files/bob/copied.txt')).text, 'data')
  })
  it('I21 and J13 write rights are needed to copy into a mount and to move out of it', async () => {
    const { mount } = await shared('lr')
    await s.call('bob', 'PUT', '/dav/files/bob/mine.txt', { body: 'mine' })
    const into = await s.call('bob', 'COPY', '/dav/files/bob/mine.txt', {
      headers: { destination: `http://127.0.0.1:${s.port}${mount}mine.txt` },
    })
    assert.equal(into.status, 403)
    assert.match(into.text, /need-privileges/)
    const out = await s.call('bob', 'MOVE', `${mount}f.txt`, {
      headers: { destination: `http://127.0.0.1:${s.port}/dav/files/bob/out.txt` },
    })
    assert.equal(out.status, 403)
    assert.match(out.text, /need-privileges/)
  })
})

describe('locks of a folder', () => {
  it('G06 a locked folder refuses MKCOL without its token', async () => {
    const d = uniq('g06')
    await mk(d)
    const token = (
      (await call('LOCK', `${d}/`, { body: LOCK_BODY(), headers: XML })).headers.get('lock-token') as string
    ).slice(1, -1)
    assert.equal((await call('MKCOL', `${d}/sub`)).status, 423)
    assert.equal((await call('MKCOL', `${d}/sub`, { headers: { if: `(<${token}>)` } })).status, 201)
  })
  it('J09 moving into a locked folder needs both tokens in tagged lists', async () => {
    const [d, f] = [uniq('j09'), uniq('j09')]
    await mk(d)
    await put(f, 'x')
    const dirToken = (
      (await call('LOCK', `${d}/`, { body: LOCK_BODY(), headers: XML })).headers.get('lock-token') as string
    ).slice(1, -1)
    const destination = `http://127.0.0.1:${s.port}${R}/${d}/${f}`
    assert.equal((await call('MOVE', f, { headers: { destination } })).status, 423)
    const res = await call('MOVE', f, { headers: { destination, if: `<${R}/${d}/> (<${dirToken}>)` } })
    assert.equal(res.status, 201)
    assert.equal((await call('PUT', `${d}/${f}`, { body: 'y' })).status, 423)
  })
})
