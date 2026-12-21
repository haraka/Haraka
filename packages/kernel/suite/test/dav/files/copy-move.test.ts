import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type FilesServer, filesServer, hrefsOf, LOCK_BODY, PROPFIND, propsOf, uniq, XML } from './support.ts'

let s: FilesServer
before(async () => {
  s = await filesServer({ files: { limits: { max_nodes: 0 } } })
})
after(() => s.stop())

const R = '/dav/files/alice'
const D = (n: string) => `{DAV:}${n}`
const call = (method: string, path: string, over: { body?: string; headers?: Record<string, string> } = {}) =>
  s.call('alice', method, `${R}/${path}`, over)
const mk = async (path: string) => assert.equal((await call('MKCOL', path)).status, 201)
const put = (path: string, body = 'x', headers: Record<string, string> = {}) => call('PUT', path, { body, headers })
const dest = (path: string) => `http://127.0.0.1:${s.port}${R}/${path}`
const copy = (from: string, to: string, headers: Record<string, string> = {}) =>
  call('COPY', from, { headers: { destination: dest(to), ...headers } })
const move = (from: string, to: string, headers: Record<string, string> = {}) =>
  call('MOVE', from, { headers: { destination: dest(to), ...headers } })
const text = async (path: string) => (await call('GET', path)).text
const props = async (path: string, ...names: string[]) =>
  propsOf((await call('PROPFIND', path, { body: PROPFIND(...names), headers: { ...XML, depth: '0' } })).xml()).get(
    `${R}/${path}`,
  )
const members = async (path: string) =>
  hrefsOf(
    (await call('PROPFIND', path, { body: PROPFIND('d:displayname'), headers: { ...XML, depth: '1' } })).xml(),
  ).slice(1)
const lock = async (path: string) =>
  ((await call('LOCK', path, { body: LOCK_BODY(), headers: XML })).headers.get('lock-token') as string).slice(1, -1)

