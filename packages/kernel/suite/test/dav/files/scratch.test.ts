import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { Grantee } from 'haraka/core'
import type { FileNodeId } from '#files'
import {
  email,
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
const ORIGIN = { protocol: 'system', principal: null, session: null } as const
const call = (method: string, path: string, over: { body?: string; headers?: Record<string, string> } = {}) =>
  s.call('alice', method, `${R}/${path}`, over)
const put = (path: string, body = 'x', headers: Record<string, string> = {}) => call('PUT', path, { body, headers })
const mkcol = async (path: string) => assert.equal((await call('MKCOL', path)).status, 201)
const move = (from: string, to: string, method = 'MOVE') =>
  call(method, from, { headers: { destination: `http://127.0.0.1:${s.port}${R}/${to}` } })
const list = async (path: string, who: 'alice' | 'bob' = 'alice', root = R) => {
  const res = await s.call(who, 'PROPFIND', `${root}/${path}`, {
    body: PROPFIND('d:displayname'),
    headers: { ...XML, depth: '1' },
  })
  assert.equal(res.status, 207, res.text)
  return hrefsOf(res.xml())
    .slice(1)
    .map((h) => decodeURIComponent(h).replace(decodeURIComponent(`${root}/${path}`), ''))
}
const folder = async () => {
  const d = uniq('s')
  await mkcol(d)
  return d
}

/** What JMAP FileNode/query, Quota/get and the webmail Files view read: the store's own tree. */
async function treeOf(who: 'alice' | 'bob' = 'alice') {
  const view = await s.view(who)
  const names: string[] = []
  const walk = async (id: FileNodeId, prefix: string) => {
    for (let after: string | undefined; ; ) {
      const page = await view.list(id, { limit: 500, ...(after !== undefined && { after }) })
      for (const n of page.items) {
        names.push(`${prefix}${n.name}`)
        if (n.type === 'directory') await walk(n.id, `${prefix}${n.name}/`)
      }
      if (page.next === null) return
      after = page.next
    }
  }
  await walk((await view.root()).id, '')
  return { names, quota: await view.quota(), usage: await view.usage() }
}
/** Nothing under `d` is in the store's tree: what JMAP and the webmail show. */
const nothingIn = async (d: string) =>
  assert.deepEqual(
    (await treeOf()).names.filter((n) => n.startsWith(`${d}/`)),
    [],
    'the tree stays empty',
  )
const trashOf = async () => {
  const view = await s.view('alice')
  return (await view.list((await view.trashRoot()).id, { limit: 500 })).items.map((n) => n.name)
}

describe('S: Finder clutter is kept out of the file tree', () => {
  it('S01 .DS_Store is stored, served and listed over WebDAV and never reaches the tree', async () => {
    const d = await folder()
    const before = await treeOf()
    const res = await put(`${d}/.DS_Store`, 'finder-state')
    assert.equal(res.status, 201)
    assert.match(res.headers.get('etag') ?? '', /^"[0-9a-f]{64}"$/)
    const got = await call('GET', `${d}/.DS_Store`)
    assert.deepEqual(
      [got.status, got.text, got.headers.get('etag'), got.headers.get('content-length')],
      [200, 'finder-state', res.headers.get('etag'), '12'],
    )
    assert.ok(got.headers.get('last-modified'))
    const head = await call('HEAD', `${d}/.DS_Store`)
    assert.deepEqual([head.status, head.headers.get('content-length')], [200, '12'])
    const ranged = await call('GET', `${d}/.DS_Store`, { headers: { range: 'bytes=7-' } })
    assert.deepEqual([ranged.status, ranged.text], [206, 'state'])
    assert.deepEqual(await list(`${d}/`), ['.DS_Store'])
    const self = await call('PROPFIND', `${d}/.DS_Store`, {
      body: PROPFIND('d:getcontentlength', 'd:getetag', 'd:resourcetype'),
      headers: { ...XML, depth: '0' },
    })
    assert.equal(self.status, 207)
    const props = propsOf(self.xml()).get(`${R}/${d}/.DS_Store`)
    assert.deepEqual(props?.get('{DAV:}getcontentlength')?.el.children, ['12'])
    assert.equal((await put(`${d}/.DS_Store`, 'again')).status, 204)
    assert.equal((await call('GET', `${d}/.DS_Store`)).text, 'again')
    const after = await treeOf()
    assert.deepEqual(after.names, before.names, 'JMAP and the webmail see only the folder')
    assert.deepEqual([after.usage, after.quota.used], [before.usage, before.quota.used], 'no usage')
  })

  it('S03 DELETE removes it and Trash is unchanged', async () => {
    const d = await folder()
    const trash = await trashOf()
    await put(`${d}/.DS_Store`, 'x')
    await nothingIn(d)
    assert.equal((await call('DELETE', `${d}/.DS_Store`)).status, 204)
    assert.equal((await call('GET', `${d}/.DS_Store`)).status, 404)
    assert.deepEqual(await list(`${d}/`), [])
    assert.deepEqual(await trashOf(), trash)
  })

  it('S04 names are matched without regard to case and NFD', async () => {
    const d = await folder()
    await put(`${d}/.ds_store`, 'a')
    assert.equal((await call('GET', `${d}/.DS_STORE`)).text, 'a')
    await put(`${d}/._u%CC%88`, 'b')
    assert.equal((await call('GET', `${d}/._%C3%BC`)).text, 'b')
    await nothingIn(d)
  })

  it('S05 the other Finder and Windows names are scratch too', async () => {
    const d = await folder()
    const names = ['.Spotlight-V100', '.Trashes', '.fseventsd', '.TemporaryItems', '.apdisk', '.metadata_never_index']
    for (const n of [...names, 'Thumbs.db', 'desktop.ini', '._']) {
      assert.equal((await put(`${d}/${n}`, 'x')).status, 201, n)
      assert.equal((await call('GET', `${d}/${n}`)).text, 'x', n)
    }
    assert.deepEqual(
      (await treeOf()).names.filter((n) => n.startsWith(`${d}/`)),
      [],
    )
  })

  it('S06 Office lock files, tmp and swap files stay real', async () => {
    const d = await folder()
    for (const n of ['~$doc.docx', '.~lock.doc.odt%23', 'y.tmp', 'z.swp'])
      assert.equal((await put(`${d}/${n}`)).status, 201)
    assert.deepEqual((await treeOf()).names.filter((n) => n.startsWith(`${d}/`)).length, 4)
  })

  it('S07 a scratch name that is real in the tree stays real', async () => {
    const d = await folder()
    const view = await s.view('alice')
    const dir = await view.resolve((await view.root()).id, [d])
    await view.put(
      { parent: dir.node.id, name: '.DS_Store' },
      new Blob(['real']).stream() as ReadableStream<Uint8Array>,
      {
        origin: ORIGIN,
      },
    )
    assert.equal((await call('GET', `${d}/.DS_Store`)).text, 'real')
    assert.equal((await put(`${d}/.DS_Store`, 'replaced')).status, 204)
    assert.equal((await call('GET', `${d}/.DS_STORE`)).text, 'replaced')
    assert.deepEqual(await list(`${d}/`), ['.DS_Store'])
    assert.ok((await treeOf()).names.includes(`${d}/.DS_Store`), 'JMAP sees the real node')
    const trash = await trashOf()
    assert.equal((await call('DELETE', `${d}/.DS_Store`)).status, 204)
    assert.deepEqual(await trashOf(), trash, 'a real transient name is still destroyed')
    assert.equal((await call('GET', `${d}/.DS_Store`)).status, 404)
  })

  it('S08 a real node and a scratch entry of one name list once, real first', async () => {
    const d = await folder()
    await put(`${d}/._a`, 'scratch')
    await nothingIn(d)
    const view = await s.view('alice')
    const dir = await view.resolve((await view.root()).id, [d])
    await view.put({ parent: dir.node.id, name: '._a' }, new Blob(['real']).stream() as ReadableStream<Uint8Array>, {
      origin: ORIGIN,
    })
    assert.deepEqual(await list(`${d}/`), ['._a'])
    assert.equal((await call('GET', `${d}/._a`)).text, 'real')
  })

  it('S09 MOVE and COPY between two scratch names', async () => {
    const d = await folder()
    await put(`${d}/._a`, 'apple')
    assert.equal((await move(`${d}/._a`, `${d}/._b`)).status, 201)
    assert.equal((await call('GET', `${d}/._a`)).status, 404)
    assert.equal((await call('GET', `${d}/._b`)).text, 'apple')
    assert.equal((await move(`${d}/._b`, `${d}/._c`, 'COPY')).status, 201)
    assert.equal((await call('GET', `${d}/._b`)).text, 'apple')
    assert.equal((await move(`${d}/._b`, `${d}/._c`, 'COPY')).status, 204)
    assert.equal(
      (await call('COPY', `${d}/._b`, { headers: { destination: `${R}/${d}/._c`, overwrite: 'F' } })).status,
      412,
    )
    assert.equal((await move(`${d}/._b`, `${d}/._b`)).status, 403)
    assert.deepEqual((await list(`${d}/`)).sort(), ['._b', '._c'])
    await nothingIn(d)
  })

  it('S10 MOVE and COPY between a scratch and a real name are 403 and change nothing', async () => {
    const d = await folder()
    await put(`${d}/._a`, 'scratch')
    await put(`${d}/real`, 'real')
    for (const method of ['MOVE', 'COPY']) {
      for (const [from, to] of [
        [`${d}/._a`, `${d}/other`],
        [`${d}/real`, `${d}/._z`],
        [`${d}/._a`, `${d}/real`],
      ] as const) {
        const res = await move(from, to, method)
        assert.equal(res.status, 403, `${method} ${from} ${to}`)
        assert.match(res.text, /scratch-name/)
      }
    }
    assert.equal((await call('GET', `${d}/._a`)).text, 'scratch')
    assert.equal((await call('GET', `${d}/real`)).text, 'real')
    assert.equal((await call('GET', `${d}/other`)).status, 404)
    assert.equal((await call('GET', `${d}/._z`)).status, 404)
  })

  it('S12 LOCK and UNLOCK work in memory and writes need no If header', async () => {
    const d = await folder()
    await put(`${d}/._f`, 'v1')
    const locked = await call('LOCK', `${d}/._f`, { body: LOCK_BODY(), headers: XML })
    assert.equal(locked.status, 200)
    const token = (locked.headers.get('lock-token') as string).slice(1, -1)
    assert.match(token, /^urn:uuid:/)
    assert.match(locked.text, new RegExp(token))
    assert.match(locked.text, /Second-\d+/)
    assert.equal((await put(`${d}/._f`, 'v2')).status, 204)
    assert.equal((await put(`${d}/._f`, 'v3', { if: `(<${token}>)` })).status, 204)
    const found = await call('PROPFIND', `${d}/._f`, {
      body: PROPFIND('d:lockdiscovery'),
      headers: { ...XML, depth: '0' },
    })
    assert.match(found.text, /activelock/)
    const refreshed = await call('LOCK', `${d}/._f`, { headers: { if: `(<${token}>)`, timeout: 'Second-120' } })
    assert.equal(refreshed.status, 200)
    assert.match(refreshed.text, /Second-120/)
    assert.equal((await call('UNLOCK', `${d}/._f`, { headers: { 'lock-token': `<${token}>` } })).status, 204)
    assert.equal((await call('UNLOCK', `${d}/._f`, { headers: { 'lock-token': `<${token}>` } })).status, 409)
    assert.doesNotMatch(
      (await call('PROPFIND', `${d}/._f`, { body: PROPFIND('d:lockdiscovery'), headers: { ...XML, depth: '0' } })).text,
      /activelock/,
    )
    assert.equal((await call('GET', `${d}/._f`)).text, 'v3')
  })

  it('S13 LOCK of an unmapped scratch name creates it empty; a wrong refresh token is 412', async () => {
    const d = await folder()
    const res = await call('LOCK', `${d}/.DS_Store`, { body: LOCK_BODY(), headers: XML })
    assert.equal(res.status, 201)
    const token = (res.headers.get('lock-token') as string).slice(1, -1)
    assert.deepEqual(
      [(await call('GET', `${d}/.DS_Store`)).status, (await call('GET', `${d}/.DS_Store`)).text],
      [200, ''],
    )
    assert.equal((await put(`${d}/.DS_Store`, 'real bytes', { if: `(<${token}>)` })).status, 204)
    assert.equal((await call('LOCK', `${d}/.DS_Store`, { headers: { if: '(<urn:uuid:nope>)' } })).status, 412)
    assert.equal(
      (await call('LOCK', `${d}/.DS_Store`, { body: LOCK_BODY(), headers: { ...XML, depth: '1' } })).status,
      400,
    )
    assert.equal((await call('LOCK', `${d}/missing/._x`, { body: LOCK_BODY(), headers: XML })).status, 409)
    assert.deepEqual(
      (await treeOf()).names.filter((n) => n.startsWith(`${d}/`)),
      [],
    )
  })

  it('S14 a lock of the folder above is presented with the PUT of a scratch name', async () => {
    const d = await folder()
    const res = await call('LOCK', `${d}/`, { body: LOCK_BODY(), headers: XML })
    const token = (res.headers.get('lock-token') as string).slice(1, -1)
    assert.equal((await put(`${d}/._f`, 'x', { if: `(<${token}>)` })).status, 201)
    assert.equal((await put(`${d}/._g`, 'x', { if: '(<urn:uuid:other>)' })).status, 412)
    await nothingIn(d)
  })

  it('S15 REPORT sync-collection never names a scratch entry', async () => {
    const d = await folder()
    const report = (token = '') =>
      call('REPORT', `${d}/`, {
        body: `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
        headers: XML,
      })
    await put(`${d}/real`)
    await put(`${d}/.DS_Store`)
    const first = await report()
    assert.deepEqual(
      hrefsOf(first.xml()).filter((h) => h.startsWith(`${R}/${d}/`)),
      [`${R}/${d}/real`],
    )
    const token = textOfFirst(first.xml(), '{DAV:}sync-token')
    await put(`${d}/._x`)
    await put(`${d}/real2`)
    await call('DELETE', `${d}/.DS_Store`)
    const second = await report(token)
    assert.deepEqual(
      hrefsOf(second.xml()).filter((h) => h.startsWith(`${R}/${d}/`)),
      [`${R}/${d}/real2`],
    )
    assert.equal(
      (await call('REPORT', `${d}/.DS_Store`, { body: '<d:sync-collection xmlns:d="DAV:"/>', headers: XML })).status,
      404,
    )
  })

  it('S16 MKCOL of a scratch name makes a scratch collection that holds scratch children', async () => {
    const d = await folder()
    assert.equal((await call('MKCOL', `${d}/.Trashes`)).status, 201)
    assert.equal((await call('MKCOL', `${d}/.Trashes`)).status, 405)
    assert.equal((await call('MKCOL', `${d}/.Trashes/501`)).status, 201)
    assert.equal((await put(`${d}/.Trashes/501/x`, 'in-trash')).status, 201)
    assert.equal((await put(`${d}/.Trashes/nope/x`, 'x')).status, 409)
    assert.deepEqual(await list(`${d}/`), ['.Trashes/'])
    assert.deepEqual(await list(`${d}/.Trashes/`), ['501/'])
    assert.deepEqual(await list(`${d}/.Trashes/501/`), ['x'])
    await nothingIn(d)
    assert.equal((await call('GET', `${d}/.Trashes/501/x`)).text, 'in-trash')
    assert.equal((await move(`${d}/.Trashes`, `${d}/.fseventsd`)).status, 201)
    assert.equal((await call('GET', `${d}/.fseventsd/501/x`)).text, 'in-trash')
    assert.equal((await call('GET', `${d}/.Trashes/501/x`)).status, 404)
    assert.equal((await call('DELETE', `${d}/.fseventsd`)).status, 204)
    assert.equal((await call('GET', `${d}/.fseventsd/501/x`)).status, 404)
    assert.deepEqual(
      (await treeOf()).names.filter((n) => n.startsWith(`${d}/`)),
      [],
    )
  })

  it('S17 a body on MKCOL is 415 and a PUT onto a scratch collection is 405', async () => {
    const d = await folder()
    assert.equal((await call('MKCOL', `${d}/.Trashes`, { body: 'x' })).status, 415)
    await call('MKCOL', `${d}/.Trashes`)
    assert.equal((await put(`${d}/.Trashes`)).status, 405)
    assert.equal((await put(`${d}/._f/`)).status, 405)
    await put(`${d}/._g`)
    assert.equal((await call('GET', `${d}/._g/`)).status, 404)
    await nothingIn(d)
  })

  it('S18 an invalid name gets the normal refusal and a missing folder is 409', async () => {
    const d = await folder()
    for (const bad of ['._a%3Cb', '._a.', '._a%01']) {
      const res = await put(`${d}/${bad}`)
      assert.equal(res.status, 403, bad)
      assert.match(res.text, /invalid-name/)
    }
    assert.equal((await call('MKCOL', `${d}/.Trashes%3F`)).status, 403)
    assert.equal((await put(`${d}/sub/._x`)).status, 409)
    assert.equal((await put(`${d}/${'._'.padEnd(300, 'a')}`)).status, 403)
  })

  it('S19 a slash or NUL in a segment is 400 and a dot segment is resolved before routing', async () => {
    const d = await folder()
    await call('MKCOL', `${d}/.Trashes`)
    const auth = Buffer.from(`${email('alice')}:secret`).toString('base64')
    const raw = (path: string) =>
      rawExchange(s.port, [
        `PUT ${R}/${path} HTTP/1.1\r\nhost: x\r\nauthorization: Basic ${auth}\r\ncontent-length: 1\r\nconnection: close\r\n\r\nx`,
      ])
    for (const path of [`${d}/.Trashes/a%2Fb`, `${d}/.Trashes/a%00b`, `${d}/._a%2Fb`])
      assert.match(await raw(path), /^HTTP\/1.1 400 /, path)
    assert.match(await raw(`${d}/.Trashes/%2e%2e/._dot`), /^HTTP\/1.1 201 /)
    assert.equal((await call('GET', `${d}/._dot`)).text, 'x')
    assert.equal((await call('GET', `${d}/.Trashes/._dot`)).status, 404)
    await nothingIn(d)
  })

  it('S20 PROPPATCH of Windows times on a scratch entry is accepted; other properties are refused', async () => {
    const d = await folder()
    await put(`${d}/Thumbs.db`)
    const patch = (props: string) =>
      call('PROPPATCH', `${d}/Thumbs.db`, {
        body: `<d:propertyupdate xmlns:d="DAV:" xmlns:w="urn:schemas-microsoft-com:"><d:set><d:prop>${props}</d:prop></d:set></d:propertyupdate>`,
        headers: XML,
      })
    const ok = await patch('<w:Win32FileAttributes>00000020</w:Win32FileAttributes>')
    assert.equal(ok.status, 207)
    assert.match(ok.text, /200/)
    assert.match((await patch('<d:displayname>x</d:displayname>')).text, /403/)
    await nothingIn(d)
    assert.equal(
      (await call('PROPPATCH', `${d}/._missing`, { body: '<d:propertyupdate xmlns:d="DAV:"/>', headers: XML })).status,
      404,
    )
  })

  it('S21 conditional GET works on scratch bytes', async () => {
    const d = await folder()
    const etag = (await put(`${d}/.DS_Store`, 'abc')).headers.get('etag') as string
    assert.equal((await call('GET', `${d}/.DS_Store`, { headers: { 'if-none-match': etag } })).status, 304)
    assert.equal((await call('GET', `${d}/.DS_Store`, { headers: { 'if-match': '"nope"' } })).status, 412)
    assert.equal((await put(`${d}/.DS_Store`, 'x', { 'if-none-match': '*' })).status, 412)
    assert.equal((await put(`${d}/.DS_Store`, 'y', { 'if-match': etag })).status, 204)
    assert.equal((await put(`${d}/.DS_Store`, 'z', { 'if-match': etag })).status, 412)
    assert.equal((await put(`${d}/._fresh`, 'z', { 'if-match': '*' })).status, 412)
    await nothingIn(d)
  })

  it('S22 PUT refuses what a real PUT refuses', async () => {
    const d = await folder()
    assert.equal((await put(`${d}/._f`, 'x', { 'content-range': 'bytes 0-0/1' })).status, 400)
    assert.equal((await put(`${d}/._f`, 'x', { 'content-encoding': 'gzip' })).status, 415)
    assert.equal((await put(`${d}/._f`, 'x', { 'content-type': 'no slash' })).status, 400)
    assert.equal((await call('GET', `${d}/._f`)).status, 404)
    const typed = await put(`${d}/._g`, 'x', { 'content-type': 'Text/Plain; charset=utf-8' })
    assert.equal(typed.status, 201)
    assert.equal((await call('GET', `${d}/._g`)).headers.get('content-type'), 'text/plain')
    assert.equal((await put(`${d}/._h`, 'x', { 'x-oc-mtime': '1700000000' })).headers.get('x-oc-mtime'), 'accepted')
    assert.match((await call('GET', `${d}/._h`)).headers.get('last-modified') ?? '', /14 Nov 2023/)
    await nothingIn(d)
  })

  it('S23 a chunked body is stored', async () => {
    const d = await folder()
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('ab'))
        c.enqueue(new TextEncoder().encode('cd'))
        c.close()
      },
    })
    const res = await s.call('alice', 'PUT', `${R}/${d}/._chunked`, { body })
    assert.equal(res.status, 201)
    assert.equal((await call('GET', `${d}/._chunked`)).text, 'abcd')
    await nothingIn(d)
  })

  it('S24 the root of the account holds scratch names too', async () => {
    assert.equal((await put('.DS_Store', 'root')).status, 201)
    assert.equal((await call('GET', '.DS_Store')).text, 'root')
    assert.ok((await list('')).includes('.DS_Store'))
    assert.ok(!(await treeOf()).names.includes('.DS_Store'))
    await call('DELETE', '.DS_Store')
  })

  it('S25 PUT, GET and PROPFIND of another account are refused as for a real file', async () => {
    const real = await s.call('bob', 'PUT', `${R}/bob-probe`, { body: 'x' })
    for (const [method, path, body] of [
      ['PUT', '._probe', 'x'],
      ['GET', '._probe', undefined],
      ['PROPFIND', '._probe', undefined],
      ['DELETE', '._probe', undefined],
      ['MKCOL', '.Trashes', undefined],
    ] as const) {
      const res = await s.call('bob', method, `${R}/${path}`, {
        ...(body && { body }),
        headers: { ...XML, depth: '0' },
      })
      assert.equal(res.status, real.status, method)
    }
    assert.equal((await s.call(null, 'PUT', `${R}/._probe`, { body: 'x' })).status, 401)
    assert.equal((await call('GET', '._probe')).status, 404)
  })

  it('S26 a Finder session', async () => {
    const d = await folder()
    const f = `${d}/f`
    assert.equal((await put(`${d}/._f`, 'appledouble')).status, 201)
    assert.equal((await put(f, 'content')).status, 201)
    assert.deepEqual((await list(`${d}/`)).sort(), ['._f', 'f'])
    const token = (
      (await call('LOCK', f, { body: LOCK_BODY(), headers: XML })).headers.get('lock-token') as string
    ).slice(1, -1)
    assert.equal((await put(f, 'content2', { if: `(<${token}>)` })).status, 204)
    assert.equal((await call('UNLOCK', f, { headers: { 'lock-token': `<${token}>` } })).status, 204)
    assert.equal((await put(`${d}/.DS_Store`, 'view-settings')).status, 201)
    assert.equal((await call('DELETE', f)).status, 204)
    assert.equal((await call('DELETE', `${d}/._f`)).status, 204)
    assert.deepEqual(await list(`${d}/`), ['.DS_Store'])
    assert.deepEqual(
      (await treeOf()).names.filter((n) => n.startsWith(`${d}/`)),
      [],
    )
    assert.deepEqual((await trashOf()).filter((n) => n.startsWith('f')).length, 1)
  })

  it('S27 rclone uploads Thumbs.db with its mtime header and gets it back', async () => {
    const d = await folder()
    const res = await put(`${d}/Thumbs.db`, 'thumbs', {
      'x-oc-mtime': '1700000000',
      'content-type': 'application/octet-stream',
    })
    assert.equal(res.status, 201)
    assert.equal(res.headers.get('x-oc-mtime'), 'accepted')
    assert.equal((await call('GET', `${d}/Thumbs.db`)).text, 'thumbs')
    assert.deepEqual(
      (await treeOf()).names.filter((n) => n.startsWith(`${d}/`)),
      [],
    )
  })

  it('S28 a scratch collection answers PROPFIND without sync properties', async () => {
    const d = await folder()
    await call('MKCOL', `${d}/.Trashes`)
    const res = await call('PROPFIND', `${d}/.Trashes/`, {
      body: PROPFIND('d:resourcetype', 'd:sync-token', 'd:supported-report-set'),
      headers: { ...XML, depth: '0' },
    })
    const props = propsOf(res.xml()).get(`${R}/${d}/.Trashes/`)
    assert.equal(props?.get('{DAV:}resourcetype')?.status, 200)
    assert.equal(props?.get('{DAV:}sync-token')?.status, 404)
    assert.equal(props?.get('{DAV:}supported-report-set')?.status, 404)
    assert.equal((await call('PROPFIND', `${d}/.Trashes/`, { headers: XML })).status, 403, 'infinite depth')
  })
})

describe('S: shared folders', () => {
  async function share(rights: string) {
    const name = uniq('sh')
    const view = await s.view('alice')
    const root = await view.root()
    const dir = await view.mkdir(root.id, name, { onExists: 'fail', atomic: true, origin: ORIGIN })
    await s.grant('alice', dir.id as FileNodeId, 'bob' as Grantee, rights)
    return { name, mount: `/dav/files/bob/Shared%20with%20me/${encodeURIComponent(`${name} (alice)`)}` }
  }
  const bob = (method: string, path: string, over: { body?: string; headers?: Record<string, string> } = {}) =>
    s.call('bob', method, path, over)

  it('S30 an actor who may insert writes scratch entries the owner never sees', async () => {
    const { name, mount } = await share('lrwix')
    assert.equal((await bob('PUT', `${mount}/.DS_Store`, { body: 'bob-state' })).status, 201)
    assert.equal((await bob('GET', `${mount}/.DS_Store`)).text, 'bob-state')
    assert.deepEqual(await list('', 'bob', mount), ['.DS_Store'])
    assert.equal((await call('GET', `${name}/.DS_Store`)).status, 404)
    assert.deepEqual(await list(`${name}/`), [])
    assert.deepEqual(
      (await treeOf('alice')).names.filter((n) => n.startsWith(name)),
      [name],
    )
    assert.equal((await bob('DELETE', `${mount}/.DS_Store`)).status, 204)
    assert.equal((await bob('GET', `${mount}/.DS_Store`)).status, 404)
  })

  it('S31 the owner writing the same name has a separate entry', async () => {
    const { name, mount } = await share('lrwix')
    await put(`${name}/._x`, 'owner')
    await bob('PUT', `${mount}/._x`, { body: 'guest' })
    assert.equal((await call('GET', `${name}/._x`)).text, 'owner')
    assert.equal((await bob('GET', `${mount}/._x`)).text, 'guest')
  })

  it('S32 an actor who may only read cannot write scratch and still reads nothing it did not write', async () => {
    const { name, mount } = await share('lr')
    await put(`${name}/._x`, 'owner')
    const res = await bob('PUT', `${mount}/._x`, { body: 'x' })
    assert.equal(res.status, 403)
    assert.match(res.text, /need-privileges/)
    assert.equal((await bob('MKCOL', `${mount}/.Trashes`)).status, 403)
    assert.equal((await bob('GET', `${mount}/._x`)).status, 404)
    assert.equal((await bob('DELETE', `${mount}/._x`)).status, 404)
    assert.equal((await bob('LOCK', `${mount}/._y`, { body: LOCK_BODY(), headers: XML })).status, 403)
  })

  it('S33 an actor who may list and insert but not read keeps its own scratch entry readable', async () => {
    const { mount } = await share('li')
    assert.equal((await bob('PUT', `${mount}/._x`, { body: 'x' })).status, 201)
    assert.equal((await bob('GET', `${mount}/._x`)).text, 'x')
  })

  it('S35 an actor with no list right cannot reach the folder, so scratch is out of reach too', async () => {
    const { mount } = await share('i')
    assert.equal((await bob('PUT', `${mount}/._x`, { body: 'x' })).status, 409)
    assert.equal((await bob('GET', `${mount}/._x`)).status, 404)
  })

  it('S34 a revoked share leaves no way to reach the entry', async () => {
    const { name, mount } = await share('lrwix')
    await bob('PUT', `${mount}/._x`, { body: 'x' })
    const view = await s.view('alice')
    const dir = await view.resolve((await view.root()).id, [name])
    await s.grant('alice', dir.node.id as FileNodeId, 'bob' as Grantee, null)
    assert.equal((await bob('GET', `${mount}/._x`)).status, 404)
    assert.deepEqual(
      (await treeOf()).names.filter((n) => n.startsWith(name)),
      [name],
    )
  })
})
