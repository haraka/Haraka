import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { type FilesServer, filesServer, hrefsOf, PROPFIND, propsOf, rawExchange, uniq, XML } from './support.ts'

let s: FilesServer
before(async () => {
  s = await filesServer({ files: { limits: { max_file_size: '1KiB' } } })
})
after(() => s.stop())

const R = '/dav/files/alice'
const D = (n: string) => `{DAV:}${n}`
const put = (
  path: string,
  body: string | Uint8Array = 'x',
  headers: Record<string, string> = {},
  who: 'alice' | 'bob' = 'alice',
) => s.call(who, 'PUT', `${R}/${path}`, { body, headers })
const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
  s.call('alice', method, `${R}/${path}`, { headers })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('E: GET and HEAD', () => {
  it('E01 a file download carries every header', async () => {
    const f = uniq('e01')
    await put(f, '0123456789', { 'content-type': 'text/plain' })
    const res = await get(f)
    assert.equal(res.text, '0123456789')
    const h = res.headers
    assert.equal(h.get('content-type'), 'text/plain')
    assert.equal(h.get('content-length'), '10')
    assert.equal(h.get('etag'), `"${sha('0123456789')}"`)
    assert.match(h.get('last-modified') ?? '', /GMT$/)
    assert.equal(h.get('accept-ranges'), 'bytes')
    assert.equal(h.get('cache-control'), 'private, no-cache')
    assert.equal(h.get('content-disposition'), `attachment; filename="${f}"; filename*=UTF-8''${f}`)
    assert.match(h.get('content-security-policy') ?? '', /sandbox/)
    assert.equal(h.get('x-content-type-options'), 'nosniff')
    assert.equal(h.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(h.get('repr-digest'), `sha-256=:${Buffer.from(sha('0123456789'), 'hex').toString('base64')}:`)
  })
  it('E02 HEAD has the same headers and no body', async () => {
    const f = uniq('e02')
    await put(f, '0123456789')
    const [g, h] = [await get(f), await get(f, {}, 'HEAD')]
    assert.equal(h.text, '')
    for (const n of ['content-length', 'etag', 'content-type', 'last-modified'])
      assert.equal(h.headers.get(n), g.headers.get(n), n)
  })
  it('E03 a missing file is 404', async () => assert.equal((await get(uniq('e03'))).status, 404))
  it('E04 a folder answers GET and HEAD with a text body', async () => {
    const d = uniq('e04')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    const [g, h] = [await get(`${d}/`), await get(`${d}/`, {}, 'HEAD')]
    assert.deepEqual([g.status, h.status], [200, 200])
    assert.equal(g.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.equal(h.headers.get('content-length'), g.headers.get('content-length'))
    assert.equal(h.text, '')
  })
  describe('ranges', () => {
    let f: string
    before(async () => {
      f = uniq('e05')
      await put(f, '0123456789')
    })
    it('E05 a first-last range', async () => {
      const res = await get(f, { range: 'bytes=0-3' })
      assert.deepEqual([res.status, res.text, res.headers.get('content-range')], [206, '0123', 'bytes 0-3/10'])
    })
    it('E06 open-ended and suffix ranges', async () => {
      assert.deepEqual(
        [(await get(f, { range: 'bytes=5-' })).status, (await get(f, { range: 'bytes=5-' })).text],
        [206, '56789'],
      )
      assert.equal((await get(f, { range: 'bytes=-3' })).text, '789')
    })
    it('E07 a range past the end is clipped', async () => {
      const res = await get(f, { range: 'bytes=2-99' })
      assert.deepEqual([res.status, res.headers.get('content-range'), res.text], [206, 'bytes 2-9/10', '23456789'])
    })
    it('E08 a start past the end is 416', async () => {
      for (const range of ['bytes=10-', 'bytes=50-60']) {
        const res = await get(f, { range })
        assert.deepEqual([res.status, res.headers.get('content-range')], [416, 'bytes */10'])
      }
    })
    it('E09 and E10 several ranges, another unit and bad syntax are ignored', async () => {
      for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=a-b', 'bytes=3-1']) {
        const res = await get(f, { range })
        assert.deepEqual([res.status, res.text], [200, '0123456789'], range)
      }
    })
    it('E11 If-Range', async () => {
      const etag = `"${sha('0123456789')}"`
      assert.equal((await get(f, { range: 'bytes=0-1', 'if-range': etag })).status, 206)
      assert.equal((await get(f, { range: 'bytes=0-1', 'if-range': '"stale"' })).status, 200)
      assert.equal((await get(f, { range: 'bytes=0-1', 'if-range': 'Mon, 21 Dec 2026 12:00:00 GMT' })).status, 200)
    })
    it('E19 gzip is not applied and the length is exact', async () => {
      const res = await get(f, { 'accept-encoding': 'gzip', translate: 'f' })
      assert.deepEqual(
        [res.status, res.headers.get('content-encoding'), res.headers.get('content-length')],
        [200, null, '10'],
      )
    })
    it('N19 ten thousand ranges are one full answer', async () => {
      const res = await get(f, { range: `bytes=${Array.from({ length: 10_000 }, (_, i) => `${i}-${i}`).join(',')}` })
      assert.ok([200, 431].includes(res.status))
    })
  })
  it('E12 If-None-Match', async () => {
    const f = uniq('e12')
    await put(f)
    const etag = `"${sha('x')}"`
    for (const v of [etag, '*', `W/${etag}`]) {
      const res = await get(f, { 'if-none-match': v })
      assert.deepEqual([res.status, res.text, res.headers.get('etag')], [304, '', etag], v)
    }
    assert.equal((await get(f, { 'if-none-match': '"other"' })).status, 200)
  })
  it('E13 If-Match', async () => {
    const f = uniq('e13')
    await put(f)
    assert.equal((await get(f, { 'if-match': '"other"' })).status, 412)
    assert.equal((await get(f, { 'if-match': `"${sha('x')}"` })).status, 200)
    assert.equal((await get(f, { 'if-match': '*' })).status, 200)
  })
  it('E14 If-Modified-Since', async () => {
    const f = uniq('e14')
    await put(f)
    const last = (await get(f)).headers.get('last-modified') as string
    assert.equal((await get(f, { 'if-modified-since': last })).status, 304)
    assert.equal((await get(f, { 'if-modified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' })).status, 200)
    assert.equal((await get(f, { 'if-modified-since': 'garbage' })).status, 200)
  })
  it('E15 If-Unmodified-Since before the change is 412', async () => {
    const f = uniq('e15')
    await put(f)
    assert.equal((await get(f, { 'if-unmodified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' })).status, 412)
  })
  it('E16 If-None-Match decides over If-Modified-Since', async () => {
    const f = uniq('e16')
    await put(f)
    const res = await get(f, { 'if-none-match': '"other"', 'if-modified-since': 'Fri, 01 Jan 2100 00:00:00 GMT' })
    assert.equal(res.status, 200)
  })
  it('E17 an empty file has length 0', async () => {
    const f = uniq('e17')
    await put(f, '')
    const res = await get(f)
    assert.deepEqual([res.status, res.headers.get('content-length')], [200, '0'])
  })
  it('E18 and N14 scriptable types are only ever attachments inside a sandbox', async () => {
    for (const [name, type] of [
      ['x.html', 'text/html'],
      ['x.svg', 'image/svg+xml'],
      ['x.pdf', 'application/pdf'],
      ['x.jpg', 'image/jpeg'],
    ] as const) {
      const f = `${uniq('e18')}-${name}`
      await put(f, '<script>alert(1)</script>', { 'content-type': type })
      const h = (await get(f)).headers
      assert.equal(h.get('content-type'), type)
      assert.match(h.get('content-disposition') ?? '', /^attachment/)
      assert.match(h.get('content-security-policy') ?? '', /sandbox/)
      assert.equal(h.get('x-content-type-options'), 'nosniff')
    }
  })
  it('E20 a non-ASCII name is percent-encoded in Content-Disposition', async () => {
    const f = `${uniq('e20')}-%C3%BC%20b.txt`
    await put(f)
    const cd = (await get(f)).headers.get('content-disposition') ?? ''
    assert.ok(cd.includes("filename*=UTF-8''"), cd)
    assert.ok(cd.includes('%C3%BC%20b.txt'))
    assert.ok([...cd].every((c) => c.charCodeAt(0) < 128))
  })
  it('E24 a node the user may not know is a 404 like a missing one', async () => {
    const f = uniq('e24')
    await put(f)
    const bob = await s.call('bob', 'GET', `${R}/${f}`)
    const gone = await s.call('bob', 'GET', `${R}/${uniq('e24')}`)
    assert.deepEqual([bob.status, bob.text], [gone.status, gone.text])
    assert.equal(bob.status, 404)
  })
})

describe('F: PUT', () => {
  it('F01 creates with 201, an empty body and the etag', async () => {
    const f = uniq('f01')
    const res = await put(f, 'hello', { 'content-type': 'text/plain; charset=utf-8' })
    assert.deepEqual([res.status, res.text, res.headers.get('etag')], [201, '', `"${sha('hello')}"`])
    const got = await get(f)
    assert.deepEqual([got.text, got.headers.get('content-type')], ['hello', 'text/plain'])
  })
  it('F02 and F03 a replace is 204 and the same bytes keep the etag', async () => {
    const f = uniq('f02')
    const first = await put(f, 'old')
    const second = await put(f, 'world')
    assert.equal(second.status, 204)
    assert.notEqual(second.headers.get('etag'), first.headers.get('etag'))
    assert.equal((await put(f, 'world')).headers.get('etag'), second.headers.get('etag'))
  })
  it('F04 and F05 a missing or file parent is 409 and nothing is created', async () => {
    const d = uniq('f04')
    assert.equal((await put(`${d}/f`)).status, 409)
    await put(d)
    assert.equal((await put(`${d}/g`)).status, 409)
  })
  it('F06 and F07 a PUT on a folder or with a trailing slash is 405', async () => {
    const d = uniq('f06')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    for (const path of [d, `${d}/`, `${uniq('f07')}/`]) {
      const res = await put(path)
      assert.equal(res.status, 405, path)
      assert.ok(res.headers.get('allow'))
    }
  })
  it('F08 If-None-Match: * creates only', async () => {
    const f = uniq('f08')
    await put(f, 'a')
    assert.equal((await put(f, 'b', { 'if-none-match': '*' })).status, 412)
    assert.equal((await get(f)).text, 'a')
    assert.equal((await put(uniq('f08'), 'b', { 'if-none-match': '*' })).status, 201)
  })
  it('F09 If-Match', async () => {
    const f = uniq('f09')
    const etag = (await put(f, 'a')).headers.get('etag') as string
    assert.equal((await put(f, 'b', { 'if-match': etag })).status, 204)
    assert.equal((await put(f, 'c', { 'if-match': '"stale"' })).status, 412)
    assert.equal((await get(f)).text, 'b')
    assert.equal((await put(f, 'd', { 'if-match': '*' })).status, 204)
  })
  it('F10 If-Match on a missing file is 412 and creates nothing', async () => {
    for (const v of ['*', '"x"']) {
      const f = uniq('f10')
      assert.equal((await put(f, 'x', { 'if-match': v })).status, 412)
      assert.equal((await get(f)).status, 404)
    }
  })
  it('F11 parallel If-Match writes: one wins', async () => {
    const f = uniq('f11')
    const etag = (await put(f, 'a')).headers.get('etag') as string
    const results = await Promise.all(['b', 'c'].map((body) => put(f, body, { 'if-match': etag })))
    assert.deepEqual(results.map((r) => r.status).sort(), [204, 412])
    const winner = results[0]?.status === 204 ? 'b' : 'c'
    assert.equal((await get(f)).text, winner)
  })
  it('F12 a chunked body without Content-Length', async () => {
    const f = uniq('f12')
    const body = 'a'.repeat(500)
    const reply = await rawExchange(s.port, [
      `PUT ${R}/${f} HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      `${body.length.toString(16)}\r\n${body}\r\n`,
      '0\r\n\r\n',
    ])
    assert.match(reply, /^HTTP\/1.1 201/)
    assert.equal((await get(f)).text, body)
  })
  it('F13 a body cut short creates nothing', async () => {
    const f = uniq('f13')
    await rawExchange(
      s.port,
      [
        `PUT ${R}/${f} HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}\r\nContent-Length: 100\r\n\r\n`,
        'x'.repeat(50),
      ],
      { close: true },
    )
    assert.equal((await get(f)).status, 404)
  })
  it('F14 a replace cut short keeps the old content', async () => {
    const f = uniq('f14')
    const etag = (await put(f, 'old')).headers.get('etag')
    await rawExchange(
      s.port,
      [
        `PUT ${R}/${f} HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}\r\nContent-Length: 100\r\n\r\n`,
        'y'.repeat(50),
      ],
      { close: true },
    )
    const res = await get(f)
    assert.deepEqual([res.text, res.headers.get('etag')], ['old', etag])
  })
  it('F15 and F16 a body over the maximum is 413 and stores nothing', async () => {
    const f = uniq('f15')
    assert.equal((await put(f, 'a'.repeat(2048))).status, 413)
    assert.equal((await get(f)).status, 404)
    const g = uniq('f16')
    const reply = await rawExchange(s.port, [
      `PUT ${R}/${g} HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      `800\r\n${'a'.repeat(2048)}\r\n`,
      '0\r\n\r\n',
    ])
    assert.match(reply, /^HTTP\/1.1 413/)
    assert.equal((await get(g)).status, 404)
  })
  it('F22 Content-Range is 400', async () =>
    assert.equal((await put(uniq('f22'), 'x', { 'content-range': 'bytes 0-4/10' })).status, 400))
  it('F23 Content-Encoding other than identity is 415', async () =>
    assert.equal((await put(uniq('f23'), 'x', { 'content-encoding': 'gzip' })).status, 415))
  it('F24 the media type keeps type and subtype, defaults, and a bad one is 400', async () => {
    const [a, b] = [uniq('f24'), uniq('f24')]
    await put(a, 'x', { 'content-type': 'text/plain; charset=utf-8' })
    await put(b, 'x', { 'content-type': '' })
    assert.equal((await get(a)).headers.get('content-type'), 'text/plain')
    assert.equal((await get(b)).headers.get('content-type'), 'application/octet-stream')
    assert.equal((await put(uniq('f24'), 'x', { 'content-type': 'no/slash/@' })).status, 400)
  })
  it('F25 an empty file', async () => {
    const f = uniq('f25')
    assert.equal((await put(f, '')).status, 201)
    assert.equal((await get(f)).headers.get('content-length'), '0')
  })
  it('F26 X-OC-Mtime sets the modified time', async () => {
    const f = uniq('f26')
    const res = await put(f, 'x', { 'x-oc-mtime': '1700000000' })
    assert.equal(res.headers.get('x-oc-mtime'), 'accepted')
    const props = propsOf(
      (
        await s.call('alice', 'PROPFIND', `${R}/${f}`, {
          body: PROPFIND('d:getlastmodified'),
          headers: { ...XML, depth: '0' },
        })
      ).xml(),
    ).get(`${R}/${f}`)
    assert.equal(props?.get(D('getlastmodified'))?.el.children[0], 'Tue, 14 Nov 2023 22:13:20 GMT')
  })
  it('F27 an unusable X-OC-Mtime is ignored', async () => {
    for (const v of ['abc', '-5', '99999999999']) {
      const res = await put(uniq('f27'), 'x', { 'x-oc-mtime': v })
      assert.equal(res.headers.get('x-oc-mtime'), null, v)
    }
  })
  it('F28 a Repr-Digest is verified', async () => {
    const b64 = (t: string) => Buffer.from(sha(t), 'hex').toString('base64')
    const f = uniq('f28')
    assert.equal((await put(f, 'hello', { 'repr-digest': `sha-256=:${b64('hello')}:` })).status, 201)
    const g = uniq('f28')
    assert.equal((await put(g, 'hello', { 'repr-digest': `sha-256=:${b64('other')}:` })).status, 400)
    assert.equal((await get(g)).status, 404)
  })
  it('F38 an Office temp file is destroyed by DELETE and not trashed', async () => {
    const f = '~$doc.docx'
    assert.equal((await put(encodeURIComponent(f))).status, 201)
    assert.equal((await s.call('alice', 'DELETE', `${R}/${encodeURIComponent(f)}`)).status, 204)
    const trash = await s.call('alice', 'PROPFIND', `${R}/Trash/`, {
      body: PROPFIND('d:displayname'),
      headers: { ...XML, depth: '1' },
    })
    assert.ok(!hrefsOf(trash.xml()).some((h) => h.includes('doc.docx')))
  })
  it('F34 a user without rights cannot PUT (404 for the unknown)', async () => {
    assert.equal((await put(uniq('f34'), 'x', {}, 'bob')).status, 404)
  })
  it('F35 PUT on Shared with me is 405', async () => {
    assert.equal((await put('Shared%20with%20me')).status, 405)
    assert.equal((await put('Shared%20with%20me/x')).status, 403)
    assert.equal((await put('Shared%20with%20me/x/y')).status, 409)
  })
  it('N15 header injection in a name is invalid-name', async () => {
    const res = await put('a%0d%0aSet-Cookie:x')
    assert.equal(res.status, 403)
    assert.match(res.text, /invalid-name/)
  })
})