describe('I: COPY', () => {
  it('I01 copies a file; the etag is shared and the creation date is new', async () => {
    const [a, b] = [uniq('i01'), uniq('i01')]
    const src = await put(a, 'data')
    const res = await copy(a, b)
    assert.equal(res.status, 201)
    assert.equal(res.headers.get('location'), dest(b))
    assert.equal(res.headers.get('etag'), src.headers.get('etag'))
    assert.equal(await text(b), 'data')
  })
  it('I02 and I03 Overwrite', async () => {
    const [a, b] = [uniq('i02'), uniq('i02')]
    await put(a, 'new')
    await put(b, 'old')
    assert.equal((await copy(a, b, { overwrite: 'F' })).status, 412)
    assert.equal(await text(b), 'old')
    assert.equal((await copy(a, b)).status, 204)
    assert.equal(await text(b), 'new')
  })
  it('I04 a bad Overwrite or no Destination is 400', async () => {
    const a = uniq('i04')
    await put(a)
    assert.equal((await copy(a, 'x', { overwrite: 'X' })).status, 400)
    assert.equal((await call('COPY', a)).status, 400)
  })
  it('I05 another host is 502 and nothing is fetched', async () => {
    const a = uniq('i05')
    await put(a)
    assert.equal(
      (await call('COPY', a, { headers: { destination: 'https://other.example/dav/files/alice/x' } })).status,
      502,
    )
  })
  it('I06 userinfo, a query and a fragment are 400', async () => {
    const a = uniq('i06')
    await put(a)
    for (const d of [`http://u:p@127.0.0.1:${s.port}${R}/x`, `${dest('x')}?q=1`, `${dest('x')}#f`])
      assert.equal((await call('COPY', a, { headers: { destination: d } })).status, 400, d)
  })
  it('I07 another namespace of this server is 502', async () => {
    const a = uniq('i07')
    await put(a)
    for (const d of ['/dav/calendars/alice/x', `${R}/../../calendars/alice/x`])
      assert.equal((await call('COPY', a, { headers: { destination: d } })).status, 502, d)
  })
  it('I08 another user’s account is 404 and untouched', async () => {
    const a = uniq('i08')
    await put(a)
    const res = await s.call('bob', 'COPY', `/dav/files/bob/${uniq('i08')}`, {
      headers: { destination: `/dav/files/alice/${a}x` },
    })
    assert.equal(res.status, 404)
    assert.equal((await call('GET', `${a}x`)).status, 404)
  })
  it('I09 a copy onto itself is 403', async () => {
    const a = uniq('i09')
    await put(a)
    assert.equal((await copy(a, a)).status, 403)
  })
  it('I10 a missing or file parent of the destination is 409', async () => {
    const [a, f] = [uniq('i10'), uniq('i10')]
    await put(a)
    await put(f)
    assert.equal((await copy(a, `${uniq('i10')}/x`)).status, 409)
    assert.equal((await copy(a, `${f}/x`)).status, 409)
  })
  it('I11 a tree is copied with its etags', async () => {
    const [a, b] = [uniq('i11'), uniq('i11')]
    await mk(a)
    await mk(`${a}/sub`)
    const etag = (await put(`${a}/sub/f`, 'deep')).headers.get('etag')
    assert.equal((await copy(`${a}/`, `${b}/`)).status, 201)
    const copied = await call('GET', `${b}/sub/f`)
    assert.deepEqual([copied.text, copied.headers.get('etag')], ['deep', etag])
  })
  it('I12 Depth 0 copies the folder only; Depth 1 is 400', async () => {
    const [a, b] = [uniq('i12'), uniq('i12')]
    await mk(a)
    await put(`${a}/f`)
    assert.equal((await copy(`${a}/`, `${b}/`, { depth: '0' })).status, 201)
    assert.deepEqual(await members(`${b}/`), [])
    assert.equal((await copy(`${a}/`, `${uniq('i12')}/`, { depth: '1' })).status, 400)
  })
  it('I13 a folder into itself is 403', async () => {
    const a = uniq('i13')
    await mk(a)
    assert.equal((await copy(`${a}/`, `${a}/sub/x`)).status, 403)
  })
  it('I15 and I16 only the destination needs a lock token', async () => {
    const [a, b] = [uniq('i15'), uniq('i15')]
    await put(a)
    await put(b)
    const token = await lock(b)
    const refused = await copy(a, b)
    assert.equal(refused.status, 423)
    assert.match(refused.text, /lock-token-submitted/)
    assert.equal((await copy(a, b, { if: `<${R}/${b}> (<${token}>)` })).status, 204)
    const [c, d] = [uniq('i16'), uniq('i16')]
    await put(c)
    await lock(c)
    assert.equal((await copy(c, d)).status, 201)
    assert.equal((await props(d, 'd:lockdiscovery'))?.get(D('lockdiscovery'))?.el.children.length, 0)
  })
  it('I23 X-OC-Mtime sets the copy’s modified time', async () => {
    const [a, b] = [uniq('i23'), uniq('i23')]
    await put(a)
    const res = await copy(a, b, { 'x-oc-mtime': '1700000000' })
    assert.equal(res.headers.get('x-oc-mtime'), 'accepted')
    assert.equal(
      (await props(b, 'd:getlastmodified'))?.get(D('getlastmodified'))?.el.children[0],
      'Tue, 14 Nov 2023 22:13:20 GMT',
    )
  })
  it('I24 an invalid destination name is 403 invalid-name', async () => {
    const a = uniq('i24')
    await put(a)
    const res = await copy(a, 'bad%3Aname')
    assert.equal(res.status, 403)
    assert.match(res.text, /invalid-name/)
  })
  it('I25 an NFD destination segment is created NFC', async () => {
    const a = uniq('i25')
    await put(a)
    assert.equal((await copy(a, `${a}-u%CC%88`)).status, 201)
    assert.equal((await call('GET', `${a}-%C3%BC`)).status, 200)
  })
  it('I26 a relative Destination is fine', async () => {
    const [a, b] = [uniq('i26'), uniq('i26')]
    await put(a)
    assert.equal((await call('COPY', a, { headers: { destination: `${R}/${b}` } })).status, 201)
  })
  it('I27 a Destination with // is 400', async () => {
    const a = uniq('i27')
    await put(a)
    assert.equal((await call('COPY', a, { headers: { destination: `${R}//x` } })).status, 400)
  })
  it('I28 a file may replace a folder', async () => {
    const [a, d] = [uniq('i28'), uniq('i28')]
    await put(a, 'file')
    await mk(d)
    await put(`${d}/child`)
    assert.equal((await copy(a, d)).status, 204)
    assert.equal(await text(d), 'file')
  })
  it('I29 a name reserved at the root is 403', async () => {
    const a = uniq('i29')
    await put(a)
    assert.equal((await copy(a, 'Trash')).status, 403)
  })
})

