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
const W = (n: string) => `{urn:schemas-microsoft-com:}${n}`
const call = (method: string, path: string, over: { body?: string; headers?: Record<string, string> } = {}) =>
  s.call('alice', method, `${R}/${path}`, over)
const mk = async (path: string) => assert.equal((await call('MKCOL', path)).status, 201)
const put = (path: string, body = 'x', headers: Record<string, string> = {}) => call('PUT', path, { body, headers })
const names = async (path: string) => {
  const res = await call('PROPFIND', path, { body: PROPFIND('d:displayname'), headers: { ...XML, depth: '1' } })
  assert.equal(res.status, 207, res.text)
  return hrefsOf(res.xml())
    .slice(1)
    .map((h) => decodeURIComponent(h).replace(`${R}/${path}`, ''))
}
const patch = (path: string, sets: string, headers: Record<string, string> = {}, who: 'alice' | 'bob' = 'alice') =>
  s.call(who, 'PROPPATCH', `${R}/${path}`, {
    body: `<?xml version="1.0"?><d:propertyupdate xmlns:d="DAV:" xmlns:w="urn:schemas-microsoft-com:" xmlns:o="http://example.com/">${sets}</d:propertyupdate>`,
    headers: { ...XML, ...headers },
  })
const lockToken = async (path: string, headers: Record<string, string> = {}) => {
  const res = await call('LOCK', path, { body: LOCK_BODY(), headers: { ...XML, ...headers } })
  assert.ok([200, 201].includes(res.status), res.text)
  return (res.headers.get('lock-token') as string).slice(1, -1)
}

describe('D: PROPPATCH', () => {
  it('D01 displayname cannot be set', async () => {
    const f = uniq('d01')
    await put(f)
    const res = await patch(f, '<d:set><d:prop><d:displayname>x</d:displayname></d:prop></d:set>')
    assert.equal(res.status, 207)
    assert.match(res.text, /403/)
    assert.match(res.text, /cannot-modify-protected-property/)
    assert.equal((await call('GET', f)).status, 200)
  })
  it('D02 the Windows modified time is stored and the etag stays', async () => {
    const f = uniq('d02')
    const etag = (await put(f)).headers.get('etag')
    const res = await patch(
      f,
      '<d:set><d:prop><w:Win32LastModifiedTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32LastModifiedTime></d:prop></d:set>',
    )
    assert.equal(res.status, 207)
    assert.match(res.text, /200/)
    const props = propsOf(
      (
        await call('PROPFIND', f, { body: PROPFIND('d:getlastmodified', 'd:getetag'), headers: { ...XML, depth: '0' } })
      ).xml(),
    ).get(`${R}/${f}`)
    assert.equal(props?.get(D('getlastmodified'))?.el.children[0], 'Mon, 12 Dec 2011 17:37:08 GMT')
    assert.equal(props?.get(D('getetag'))?.el.children[0], etag)
  })
  it('D03 the Windows creation time is stored', async () => {
    const f = uniq('d03')
    await put(f)
    await patch(
      f,
      '<d:set><d:prop><w:Win32CreationTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32CreationTime></d:prop></d:set>',
    )
    const props = propsOf(
      (await call('PROPFIND', f, { body: PROPFIND('d:creationdate'), headers: { ...XML, depth: '0' } })).xml(),
    ).get(`${R}/${f}`)
    assert.equal(props?.get(D('creationdate'))?.el.children[0], '2011-12-12T17:37:08Z')
  })
  it('D04 access time and attributes are accepted and not kept', async () => {
    const f = uniq('d04')
    await put(f)
    const res = await patch(
      f,
      '<d:set><d:prop><w:Win32LastAccessTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32LastAccessTime><w:Win32FileAttributes>00002002</w:Win32FileAttributes></d:prop></d:set>',
    )
    assert.equal(res.status, 207)
    const props = propsOf(
      (await call('PROPFIND', f, { body: PROPFIND('w:Win32FileAttributes'), headers: { ...XML, depth: '0' } })).xml(),
    ).get(`${R}/${f}`)
    assert.equal(props?.get(W('Win32FileAttributes'))?.status, 404)
  })
  it('D05 one failing property fails the rest with 424 and changes nothing', async () => {
    const f = uniq('d05')
    await put(f)
    const before = (await call('GET', f)).headers.get('last-modified')
    const res = await patch(
      f,
      '<d:set><d:prop><o:x>v</o:x><w:Win32LastModifiedTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32LastModifiedTime></d:prop></d:set>',
    )
    assert.match(res.text, /424/)
    assert.match(res.text, /403/)
    assert.equal((await call('GET', f)).headers.get('last-modified'), before)
  })
  it('D06 removing a dead property is fine', async () => {
    const f = uniq('d06')
    await put(f)
    assert.match((await patch(f, '<d:remove><d:prop><o:x/></d:prop></d:remove>')).text, /200/)
  })
  it('D07 and D08 a locked file: Windows times pass, other changes are 423', async () => {
    const f = uniq('d07')
    await put(f)
    await lockToken(f)
    const win = await patch(
      f,
      '<d:set><d:prop><w:Win32LastModifiedTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32LastModifiedTime></d:prop></d:set>',
    )
    assert.match(win.text, /200/)
    const other = await patch(f, '<d:set><d:prop><o:x>v</o:x></d:prop></d:set>')
    assert.equal(other.status, 423)
    assert.match(other.text, /lock-token-submitted/)
  })
  it('D09 etag, content type and length are protected', async () => {
    const f = uniq('d09')
    await put(f)
    const res = await patch(
      f,
      '<d:set><d:prop><d:getetag>"x"</d:getetag><d:getcontenttype>a/b</d:getcontenttype><d:getcontentlength>1</d:getcontentlength></d:prop></d:set>',
    )
    assert.match(res.text, /cannot-modify-protected-property/)
    for (const name of ['getetag', 'getcontenttype', 'getcontentlength']) assert.ok(res.text.includes(name), name)
  })
  it('D10 a missing resource is 404', async () =>
    assert.equal((await patch(uniq('d10'), '<d:remove><d:prop><o:x/></d:prop></d:remove>')).status, 404))
  it('D11 a wrong root, a DOCTYPE and a big body', async () => {
    const f = uniq('d11')
    await put(f)
    const raw = (body: string) => call('PROPPATCH', f, { body, headers: XML })
    assert.equal((await raw('<a/>')).status, 400)
    assert.equal((await raw('<!DOCTYPE x [<!ENTITY e "x">]><d:propertyupdate xmlns:d="DAV:"/>')).status, 400)
    assert.equal(
      (
        await raw(
          `<d:propertyupdate xmlns:d="DAV:">${'<d:set><d:prop><d:x/></d:prop></d:set>'.repeat(3000)}</d:propertyupdate>`,
        )
      ).status,
      413,
    )
  })
  it('D13 a time in the year 2100 is refused', async () => {
    const f = uniq('d13')
    await put(f)
    const res = await patch(
      f,
      '<d:set><d:prop><w:Win32LastModifiedTime>Fri, 01 Jan 2100 00:00:00 GMT</w:Win32LastModifiedTime></d:prop></d:set>',
    )
    assert.match(res.text, /403/)
  })
})

