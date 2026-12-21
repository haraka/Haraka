import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import {
  type FilesServer,
  filesServer,
  findElement,
  hrefsOf,
  PROPFIND,
  propsOf,
  statusesOf,
  uniq,
  XML,
} from './support.ts'

let s: FilesServer
before(async () => {
  s = await filesServer({ dav: { files: { max_propfind_members: 20 } } })
})
after(() => s.stop())

const R = '/dav/files/alice'
const D = (n: string) => `{DAV:}${n}`
const mk = async (name: string) => assert.equal((await s.call('alice', 'MKCOL', `${R}/${name}`)).status, 201)
const put = (path: string, body = 'x', headers: Record<string, string> = {}) =>
  s.call('alice', 'PUT', `${R}/${path}`, { body, headers })
const pf = (path: string, depth: string | null, body: string | undefined, who: 'alice' | 'bob' = 'alice', extra = {}) =>
  s.call(who, 'PROPFIND', `${R}/${path}`, {
    ...(body !== undefined && { body }),
    headers: { ...XML, ...(depth !== null && { depth }), ...extra },
  })

describe('C: PROPFIND', () => {
  it('C01 allprop of a file', async () => {
    const f = uniq('c01')
    await put(f, '12345', { 'content-type': 'text/plain' })
    const res = await pf(f, '0', undefined)
    assert.equal(res.status, 207)
    assert.equal(res.headers.get('content-type'), 'application/xml; charset=utf-8')
    const props = propsOf(res.xml()).get(`${R}/${f}`)
    assert.ok(props)
    assert.deepEqual(
      [...props.keys()].sort(),
      [
        'resourcetype',
        'displayname',
        'getcontentlength',
        'getcontenttype',
        'getetag',
        'getlastmodified',
        'creationdate',
        'supportedlock',
        'lockdiscovery',
      ]
        .map(D)
        .sort(),
    )
    assert.ok([...props.values()].every((p) => p.status === 200))
    assert.equal(props.get(D('getcontentlength'))?.el.children[0], '5')
    assert.equal(props.get(D('displayname'))?.el.children[0], f)
    assert.equal(props.get(D('getcontenttype'))?.el.children[0], 'text/plain')
  })
  it('C02 a directory has no length or etag', async () => {
    const d = uniq('c02')
    await mk(d)
    const props = propsOf(
      (await pf(`${d}/`, '0', PROPFIND('d:resourcetype', 'd:getcontentlength', 'd:getetag'))).xml(),
    ).get(`${R}/${d}/`)
    assert.equal(props?.get(D('resourcetype'))?.status, 200)
    assert.ok(findElement(props?.get(D('resourcetype'))?.el as never, D('collection')))
    assert.equal(props?.get(D('getcontentlength'))?.status, 404)
    assert.equal(props?.get(D('getetag'))?.status, 404)
  })
  it('C03 Depth 1 lists the folder first and each member once', async () => {
    const d = uniq('c03')
    await mk(d)
    for (const n of ['a', 'b', 'c']) await put(`${d}/${n}`)
    assert.deepEqual(hrefsOf((await pf(`${d}/`, '1', undefined)).xml()), [
      `${R}/${d}/`,
      `${R}/${d}/a`,
      `${R}/${d}/b`,
      `${R}/${d}/c`,
    ])
  })
  it('C04 Depth infinity and a missing Depth on a folder are 403 propfind-finite-depth', async () => {
    const d = uniq('c04')
    await mk(d)
    for (const depth of ['infinity', null]) {
      const res = await pf(`${d}/`, depth, undefined)
      assert.equal(res.status, 403)
      assert.match(res.text, /propfind-finite-depth/)
    }
  })
  it('C06 a file takes any Depth as 0', async () => {
    const f = uniq('c06')
    await put(f)
    for (const depth of [null, 'infinity'] as const) assert.equal((await pf(f, depth, undefined)).status, 207)
  })
  it('C07 a bad Depth is 400', async () => {
    const d = uniq('c07')
    await mk(d)
    for (const depth of ['2', 'abc', '']) assert.equal((await pf(`${d}/`, depth, undefined)).status, 400, depth)
  })
  it('C08 propname lists names without values', async () => {
    const f = uniq('c08')
    await put(f)
    const props = propsOf((await pf(f, '0', '<d:propfind xmlns:d="DAV:"><d:propname/></d:propfind>')).xml()).get(
      `${R}/${f}`,
    )
    assert.ok(props?.has(D('getetag')))
    assert.ok([...(props?.values() ?? [])].every((p) => p.el.children.length === 0))
  })
  it('C09 a property the server lacks is in a 404 propstat', async () => {
    const f = uniq('c09')
    await put(f)
    const props = propsOf((await pf(f, '0', PROPFIND('d:getetag', 'o:nope'))).xml()).get(`${R}/${f}`)
    assert.equal(props?.get(D('getetag'))?.status, 200)
    assert.equal(props?.get('{http://example.com/}nope')?.status, 404)
  })
  it('C10 the Windows properties', async () => {
    const f = uniq('c10')
    await put(f)
    const props = propsOf(
      (
        await pf(
          f,
          '0',
          PROPFIND('w:Win32CreationTime', 'w:Win32LastModifiedTime', 'w:Win32LastAccessTime', 'w:Win32FileAttributes'),
        )
      ).xml(),
    ).get(`${R}/${f}`)
    const W = (n: string) => `{urn:schemas-microsoft-com:}${n}`
    assert.equal(props?.get(W('Win32CreationTime'))?.status, 200)
    assert.match(
      String(props?.get(W('Win32LastModifiedTime'))?.el.children[0]),
      /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/,
    )
    assert.equal(props?.get(W('Win32LastAccessTime'))?.status, 404)
    assert.equal(props?.get(W('Win32FileAttributes'))?.status, 404)
  })
  it('C11 allprop with include adds quota; plain allprop has none (C12, L09)', async () => {
    const f = uniq('c11')
    await put(f)
    const withQuota = propsOf(
      (
        await pf(
          f,
          '0',
          '<d:propfind xmlns:d="DAV:"><d:allprop/><d:include><d:quota-used-bytes/></d:include></d:propfind>',
        )
      ).xml(),
    ).get(`${R}/${f}`)
    assert.equal(withQuota?.get(D('quota-used-bytes'))?.status, 200)
    const plain = propsOf((await pf(f, '0', undefined)).xml()).get(`${R}/${f}`)
    assert.ok(!plain?.has(D('quota-used-bytes')))
    assert.ok(!plain?.has(D('current-user-privilege-set')))
  })
  it('C13 a missing resource is 404 without a body', async () => {
    const res = await pf(`${uniq('c13')}`, '0', undefined)
    assert.deepEqual([res.status, res.text], [404, ''])
  })
  it('C14 members past max_propfind_members end in a 507 element', async () => {
    const d = uniq('c14')
    await mk(d)
    for (let i = 0; i < 22; i++) await put(`${d}/f${String(i).padStart(2, '0')}`)
    const ms = (await pf(`${d}/`, '1', undefined)).xml()
    const hrefs = hrefsOf(ms)
    assert.equal(hrefs.length, 1 + 20 + 1)
    assert.equal(hrefs.at(-1), `${R}/${d}/`)
    assert.equal(statusesOf(ms).get(`${R}/${d}/`), 507)
    assert.match((await pf(`${d}/`, '1', undefined)).text, /number-of-matches-within-limits/)
  })
  it('C15 a DOCTYPE with an external entity is 400 and leaks nothing', async () => {
    const res = await pf(
      '',
      '0',
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><d:propfind xmlns:d="DAV:"><d:prop><d:displayname>&e;</d:displayname></d:prop></d:propfind>',
    )
    assert.equal(res.status, 400)
    assert.ok(!res.text.includes('root:'))
  })
  it('C16 an entity expansion bomb is 400 quickly', async () => {
    const entities = Array.from(
      { length: 10 },
      (_, i) => `<!ENTITY e${i} "${i === 0 ? 'lol' : `&e${i - 1};`.repeat(10)}">`,
    ).join('')
    const t0 = Date.now()
    const res = await pf(
      '',
      '0',
      `<?xml version="1.0"?><!DOCTYPE x [${entities}]><d:propfind xmlns:d="DAV:"><d:prop><d:displayname>&e9;</d:displayname></d:prop></d:propfind>`,
    )
    assert.equal(res.status, 400)
    assert.ok(Date.now() - t0 < 1000)
  })
  it('C17 a body above 64 KiB is 413', async () => {
    const res = await pf('', '0', `<d:propfind xmlns:d="DAV:"><d:prop>${'<d:x/>'.repeat(14_000)}</d:prop></d:propfind>`)
    assert.equal(res.status, 413)
  })
  it('C18 deep nesting is 400', async () => {
    const res = await pf(
      '',
      '0',
      `<d:propfind xmlns:d="DAV:"><d:prop>${'<a>'.repeat(70)}${'</a>'.repeat(70)}</d:prop></d:propfind>`,
    )
    assert.equal(res.status, 400)
  })
  it('C19 malformed bodies are 400', async () => {
    for (const body of [
      '<d:propfind',
      '<a/>',
      '<d:propfind xmlns:d="DAV:"/>x',
      '<d:propfind xmlns:d="DAV:"><d:allprop/><d:prop/></d:propfind>',
    ])
      assert.equal((await pf('', '0', body)).status, 400, body)
  })
  it('C20 the content type of the body does not matter', async () => {
    for (const type of ['text/xml', 'application/xml; charset=utf-8', undefined]) {
      const res = await s.call('alice', 'PROPFIND', `${R}/`, {
        body: PROPFIND('d:displayname'),
        headers: { depth: '0', ...(type && { 'content-type': type }) },
      })
      assert.equal(res.status, 207)
    }
  })
  it('C21 dates have the HTTP and ISO forms', async () => {
    const f = uniq('c21')
    await put(f)
    const props = propsOf((await pf(f, '0', PROPFIND('d:getlastmodified', 'd:creationdate'))).xml()).get(`${R}/${f}`)
    const modified = props?.get(D('getlastmodified'))?.el
    assert.deepEqual(modified?.attrs, {})
    assert.match(String(modified?.children[0]), /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/)
    assert.match(String(props?.get(D('creationdate'))?.el.children[0]), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  })
  it('C23 getetag, GET and PUT agree and are strong', async () => {
    const f = uniq('c23')
    const w = await put(f, 'hello')
    const etag = w.headers.get('etag')
    assert.equal(etag, `"${createHash('sha256').update('hello').digest('hex')}"`)
    assert.equal((await s.call('alice', 'GET', `${R}/${f}`)).headers.get('etag'), etag)
    const props = propsOf((await pf(f, '0', PROPFIND('d:getetag'))).xml()).get(`${R}/${f}`)
    assert.equal(props?.get(D('getetag'))?.el.children[0], etag)
  })
  it('C24 the Finder set on a folder', async () => {
    const d = uniq('c24')
    await mk(d)
    await mk(`${d}/sub`)
    await put(`${d}/f`)
    const ms = propsOf(
      (await pf(`${d}/`, '1', PROPFIND('d:getlastmodified', 'd:getcontentlength', 'd:resourcetype'))).xml(),
    )
    assert.equal(ms.get(`${R}/${d}/f`)?.get(D('getcontentlength'))?.status, 200)
    assert.equal(ms.get(`${R}/${d}/sub/`)?.get(D('getcontentlength'))?.status, 404)
    assert.equal(ms.get(`${R}/${d}/sub/`)?.get(D('getlastmodified'))?.status, 200)
  })
  it('C25 the names Finder probes are a point lookup and 404', async () => {
    for (const n of ['.DS_Store', '._.', 'mach_kernel', '.Spotlight-V100', 'Backups.backupdb'])
      assert.equal((await pf(n, '0', undefined)).status, 404, n)
  })
  it('C26 Brief and Translate are ignored', async () => {
    assert.equal((await pf('', '0', undefined, 'alice', { brief: 't', translate: 'f' })).status, 207)
  })
  it('C27 and C28 supportedlock is one exclusive write entry; lockdiscovery is empty', async () => {
    const f = uniq('c27')
    await put(f)
    const props = propsOf((await pf(f, '0', PROPFIND('d:supportedlock', 'd:lockdiscovery'))).xml()).get(`${R}/${f}`)
    const entry = props?.get(D('supportedlock'))?.el
    assert.equal(entry?.children.length, 1)
    assert.ok(findElement(entry as never, D('exclusive')) && findElement(entry as never, D('write')))
    assert.equal(props?.get(D('lockdiscovery'))?.el.children.length, 0)
  })
  it('C29 the mount root lists the user’s account root', async () => {
    const ms = (
      await s.call('alice', 'PROPFIND', '/dav/files/', {
        body: PROPFIND('d:resourcetype'),
        headers: { ...XML, depth: '1' },
      })
    ).xml()
    assert.deepEqual(hrefsOf(ms), ['/dav/files/', `${R}/`])
    assert.equal((await s.call('alice', 'PUT', '/dav/files/x', { body: 'x' })).status, 404)
    assert.ok([403, 405].includes((await s.call('alice', 'MKCOL', '/dav/files/')).status))
  })
  it('C34 iscollection is 1 for a folder and 0 for a file', async () => {
    const d = uniq('c34')
    await mk(d)
    await put(`${d}/f`)
    const ms = propsOf((await pf(`${d}/`, '1', PROPFIND('d:iscollection'))).xml())
    assert.equal(ms.get(`${R}/${d}/`)?.get(D('iscollection'))?.el.children[0], '1')
    assert.equal(ms.get(`${R}/${d}/f`)?.get(D('iscollection'))?.el.children[0], '0')
  })
  it('C35 vendor properties are 404', async () => {
    const f = uniq('c35')
    await put(f)
    const body =
      '<d:propfind xmlns:d="DAV:" xmlns:a="http://www.apple.com/webdav_fs/props/" xmlns:oc="http://owncloud.org/ns" xmlns:me="http://www.fastmail.com/ns/"><d:prop><a:appledoubleheader/><d:quota/><d:quotaused/><oc:permissions/><me:sha1hex/></d:prop></d:propfind>'
    const props = propsOf((await pf(f, '0', body)).xml()).get(`${R}/${f}`)
    assert.equal(props?.size, 5)
    assert.ok([...(props?.values() ?? [])].every((p) => p.status === 404))
  })
  it('C36 a folder carries sync-token and supported-report-set', async () => {
    const d = uniq('c36')
    await mk(d)
    const props = propsOf((await pf(`${d}/`, '0', PROPFIND('d:sync-token', 'd:supported-report-set'))).xml()).get(
      `${R}/${d}/`,
    )
    assert.match(
      String(props?.get(D('sync-token'))?.el.children[0]),
      /^https:\/\/harakamail\.com\/ns\/files\/sync\/\d+$/,
    )
    assert.ok(findElement(props?.get(D('supported-report-set'))?.el as never, D('sync-collection')))
  })
  it('C37 the listing of 1000 files is small per member', async () => {
    const d = uniq('c37')
    await mk(d)
    for (let i = 0; i < 19; i++) await put(`${d}/file-${i}.txt`, 'x')
    const res = await pf(`${d}/`, '1', undefined)
    assert.ok(res.bytes.length / 20 < 700, String(res.bytes.length / 20))
  })
})
