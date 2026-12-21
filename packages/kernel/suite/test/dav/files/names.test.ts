import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { filesServer, type FilesServer, hrefsOf, PROPFIND, uniq, XML } from './support.ts'

let s: FilesServer
before(async () => {
  s = await filesServer()
})
after(() => s.stop())

const R = '/dav/files/alice'
const put = (path: string, body = 'x', headers: Record<string, string> = {}) =>
  s.call('alice', 'PUT', `${R}/${path}`, { body, headers })
const list = async (path = '') => {
  const res = await s.call('alice', 'PROPFIND', `${R}/${path}`, {
    body: PROPFIND('d:displayname'),
    headers: { ...XML, depth: '1' },
  })
  assert.equal(res.status, 207, res.text)
  return hrefsOf(res.xml())
}
const invalidName = (body: string) => assert.match(body, /invalid-name/)

describe('B: unicode and case', () => {
  it('B01 NFD names are stored NFC and the target href echoes the request path', async () => {
    const d = uniq('b01')
    assert.equal((await s.call('alice', 'MKCOL', `${R}/${d}`)).status, 201)
    assert.equal((await put(`${d}/u%CC%88.txt`, 'x')).status, 201)
    assert.ok((await list(`${d}/`)).includes(`${R}/${d}/%C3%BC.txt`))
    for (const name of ['%C3%BC.txt', 'u%CC%88.txt']) {
      const res = await s.call('alice', 'GET', `${R}/${d}/${name}`)
      assert.deepEqual([res.status, res.text], [200, 'x'])
    }
    const one = await s.call('alice', 'PROPFIND', `${R}/${d}/u%CC%88.txt`, {
      body: PROPFIND('d:getetag'),
      headers: { ...XML, depth: '0' },
    })
    assert.deepEqual(hrefsOf(one.xml()), [`${R}/${d}/u%CC%88.txt`])
  })
  it('B02 an NFD PUT replaces the NFC node', async () => {
    const d = uniq('b02')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    assert.equal((await put(`${d}/%C3%BC.txt`, 'x')).status, 201)
    assert.equal((await put(`${d}/u%CC%88.txt`, 'y')).status, 204)
    assert.equal((await list(`${d}/`)).length, 2)
  })
  it('B03 forbidden characters are refused with invalid-name and nothing is created', async () => {
    const d = uniq('b03')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    for (const bad of ['a%3Cb', 'a%3Eb', 'a%3Ab', 'a%22b', 'a%5Cb', 'a%7Cb', 'a%3Fb', 'a%2Ab', 'a%01b', 'a%7Fb']) {
      const res = await put(`${d}/${bad}`)
      assert.equal(res.status, 403, bad)
      invalidName(res.text)
    }
    assert.equal((await list(`${d}/`)).length, 1)
  })
  it('B04 a trailing dot or space is refused', async () => {
    for (const bad of ['a.', 'a%20']) assert.equal((await put(bad)).status, 403)
    const res = await s.call('alice', 'MKCOL', `${R}/d.`)
    assert.equal(res.status, 403)
    invalidName(res.text)
  })
  it('B05 Windows device names are allowed', async () => {
    const d = uniq('b05')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    assert.equal((await put(`${d}/CON.txt`)).status, 201)
    assert.equal((await put(`${d}/nul`)).status, 201)
  })
  it('B06 255 bytes pass and 256 do not', async () => {
    const d = uniq('b06')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    assert.equal((await put(`${d}/${'a'.repeat(255)}`)).status, 201)
    assert.equal((await put(`${d}/${'a'.repeat(256)}`)).status, 403)
    assert.equal((await put(`${d}/${encodeURIComponent('\u00e9'.repeat(128))}`)).status, 403)
  })
  it('B07 a 33rd level is refused with path-too-long', async () => {
    const root = uniq('b07')
    let path = root
    assert.equal((await s.call('alice', 'MKCOL', `${R}/${path}`)).status, 201)
    for (let i = 2; i <= 32; i++) {
      path += '/d'
      assert.equal((await s.call('alice', 'MKCOL', `${R}/${path}`)).status, 201, `level ${i}`)
    }
    const res = await s.call('alice', 'MKCOL', `${R}/${path}/d`)
    assert.equal(res.status, 403)
    assert.match(res.text, /path-too-long/)
  })
  it('B08 a path past the byte limit is refused with path-too-long', async () => {
    const parts = Array.from({ length: 5 }, (_, i) => `${uniq('b08')}${String(i).repeat(1)}${'a'.repeat(240)}`)
    let path = ''
    let last = { status: 0, text: '' }
    for (const p of parts) {
      path += `${p}/`
      last = await s.call('alice', 'MKCOL', `${R}/${path}`)
      if (last.status !== 201) break
    }
    assert.equal(last.status, 403)
    assert.match(last.text, /path-too-long/)
  })
  it('B09 bad encodings are 400', async () => {
    for (const bad of ['a%2Fb', 'a%00b', '%FC.txt'])
      assert.equal((await s.call('alice', 'GET', `${R}/${bad}`)).status, 400, bad)
  })
  it('B11 dot segments never reach the tree', async () => {
    const res = await s.call('alice', 'PUT', `${R}/%2e%2e%2fx`, { body: 'x' })
    assert.ok([400, 404].includes(res.status), String(res.status))
    assert.equal((await s.call('alice', 'GET', `${R}/%2e%2e/%2e%2e/x`)).status === 200, false)
  })
  it('B12 an empty segment is 400', async () => {
    assert.equal((await s.call('alice', 'GET', `${R}//x`)).status, 400)
    assert.equal((await put('/x')).status, 400)
  })
  it('B13 names are unique ignoring case; a PUT replaces and keeps the stored spelling', async () => {
    const d = uniq('b13')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    assert.equal((await put(`${d}/A.txt`, '1')).status, 201)
    assert.equal((await put(`${d}/a.txt`, '2')).status, 204)
    const hrefs = await list(`${d}/`)
    assert.deepEqual(hrefs, [`${R}/${d}/`, `${R}/${d}/A.txt`])
    assert.equal((await s.call('alice', 'GET', `${R}/${d}/A.txt`)).text, '2')
  })
  it('B14 a trailing slash on a file is 404', async () => {
    const f = uniq('b14')
    await put(f)
    assert.equal((await s.call('alice', 'GET', `${R}/${f}/`)).status, 404)
  })
  it('B15 a directory without its slash lists with the slash in the href', async () => {
    const d = uniq('b15')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    const res = await s.call('alice', 'PROPFIND', `${R}/${d}`, {
      body: PROPFIND('d:resourcetype'),
      headers: { ...XML, depth: '0' },
    })
    assert.deepEqual(hrefsOf(res.xml()), [`${R}/${d}/`])
  })
  it('B16 awkward names list as encoded hrefs that decode to the stored names', async () => {
    const d = uniq('b16')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    const names = ['a b', 'a&b', "a'b(1)", '100%', '#x', '+', '\u{1F600}']
    for (const n of names) assert.equal((await put(`${d}/${encodeURIComponent(n)}`)).status, 201, n)
    const res = await s.call('alice', 'PROPFIND', `${R}/${d}/`, {
      body: PROPFIND('d:displayname'),
      headers: { ...XML, depth: '1' },
    })
    assert.equal(res.status, 207)
    const decoded = hrefsOf(res.xml())
      .slice(1)
      .map((h) => decodeURIComponent(h.slice(`${R}/${d}/`.length)))
    assert.deepEqual(decoded.sort(), [...names].sort())
    assert.ok(res.text.includes('a&amp;b'))
  })
  it('B17 Trash and Shared with me are reserved at the root', async () => {
    assert.equal((await s.call('alice', 'MKCOL', `${R}/Trash`)).status, 405)
    assert.equal((await put('Trash')).status, 405)
    assert.equal((await s.call('alice', 'MKCOL', `${R}/TRASH`)).status, 405)
    assert.equal((await put('Shared%20with%20me')).status, 405)
  })
  it('B18 transient names are stored like any file', async () => {
    const d = uniq('b18')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    for (const n of ['.DS_Store', '._f', 'Thumbs.db']) {
      assert.equal((await put(`${d}/${n}`, 'b')).status, 201)
      assert.equal((await s.call('alice', 'GET', `${R}/${d}/${n}`)).text, 'b')
    }
    assert.equal((await list(`${d}/`)).length, 4)
  })
  it('B19 a hash in a name is listed as %23', async () => {
    const d = uniq('b19')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    assert.equal((await put(`${d}/%23x`)).status, 201)
    assert.ok((await list(`${d}/`)).includes(`${R}/${d}/%23x`))
  })
  it('B21 an unknown account is 404', async () => {
    assert.equal((await s.call('alice', 'PUT', '/dav/files/nobody/f', { body: 'x' })).status, 404)
  })
  it('B22 lookup ignores case and the target href keeps the request spelling', async () => {
    const d = uniq('b22')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    await put(`${d}/A.txt`, 'a')
    assert.equal((await s.call('alice', 'GET', `${R}/${d}/a.TXT`)).text, 'a')
    const res = await s.call('alice', 'PROPFIND', `${R}/${d}/a.TXT`, {
      body: PROPFIND('d:getetag'),
      headers: { ...XML, depth: '0' },
    })
    assert.deepEqual(hrefsOf(res.xml()), [`${R}/${d}/a.TXT`])
  })
  it('B23 MKCOL and PUT onto a case-fold match of a folder are 405', async () => {
    const d = uniq('b23')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    await s.call('alice', 'MKCOL', `${R}/${d}/Dir`)
    assert.equal((await s.call('alice', 'MKCOL', `${R}/${d}/dir`)).status, 405)
    assert.equal((await put(`${d}/dir`)).status, 405)
  })
  it('B24 the target href of an NFD request prefixes the member hrefs', async () => {
    const d = uniq('b24')
    await s.call('alice', 'MKCOL', `${R}/${d}`)
    await s.call('alice', 'MKCOL', `${R}/${d}/%C3%BC`)
    await put(`${d}/%C3%BC/m.txt`)
    const res = await s.call('alice', 'PROPFIND', `${R}/${d}/u%CC%88/`, {
      body: PROPFIND('d:getetag'),
      headers: { ...XML, depth: '1' },
    })
    assert.deepEqual(hrefsOf(res.xml()), [`${R}/${d}/u%CC%88/`, `${R}/${d}/u%CC%88/m.txt`])
  })
})