describe('G: MKCOL', () => {
  it('G01 creates a folder', async () => {
    const d = uniq('g01')
    const res = await call('MKCOL', d)
    assert.deepEqual([res.status, res.headers.get('cache-control')], [201, 'no-cache'])
    const props = propsOf(
      (await call('PROPFIND', `${d}/`, { body: PROPFIND('d:resourcetype'), headers: { ...XML, depth: '0' } })).xml(),
    ).get(`${R}/${d}/`)
    assert.ok(findElement(props?.get(D('resourcetype'))?.el as never, D('collection')))
  })
  it('G02 an existing name is 405', async () => {
    const [d, f] = [uniq('g02'), uniq('g02')]
    await mk(d)
    await put(f)
    assert.equal((await call('MKCOL', d)).status, 405)
    assert.equal((await call('MKCOL', f)).status, 405)
  })
  it('G03 a missing or file parent is 409', async () => {
    const f = uniq('g03')
    await put(f)
    assert.equal((await call('MKCOL', `${uniq('g03')}/b`)).status, 409)
    assert.equal((await call('MKCOL', `${f}/b`)).status, 409)
  })
  it('G04 a body is 415 and an empty one with a content type is fine', async () => {
    assert.equal((await call('MKCOL', uniq('g04'), { body: '<x/>', headers: XML })).status, 415)
    assert.equal(
      (await call('MKCOL', uniq('g04'), { headers: { 'content-type': 'text/xml', 'content-length': '0' } })).status,
      201,
    )
  })
  it('G08 a trailing slash is fine', async () => assert.equal((await call('MKCOL', `${uniq('g08')}/`)).status, 201))
  it('G10 MKCOL on the mount root is refused', async () =>
    assert.ok([403, 405].includes((await s.call('alice', 'MKCOL', '/dav/files/')).status)))
})

