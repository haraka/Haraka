import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type FilesServer, filesServer, PROPFIND, rawExchange, uniq, XML } from './support.ts'

let s: FilesServer
let sentinel: http.Server
let sentinelHits = 0
let sentinelPort = 0
const AUTH = `Authorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}`

before(async () => {
  s = await filesServer({ dav: { files: { max_concurrent_transfers: 2 } } })
  sentinel = http.createServer((_req, res) => {
    sentinelHits++
    res.end('secret')
  })
  await new Promise<void>((resolve) => sentinel.listen(0, '127.0.0.1', resolve))
  sentinelPort = (sentinel.address() as { port: number }).port
})
after(async () => {
  await s.stop()
  sentinel.close()
})

const R = '/dav/files/alice'
const call = (method: string, p: string, over: { body?: string; headers?: Record<string, string> } = {}) =>
  s.call('alice', method, `${R}/${p}`, over)

describe('N: security and abuse', () => {
  it('N01 an external entity is never fetched, in PROPFIND, PROPPATCH or LOCK', async () => {
    const f = uniq('n01')
    await call('PUT', f, { body: 'x' })
    const xxe = (root: string) =>
      `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "http://127.0.0.1:${sentinelPort}/">]><${root} xmlns:d="DAV:"><d:prop>&e;</d:prop></${root}>`
    for (const [method, root] of [
      ['PROPFIND', 'd:propfind'],
      ['PROPPATCH', 'd:propertyupdate'],
      ['LOCK', 'd:lockinfo'],
    ] as const)
      assert.equal((await call(method, f, { body: xxe(root), headers: { ...XML, depth: '0' } })).status, 400, method)
    assert.equal(sentinelHits, 0)
  })
  it('N03 a tag with 300 attributes is 400', async () => {
    const attrs = Array.from({ length: 300 }, (_, i) => `a${i}="x"`).join(' ')
    assert.equal(
      (
        await call('PROPFIND', '', {
          body: `<d:propfind xmlns:d="DAV:" ${attrs}><d:allprop/></d:propfind>`,
          headers: { ...XML, depth: '0' },
        })
      ).status,
      400,
    )
  })
  it('N04 Depth infinity answers at once on a big tree', async () => {
    const d = uniq('n04')
    await call('MKCOL', d)
    for (let i = 0; i < 50; i++) await call('PUT', `${d}/f${i}`, { body: 'x' })
    const t0 = Date.now()
    assert.equal(
      (await call('PROPFIND', `${d}/`, { body: PROPFIND('d:displayname'), headers: { ...XML, depth: 'infinity' } }))
        .status,
      403,
    )
    assert.ok(Date.now() - t0 < 100)
  })
  it('N05 a Destination at a local server is refused and never fetched', async () => {
    const f = uniq('n05')
    await call('PUT', f, { body: 'x' })
    const res = await call('COPY', f, { headers: { destination: `http://127.0.0.1:${sentinelPort}/x` } })
    assert.equal(res.status, 502)
    assert.equal(sentinelHits, 0)
  })
  it('N06 traversal in a Destination never leaves the permissions', async () => {
    const f = uniq('n06')
    await call('PUT', f, { body: 'x' })
    for (const d of [`${R}/..%2fx`, `${R}/%2e%2e/x`, `${R}/%5C..`, `${R}/%252e`]) {
      const res = await call('COPY', f, { headers: { destination: d } })
      assert.ok([201, 400, 403, 404, 502].includes(res.status), `${d}: ${res.status}`)
    }
    assert.equal((await s.call('bob', 'GET', '/dav/files/alice/x')).status, 404)
  })
  it('N07 and N08 conflicting lengths are refused by the parser', async () => {
    const both = await rawExchange(s.port, [
      `PUT ${R}/x HTTP/1.1\r\nHost: x\r\n${AUTH}\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    ])
    assert.match(both, /^HTTP\/1.1 400/)
    const twice = await rawExchange(s.port, [
      `PUT ${R}/x HTTP/1.1\r\nHost: x\r\n${AUTH}\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\nabc`,
    ])
    assert.match(twice, /^HTTP\/1.1 400/)
  })
  it('N09 a request target of 20 KiB is refused', async () => {
    const reply = await rawExchange(s.port, [`GET /${'a'.repeat(20_000)} HTTP/1.1\r\nHost: x\r\n\r\n`])
    assert.match(reply, /^HTTP\/1.1 (414|431)/)
  })
  it('N12 the third parallel upload of a user is 503 with Retry-After', async () => {
    const stalled = async (name: string) => {
      const net = await import('node:net')
      const socket = net.connect(s.port, '127.0.0.1')
      await new Promise((r) => socket.once('connect', r))
      socket.write(`PUT ${R}/${name} HTTP/1.1\r\nHost: x\r\n${AUTH}\r\nContent-Length: 10\r\n\r\nabc`)
      return socket
    }
    const open = [await stalled(uniq('n12')), await stalled(uniq('n12'))]
    await new Promise((r) => setTimeout(r, 200))
    const third = await call('PUT', uniq('n12'), { body: 'x' })
    for (const socket of open) socket.destroy()
    assert.deepEqual([third.status, third.headers.get('retry-after')], [503, '1'])
  })
  it('N15 a header cannot be split by a name', async () => {
    const res = await call('PUT', 'a%0d%0aSet-Cookie:x', { body: 'x' })
    assert.equal(res.headers.get('set-cookie'), null)
  })
  it('N16 no file under dav/files reaches node:fs', () => {
    const dir = path.join(import.meta.dirname, '..', '..', '..', 'src', 'dav', 'files')
    for (const file of fs.readdirSync(dir))
      assert.doesNotMatch(
        fs.readFileSync(path.join(dir, file), 'utf8'),
        /from 'node:fs|require\('node:fs|from 'fs'/,
        file,
      )
  })
  it('N17 unknown accounts answer alike', async () => {
    const answers = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const res = await s.call('alice', 'PROPFIND', `/dav/files/nobody-${i}/`, {
        body: PROPFIND('d:displayname'),
        headers: { ...XML, depth: '0' },
      })
      answers.add(`${res.status}|${res.text}|${[...res.headers.keys()].sort().join()}`)
    }
    assert.equal(answers.size, 1)
  })
  it('N20 an Authorization header of 100 KiB is refused', async () => {
    const reply = await rawExchange(s.port, [
      `GET ${R}/ HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${'A'.repeat(100_000)}\r\n\r\n`,
    ])
    assert.match(reply, /^HTTP\/1.1 431/)
  })
})
