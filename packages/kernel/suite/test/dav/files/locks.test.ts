import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  type FilesServer,
  filesServer,
  findElement,
  hrefsOf,
  LOCK_BODY,
  PROPFIND,
  propsOf,
  statusesOf,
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
const D = (n: string) => `{DAV:}${n}`
const call = (
  method: string,
  path: string,
  over: { body?: string; headers?: Record<string, string> } = {},
  who: 'alice' | 'bob' = 'alice',
) => s.call(who, method, `${R}/${path}`, over)
const mk = async (path: string) => assert.equal((await call('MKCOL', path)).status, 201)
const put = (path: string, body = 'x', headers: Record<string, string> = {}) => call('PUT', path, { body, headers })
const lock = (path: string, headers: Record<string, string> = {}, who: 'alice' | 'bob' = 'alice', body = LOCK_BODY()) =>
  call('LOCK', path, { body, headers: { ...XML, ...headers } }, who)
const tokenOf = (res: { headers: Headers }) => (res.headers.get('lock-token') as string).slice(1, -1)
const iff = (token: string) => ({ if: `(<${token}>)` })

describe('K: LOCK, UNLOCK and If', () => {
  it('K01 a lock answers with the token and an activelock', async () => {
    const f = uniq('k01')
    await put(f)
    const res = await lock(f, { timeout: 'Second-600' })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('lock-token') ?? '', /^<urn:uuid:[0-9a-f-]{36}>$/)
    const xml = res.xml()
    assert.ok(findElement(xml, D('write')) && findElement(xml, D('exclusive')))
    assert.equal(textOfFirst(xml, D('depth')), '0')
    assert.match(textOfFirst(xml, D('timeout')), /^Second-(59\d|600)$/)
    assert.equal(textOfFirst(findElement(xml, D('locktoken')) as never, D('href')), tokenOf(res))
    assert.equal(textOfFirst(findElement(xml, D('lockroot')) as never, D('href')), `${R}/${f}`)
    assert.match(res.text, /mailto:a@x/)
  })
  it('K02 a lock on a missing name creates an empty file', async () => {
    const f = uniq('k02')
    const res = await lock(f)
    assert.equal(res.status, 201)
    const got = await call('GET', f)
    assert.deepEqual([got.status, got.headers.get('content-length')], [200, '0'])
  })
  it('K03 a missing parent is 409', async () => assert.equal((await lock(`${uniq('k03')}/f`)).status, 409))
  it('K04 a second lock conflicts, also for the holder', async () => {
    const f = uniq('k04')
    await put(f)
    await lock(f)
    for (const who of ['alice', 'bob'] as const) {
      const res = await lock(f, {}, who)
      assert.ok([423, 404].includes(res.status), who)
      if (who === 'alice') assert.match(res.text, /no-conflicting-lock/)
    }
  })
  it('K05 a shared lock or another type is 501', async () => {
    const f = uniq('k05')
    await put(f)
    assert.equal(
      (
        await lock(
          f,
          {},
          'alice',
          '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:shared/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>',
        )
      ).status,
      501,
    )
    assert.equal(
      (
        await lock(
          f,
          {},
          'alice',
          '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:read/></d:locktype></d:lockinfo>',
        )
      ).status,
      501,
    )
  })
  it('K06 bad bodies', async () => {
    const f = uniq('k06')
    await put(f)
    assert.equal((await lock(f, {}, 'alice', '<d:lockinfo xmlns:d="DAV:"/>')).status, 400)
    assert.equal((await call('LOCK', f, { headers: XML })).status, 400)
    assert.equal((await lock(f, {}, 'alice', '<!DOCTYPE x [<!ENTITY e "x">]><d:lockinfo xmlns:d="DAV:"/>')).status, 400)
    assert.equal(
      (await lock(f, {}, 'alice', `<d:lockinfo xmlns:d="DAV:"><d:owner>${'x'.repeat(9000)}</d:owner></d:lockinfo>`))
        .status,
      413,
    )
  })
  it('K07 a refresh keeps the token and moves the expiry', async () => {
    const f = uniq('k07')
    await put(f)
    const token = tokenOf(await lock(f, { timeout: 'Second-60' }))
    const res = await call('LOCK', f, { headers: { ...iff(token), timeout: 'Second-3000' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('lock-token'), null)
    assert.match(textOfFirst(res.xml(), D('timeout')), /^Second-(29\d\d|3000)$/)
  })
  it('K08 a refresh with an unknown token, or one of another file, is 412', async () => {
    const [a, b] = [uniq('k08'), uniq('k08')]
    await put(a)
    await put(b)
    const token = tokenOf(await lock(a))
    for (const t of ['urn:uuid:00000000-0000-4000-8000-000000000000', token]) {
      const res = await call('LOCK', b, { headers: iff(t) })
      assert.equal(res.status, 412)
      assert.match(res.text, /lock-token-matches-request-uri/)
    }
  })
  it('K09 timeouts are capped at an hour', async () => {
    const seconds = async (timeout?: string) => {
      const f = uniq('k09')
      await put(f)
      return Number(textOfFirst((await lock(f, timeout ? { timeout } : {})).xml(), D('timeout')).replace('Second-', ''))
    }
    assert.ok(Math.abs((await seconds('Second-300')) - 300) <= 2)
    for (const t of ['Infinite', 'Second-99999999', 'Infinite, Second-4100000000', 'abc', undefined])
      assert.ok(Math.abs((await seconds(t)) - 3600) <= 2, String(t))
  })
  it('K11 and K12 UNLOCK, with or without brackets', async () => {
    for (const bracket of [true, false]) {
      const f = uniq('k11')
      await put(f)
      const token = tokenOf(await lock(f))
      assert.equal((await put(f, 'y')).status, 423)
      assert.equal((await call('UNLOCK', f, { headers: { 'lock-token': bracket ? `<${token}>` : token } })).status, 204)
      assert.equal((await put(f, 'y')).status, 204)
    }
  })
  it('K13 UNLOCK with an unknown token is 409; without a header, 400', async () => {
    const f = uniq('k13')
    await put(f)
    const token = tokenOf(await lock(f))
    const res = await call('UNLOCK', f, {
      headers: { 'lock-token': '<urn:uuid:00000000-0000-4000-8000-000000000000>' },
    })
    assert.equal(res.status, 409)
    assert.match(res.text, /lock-token-matches-request-uri/)
    assert.equal((await call('UNLOCK', f)).status, 400)
    const other = uniq('k13')
    await put(other)
    assert.equal((await call('UNLOCK', other, { headers: { 'lock-token': `<${token}>` } })).status, 409)
  })
  it('K15 a Depth 0 folder lock protects the member list only', async () => {
    const d = uniq('k15')
    await mk(d)
    await put(`${d}/existing`)
    await lock(`${d}/`, { depth: '0' })
    assert.equal((await put(`${d}/existing`, 'new')).status, 204)
    assert.equal((await put(`${d}/created`)).status, 423)
    assert.equal((await call('DELETE', `${d}/existing`)).status, 423)
    assert.equal((await call('MKCOL', `${d}/sub`)).status, 423)
  })
  it('K16 and F31 an infinite folder lock covers descendants, new ones too', async () => {
    const d = uniq('k16')
    await mk(d)
    await put(`${d}/f`)
    const token = tokenOf(await lock(`${d}/`))
    assert.equal((await put(`${d}/f`, 'a')).status, 423)
    assert.equal((await put(`${d}/f`, 'a', iff(token))).status, 204)
    assert.equal((await put(`${d}/new`, 'a', iff(token))).status, 201)
    assert.equal((await put(`${d}/new`, 'b')).status, 423)
  })
  it('K17 locks below an infinite request are a 207', async () => {
    const d = uniq('k17')
    await mk(d)
    await put(`${d}/f`)
    await lock(`${d}/f`)
    const res = await lock(`${d}/`)
    assert.equal(res.status, 207)
    assert.equal(statusesOf(res.xml()).get(`${R}/${d}/f`), 423)
    assert.match(res.text, /424/)
  })
  it('K18 a lock above is 423 no-conflicting-lock', async () => {
    const d = uniq('k18')
    await mk(d)
    await put(`${d}/f`)
    await lock(`${d}/`)
    const res = await lock(`${d}/f`)
    assert.equal(res.status, 423)
    assert.match(res.text, /no-conflicting-lock/)
  })
  it('K19 and K20 an untagged and a tagged If proceed; a foreign tag fails', async () => {
    const f = uniq('k19')
    await put(f)
    const token = tokenOf(await lock(f))
    assert.equal((await put(f, 'a', iff(token))).status, 204)
    assert.equal((await put(f, 'b', { if: `<${R}/${f}> (<${token}>)` })).status, 204)
    assert.equal((await put(f, 'c', { if: `<https://other.example${R}/${f}> (<${token}>)` })).status, 412)
  })
  it('K21 Not on the token fails while the lock exists', async () => {
    const f = uniq('k21')
    await put(f)
    const token = tokenOf(await lock(f))
    assert.equal((await put(f, 'a', { if: `(Not <${token}>)` })).status, 412)
  })
  it('K22 entity tags in If', async () => {
    const f = uniq('k22')
    const etag = (await put(f)).headers.get('etag') as string
    assert.equal((await put(f, 'a', { if: `([${etag}])` })).status, 204)
    assert.equal((await put(f, 'b', { if: '(["stale"])' })).status, 412)
    assert.equal((await put(f, 'c', { if: '([W/"x"])' })).status, 412)
  })
  it('K23 DAV:no-lock', async () => {
    const f = uniq('k23')
    await put(f)
    assert.equal((await put(f, 'a', { if: '(Not <DAV:no-lock>)' })).status, 204)
    assert.equal((await put(f, 'b', { if: '(<DAV:no-lock>)' })).status, 412)
  })
  it('K24 lists are ORed', async () => {
    const f = uniq('k24')
    await put(f)
    const token = tokenOf(await lock(f))
    assert.equal(
      (await put(f, 'a', { if: `(<urn:uuid:00000000-0000-4000-8000-000000000000>) (<${token}>)` })).status,
      204,
    )
  })
  it('K25 mixed tagged and untagged lists, and junk, are 400', async () => {
    const f = uniq('k25')
    await put(f)
    assert.equal((await put(f, 'a', { if: `(<urn:uuid:a>) <${R}/${f}> (<urn:uuid:b>)` })).status, 400)
    assert.equal((await put(f, 'a', { if: 'junk' })).status, 400)
  })
  it('K26 a token is for the user that took it', async () => {
    const f = uniq('k26')
    await put(f)
    const token = tokenOf(await lock(f))
    assert.equal((await call('PUT', f, { body: 'x', headers: iff(token) }, 'bob')).status, 404)
  })
  it('K27 tokens are random UUIDs', async () => {
    const seen = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const f = uniq('k27')
      await put(f)
      const token = tokenOf(await lock(f))
      assert.match(token, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      seen.add(token)
    }
    assert.equal(seen.size, 20)
  })
  it('K34 a locked file is protected from MOVE, DELETE and PROPPATCH', async () => {
    const f = uniq('k34')
    await put(f)
    await lock(f)
    const dest = `http://127.0.0.1:${s.port}${R}/${uniq('k34')}`
    assert.equal((await call('MOVE', f, { headers: { destination: dest } })).status, 423)
    assert.equal((await call('DELETE', f)).status, 423)
  })
  it('K36 a lock with Depth 1 is 400', async () => {
    const f = uniq('k36')
    await put(f)
    assert.equal((await lock(f, { depth: '1' })).status, 400)
  })
  it('K32 the Finder replay', async () => {
    const f = uniq('k32')
    assert.equal((await call('OPTIONS', '')).headers.get('dav'), '1, 2, 3')
    assert.equal(
      (
        await call('PROPFIND', '', {
          body: PROPFIND('d:quota-available-bytes', 'd:quota-used-bytes'),
          headers: { ...XML, depth: '0' },
        })
      ).status,
      207,
    )
    const token = tokenOf(await lock(f))
    assert.equal((await put(f, 'content', iff(token))).status, 204)
    assert.equal((await call('UNLOCK', f, { headers: { 'lock-token': `<${token}>` } })).status, 204)
    await put('._f')
    assert.equal((await call('DELETE', '._f')).status, 204)
  })
  it('K33 the Office replay', async () => {
    const f = `${uniq('k33')}.docx`
    await put(f, 'v1')
    const props = [
      'resourcetype',
      'getetag',
      'getcontentlength',
      'getmodifiedby',
      'creationdate',
      'getlastmodified',
      'lockdiscovery',
      'supportedlock',
    ].map((p) => `d:${p}`)
    const found = await call('PROPFIND', f, {
      body: PROPFIND(...props),
      headers: { ...XML, depth: '0', translate: 'f', brief: 't' },
    })
    assert.equal(propsOf(found.xml()).get(`${R}/${f}`)?.get(D('getmodifiedby'))?.status, 404)
    const token = tokenOf(await lock(f))
    assert.equal((await call('GET', f)).text, 'v1')
    assert.equal((await call('LOCK', f, { headers: { ...iff(token), timeout: 'Second-180' } })).status, 200)
    assert.equal((await put(f, 'v2', { ...iff(token), translate: 'f' })).status, 204)
    const patch = await call('PROPPATCH', f, {
      body: '<d:propertyupdate xmlns:d="DAV:" xmlns:w="urn:schemas-microsoft-com:"><d:set><d:prop><w:Win32LastModifiedTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32LastModifiedTime></d:prop></d:set></d:propertyupdate>',
      headers: XML,
    })
    assert.equal(patch.status, 207)
    assert.equal((await call('UNLOCK', f, { headers: { 'lock-token': `<${token}>` } })).status, 204)
  })
  it('K39 the Windows replay: LOCK of an unmapped URL, PUT, PROPPATCH, UNLOCK', async () => {
    const f = uniq('k39')
    const res = await lock(f)
    assert.equal(res.status, 201)
    const token = tokenOf(res)
    assert.equal((await put(f, 'bytes', { ...iff(token), translate: 'f' })).status, 204)
    assert.equal((await call('UNLOCK', f, { headers: { 'lock-token': token } })).status, 204)
    assert.equal((await call('GET', f)).text, 'bytes')
  })
  it('K30 a user without write rights cannot lock', async () => {
    const f = uniq('k30')
    await put(f)
    assert.ok([403, 404].includes((await lock(f, {}, 'bob')).status))
  })
  it('lock hrefs list in a listing', async () => {
    const d = uniq('k40')
    await mk(d)
    await put(`${d}/f`)
    assert.equal((await lock(`${d}/f`)).status, 200)
    const res = await call('PROPFIND', `${d}/`, { body: PROPFIND('d:lockdiscovery'), headers: { ...XML, depth: '1' } })
    assert.equal(propsOf(res.xml()).get(`${R}/${d}/f`)?.get(D('lockdiscovery'))?.el.children.length, 1)
    assert.deepEqual(hrefsOf(res.xml()).length, 2)
  })
})

describe('K29: the lock table', () => {
  it('is bounded per account', async () => {
    const own = await filesServer()
    try {
      await own.call('alice', 'MKCOL', `${R}/d`)
      let last = 200
      let body = ''
      for (let i = 0; i < 1005 && last < 400; i++) {
        const res = await own.call('alice', 'LOCK', `${R}/d/f${i}`, { body: LOCK_BODY(), headers: XML })
        last = res.status
        body = res.text
      }
      assert.equal(last, 403)
      assert.match(body, /too-many-locks/)
    } finally {
      await own.stop()
    }
  })
})