describe('H: DELETE and Trash', () => {
  it('H01 a file moves to Trash with its content', async () => {
    const f = uniq('h01')
    const etag = (await put(f, 'bytes')).headers.get('etag')
    assert.equal((await call('DELETE', f)).status, 204)
    assert.equal((await call('GET', f)).status, 404)
    const inTrash = (await names('Trash/')).find((n) => n.startsWith(f))
    assert.ok(inTrash, 'in Trash')
    const res = await call('GET', `Trash/${inTrash}`)
    assert.deepEqual([res.text, res.headers.get('etag')], ['bytes', etag])
  })
  it('H02 a folder takes its subtree', async () => {
    const d = uniq('h02')
    await mk(d)
    await put(`${d}/a`)
    await mk(`${d}/sub`)
    await put(`${d}/sub/b`)
    assert.equal((await call('DELETE', `${d}/`)).status, 204)
    assert.equal((await call('GET', `Trash/${d}/sub/b`)).status, 200)
  })
  it('H03 a missing resource is 404', async () => assert.equal((await call('DELETE', uniq('h03'))).status, 404))
  it('H04 a file in Trash is destroyed', async () => {
    const f = uniq('h04')
    await put(f)
    await call('DELETE', f)
    const quota = async () =>
      propsOf(
        (await call('PROPFIND', '', { body: PROPFIND('d:quota-used-bytes'), headers: { ...XML, depth: '0' } })).xml(),
      )
        .get(`${R}/`)
        ?.get(D('quota-used-bytes'))?.el.children[0]
    const before = Number(await quota())
    assert.equal((await call('DELETE', `Trash/${f}`)).status, 204)
    assert.equal((await call('GET', `Trash/${f}`)).status, 404)
    assert.ok(Number(await quota()) <= before)
  })
  it('H05 Trash and the account root cannot be deleted or moved', async () => {
    assert.equal((await call('DELETE', 'Trash/')).status, 403)
    assert.equal((await call('MOVE', 'Trash/', { headers: { destination: `${R}/Elsewhere` } })).status, 403)
    assert.equal((await call('DELETE', '')).status, 403)
  })
  it('H06 DELETE of a folder takes Depth infinity only', async () => {
    const d = uniq('h06')
    await mk(d)
    assert.equal((await call('DELETE', `${d}/`, { headers: { depth: '0' } })).status, 400)
    assert.equal((await call('DELETE', `${d}/`, { headers: { depth: '1' } })).status, 400)
    assert.equal((await call('DELETE', `${d}/`, { headers: { depth: 'infinity' } })).status, 204)
  })
  it('H07 If-Match', async () => {
    const f = uniq('h07')
    const etag = (await put(f)).headers.get('etag') as string
    assert.equal((await call('DELETE', f, { headers: { 'if-match': '"stale"' } })).status, 412)
    assert.equal((await call('GET', f)).status, 200)
    assert.equal((await call('DELETE', f, { headers: { 'if-match': etag } })).status, 204)
  })
  it('H08 a locked file needs its token', async () => {
    const f = uniq('h08')
    await put(f)
    const token = await lockToken(f)
    const res = await call('DELETE', f)
    assert.equal(res.status, 423)
    assert.match(res.text, /lock-token-submitted/)
    assert.equal((await call('DELETE', f, { headers: { if: `(<${token}>)` } })).status, 204)
    await put(f)
    assert.equal((await call('LOCK', f, { body: LOCK_BODY(), headers: XML })).status, 200)
  })
  it('H09 a locked descendant fails the whole delete as a 207 naming it', async () => {
    const d = uniq('h09')
    await mk(d)
    await put(`${d}/a`)
    await put(`${d}/b`)
    await lockToken(`${d}/b`)
    const res = await call('DELETE', `${d}/`)
    assert.equal(res.status, 207)
    const statuses = statusesOf(res.xml())
    assert.deepEqual([...statuses.entries()], [[`${R}/${d}/b`, 423]])
    assert.equal((await call('GET', `${d}/a`)).status, 200)
  })
  it('H11 two deletes of one name leave two nodes in Trash', async () => {
    const f = uniq('h11')
    await put(f)
    await call('DELETE', f)
    await put(f)
    await call('DELETE', f)
    assert.equal((await names('Trash/')).filter((n) => n.startsWith(f)).length, 2)
  })
  it('H12 transient names are destroyed, not trashed', async () => {
    const before = (await names('Trash/')).length
    for (const n of ['.DS_Store', '._x', 'Thumbs.db', 'desktop.ini', '~$x.docx', 'y.tmp', 'z.swp']) {
      const name = encodeURIComponent(n)
      await put(name)
      assert.equal((await call('DELETE', name)).status, 204, n)
    }
    assert.equal((await names('Trash/')).length, before)
  })
  it('H14 a trailing slash on a file is 404', async () => {
    const f = uniq('h14')
    await put(f)
    assert.equal((await call('DELETE', `${f}/`)).status, 404)
  })
  it('H15 and H16 trash keeps counting; a replaced file is not trashed', async () => {
    const f = uniq('h16')
    await put(f, 'one')
    const before = (await names('Trash/')).length
    await put(f, 'two')
    assert.equal((await names('Trash/')).length, before)
  })
})