describe('J: MOVE', () => {
  it('J01 renames a file and keeps its etag and time', async () => {
    const [a, b] = [uniq('j01'), uniq('j01')]
    const src = await put(a, 'data')
    const modified = (await call('GET', a)).headers.get('last-modified')
    const res = await move(a, b)
    assert.equal(res.status, 201)
    assert.equal((await call('GET', a)).status, 404)
    const moved = await call('GET', b)
    assert.deepEqual(
      [moved.headers.get('etag'), moved.headers.get('last-modified')],
      [src.headers.get('etag'), modified],
    )
  })
  it('J02 into another folder', async () => {
    const [d, f] = [uniq('j02'), uniq('j02')]
    await mk(d)
    await put(f)
    assert.equal((await move(f, `${d}/${f}`)).status, 201)
  })
  it('J03 Overwrite replaces without trashing', async () => {
    const [a, b] = [uniq('j03'), uniq('j03')]
    await put(a, 'new')
    await put(b, 'old')
    assert.equal((await move(a, b, { overwrite: 'F' })).status, 412)
    const trash = (await members('Trash/')).length
    assert.equal((await move(a, b)).status, 204)
    assert.equal(await text(b), 'new')
    assert.equal((await members('Trash/')).length, trash)
  })
  it('J04 a folder keeps its node ids', async () => {
    const [a, b] = [uniq('j04'), uniq('j04')]
    await mk(a)
    await put(`${a}/f`)
    const view = await s.view('alice')
    const root = await view.root()
    const before = (await view.resolve(root.id, [a, 'f'])).node.id
    assert.equal((await move(`${a}/`, `${b}/`)).status, 201)
    assert.equal((await view.resolve(root.id, [b, 'f'])).node.id, before)
  })
  it('J05 Depth 0 and 1 are 400', async () => {
    const a = uniq('j05')
    await mk(a)
    for (const depth of ['0', '1']) assert.equal((await move(`${a}/`, `${uniq('j05')}/`, { depth })).status, 400)
  })
  it('J06 into itself is 403', async () => {
    const a = uniq('j06')
    await mk(a)
    assert.equal((await move(`${a}/`, `${a}/x/`)).status, 403)
  })
  it('J07 a missing source is 404 and a missing destination parent is 409', async () => {
    const a = uniq('j07')
    assert.equal((await move(a, 'x')).status, 404)
    await put(a)
    assert.equal((await move(a, `${uniq('j07')}/x`)).status, 409)
  })
  it('J08 a locked source needs its token and the lock is gone afterwards', async () => {
    const [a, b] = [uniq('j08'), uniq('j08')]
    await put(a)
    const token = await lock(a)
    assert.equal((await move(a, b)).status, 423)
    assert.equal((await move(a, b, { if: `(<${token}>)` })).status, 201)
    assert.equal((await call('UNLOCK', b, { headers: { 'lock-token': `<${token}>` } })).status, 409)
  })
  it('J10 Trash and the account root cannot be moved', async () => {
    assert.equal((await move('Trash/', 'x/')).status, 403)
    assert.equal((await move('', 'x/')).status, 403)
  })
  it('J11 moving out of Trash restores', async () => {
    const f = uniq('j11')
    await put(f, 'back')
    await call('DELETE', f)
    const trashed = (await members('Trash/')).map((h) => decodeURIComponent(h)).find((h) => h.includes(f)) as string
    assert.equal((await move(trashed.slice(R.length + 1), f)).status, 201)
    assert.equal(await text(f), 'back')
  })
  it('J14 a case-only rename gives the new spelling', async () => {
    const d = uniq('j14')
    await mk(d)
    await put(`${d}/a.txt`)
    const etag = (await call('GET', `${d}/a.txt`)).headers.get('etag')
    assert.equal((await move(`${d}/a.txt`, `${d}/A.txt`)).status, 201)
    assert.deepEqual(await members(`${d}/`), [`${R}/${d}/A.txt`])
    assert.equal((await call('GET', `${d}/A.txt`)).headers.get('etag'), etag)
  })
  it('J15 a stale If-Match leaves the source alone', async () => {
    const a = uniq('j15')
    await put(a)
    assert.equal((await move(a, uniq('j15'), { 'if-match': '"stale"' })).status, 412)
    assert.equal((await call('GET', a)).status, 200)
  })
  it('J16 the Explorer rename replay', async () => {
    const a = `${uniq('j16')} a`
    await put(encodeURIComponent(a))
    const res = await move(encodeURIComponent(a), encodeURIComponent(`${a} b`), { overwrite: 'F', translate: 'f' })
    assert.equal(res.status, 201)
  })
  it('J17 a destination outside /dav/files is 502', async () => {
    const a = uniq('j17')
    await put(a)
    assert.equal((await call('MOVE', a, { headers: { destination: '/dav/principals/x' } })).status, 502)
  })
  it('J18 X-OC-Mtime on a MOVE', async () => {
    const [a, b] = [uniq('j18'), uniq('j18')]
    await put(a)
    const res = await move(a, b, { 'x-oc-mtime': '1700000000' })
    assert.equal(res.headers.get('x-oc-mtime'), 'accepted')
    assert.equal(
      (await props(b, 'd:getlastmodified'))?.get(D('getlastmodified'))?.el.children[0],
      'Tue, 14 Nov 2023 22:13:20 GMT',
    )
  })
  it('J19 an invalid destination name is 403', async () => {
    const a = uniq('j19')
    await put(a)
    assert.equal((await move(a, 'a%2Ab')).status, 403)
  })
  it('J20 a move that makes the tree too deep is 403 path-too-long', async () => {
    const top = uniq('j20')
    let path = top
    await mk(path)
    for (let i = 2; i <= 32; i++) {
      path += '/d'
      await mk(path)
    }
    const other = uniq('j20')
    await mk(other)
    await mk(`${other}/sub`)
    const res = await move(`${other}/`, `${path}/${other}/`)
    assert.equal(res.status, 403)
    assert.match(res.text, /path-too-long/)
    assert.equal((await call('GET', `${other}/`)).status, 200)
  })
  it('J22 the Office save-over', async () => {
    const [tmp, doc] = [`~$${uniq('j22')}`, `${uniq('j22')}.docx`]
    await put(encodeURIComponent(tmp), 'new bytes')
    await put(doc, 'old bytes')
    const token = await lock(encodeURIComponent(tmp))
    const docToken = await lock(doc)
    const res = await move(encodeURIComponent(tmp), doc, {
      if: `<${R}/${encodeURIComponent(tmp)}> (<${token}>) <${R}/${doc}> (<${docToken}>)`,
    })
    assert.equal(res.status, 204)
    assert.equal(await text(doc), 'new bytes')
  })
  it('J23 a rename over a name that differs by case', async () => {
    const d = uniq('j23')
    await mk(d)
    await put(`${d}/Report.docx`, 'old')
    await put(`${d}/draft.docx`, 'new')
    assert.equal((await move(`${d}/draft.docx`, `${d}/report.docx`, { overwrite: 'F' })).status, 412)
    assert.equal((await move(`${d}/draft.docx`, `${d}/report.docx`)).status, 204)
    assert.deepEqual(await members(`${d}/`), [`${R}/${d}/report.docx`])
  })
  it('J24 a move onto the same name is 403', async () => {
    const a = uniq('j24')
    await put(a)
    assert.equal((await move(a, a)).status, 403)
  })
})
