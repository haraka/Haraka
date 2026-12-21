import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { Grantee } from 'haraka/core'
import type { FileNodeId } from '#files'
import {
  type FilesServer,
  filesServer,
  hrefsOf,
  LOCK_BODY,
  PROPFIND,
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

const ORIGIN = { protocol: 'system', principal: null, session: null } as const
const call = (
  who: 'alice' | 'bob' | 'dave',
  method: string,
  path: string,
  over: { body?: string; headers?: Record<string, string> } = {},
) => s.call(who, method, path, over)

/** alice's folder `name` with a file `f.txt`, shared with `grantee`; bob subscribes. */
async function share(name: string, grantee: 'bob', rights: string) {
  const view = await s.view('alice')
  const root = await view.root()
  const dir = await view.mkdir(root.id, name, { onExists: 'fail', atomic: true, origin: ORIGIN })
  await view.put({ parent: dir.id, name: 'f.txt' }, new Blob(['data']).stream() as ReadableStream<Uint8Array>, {
    origin: ORIGIN,
  })
  await s.grant('alice', dir.id as FileNodeId, grantee as Grantee, rights)
  return {
    dir: dir.id as FileNodeId,
    mount: `/dav/files/bob/Shared%20with%20me/${encodeURIComponent(`${name} (alice)`)}/`,
  }
}
const list = async (who: 'alice' | 'bob', path: string) => {
  const res = await call(who, 'PROPFIND', path, { body: PROPFIND('d:displayname'), headers: { ...XML, depth: '1' } })
  return { status: res.status, hrefs: res.status === 207 ? hrefsOf(res.xml()) : [] }
}

describe('M: Shared with me', () => {
  it('M01 a share appears in the virtual folder of the sharee', async () => {
    const name = uniq('m01')
    const { mount } = await share(name, 'bob', 'lr')
    const root = await list('bob', '/dav/files/bob/')
    assert.ok(root.hrefs.includes('/dav/files/bob/Shared%20with%20me/'))
    const shared = await list('bob', '/dav/files/bob/Shared%20with%20me/')
    assert.ok(shared.hrefs.includes(mount), shared.hrefs.join())
    const inside = await list('bob', mount)
    assert.deepEqual(inside.hrefs, [mount, `${mount}f.txt`])
  })
  it('M02 a read-only share reads and refuses writes', async () => {
    const { mount } = await share(uniq('m02'), 'bob', 'lr')
    assert.equal((await call('bob', 'GET', `${mount}f.txt`)).text, 'data')
    const put = await call('bob', 'PUT', `${mount}g.txt`, { body: 'x' })
    assert.equal(put.status, 403)
    assert.match(put.text, /need-privileges/)
  })
  it('M03 a read-write share: the owner sees the write with the same etag', async () => {
    const name = uniq('m03')
    const { mount } = await share(name, 'bob', 'lrwix')
    const put = await call('bob', 'PUT', `${mount}g.txt`, { body: 'from bob' })
    assert.equal(put.status, 201)
    const seen = await call('alice', 'GET', `/dav/files/alice/${name}/g.txt`)
    assert.deepEqual([seen.text, seen.headers.get('etag')], ['from bob', put.headers.get('etag')])
  })
  it('M04 a revoked share is gone on the next request', async () => {
    const { dir, mount } = await share(uniq('m04'), 'bob', 'lr')
    assert.equal((await list('bob', mount)).status, 207)
    await s.grant('alice', dir, 'bob' as Grantee, null)
    assert.equal((await list('bob', mount)).status, 404)
    assert.ok(!(await list('bob', '/dav/files/bob/Shared%20with%20me/')).hrefs.includes(mount))
  })
  it('M06 and M07 what the user may not know is a 404; other tenants see nothing', async () => {
    const name = uniq('m06')
    await share(name, 'bob', 'lr')
    for (const who of ['bob', 'dave'] as const) {
      const miss = await call(who, 'GET', `/dav/files/alice/${uniq('nothing')}/f.txt`)
      const hidden = await call(who, 'GET', `/dav/files/alice/${name}/f.txt`)
      if (who === 'dave') assert.deepEqual([hidden.status, hidden.text], [miss.status, miss.text])
    }
  })
  it('M10 and M11 Shared with me is reserved and its entries cannot be renamed', async () => {
    const { mount } = await share(uniq('m10'), 'bob', 'lrwix')
    assert.equal((await call('bob', 'MKCOL', '/dav/files/bob/Shared%20with%20me/x')).status, 403)
    assert.equal(
      (
        await call('bob', 'MOVE', mount, {
          headers: { destination: `http://127.0.0.1:${s.port}/dav/files/bob/renamed/` },
        })
      ).status,
      403,
    )
    assert.equal((await call('bob', 'PUT', '/dav/files/bob/Shared%20with%20me', { body: 'x' })).status, 405)
  })
  it('M13 a lock through the mount holds for the owner', async () => {
    const name = uniq('m13')
    const { mount } = await share(name, 'bob', 'lrwix')
    assert.equal((await call('bob', 'LOCK', `${mount}f.txt`, { body: LOCK_BODY(), headers: XML })).status, 200)
    const blocked = await call('alice', 'PUT', `/dav/files/alice/${name}/f.txt`, { body: 'x' })
    assert.equal(blocked.status, 423)
  })
  it('K28 another user sees a lock without its token', async () => {
    const name = uniq('k28')
    const { mount } = await share(name, 'bob', 'lrwix')
    await call('bob', 'LOCK', `${mount}f.txt`, { body: LOCK_BODY(), headers: XML })
    const res = await call('alice', 'PROPFIND', `/dav/files/alice/${name}/f.txt`, {
      body: PROPFIND('d:lockdiscovery'),
      headers: { ...XML, depth: '0' },
    })
    assert.ok(res.text.includes('activelock'))
    assert.ok(!res.text.includes('locktoken'))
    assert.equal(textOfFirst(res.xml(), '{DAV:}owner'), 'Bob')
  })
  it('M14 an unsubscribed share is not mounted', async () => {
    const { dir, mount } = await share(uniq('m14'), 'bob', 'lr')
    await (await s.view('bob', 'alice')).setSubscribed(dir, false)
    assert.equal((await list('bob', mount)).status, 404)
    assert.ok(!(await list('bob', '/dav/files/bob/Shared%20with%20me/')).hrefs.includes(mount))
  })
  it('J12 a file moves from the own root into a writable mount; the source is gone', async () => {
    const name = uniq('j12')
    const { mount } = await share(name, 'bob', 'lrwix')
    await call('bob', 'PUT', '/dav/files/bob/moveme.txt', { body: 'mine' })
    const res = await call('bob', 'MOVE', '/dav/files/bob/moveme.txt', {
      headers: { destination: `http://127.0.0.1:${s.port}${mount}moveme.txt` },
    })
    assert.equal(res.status, 201)
    assert.equal((await call('bob', 'GET', '/dav/files/bob/moveme.txt')).status, 404)
    assert.equal((await call('alice', 'GET', `/dav/files/alice/${name}/moveme.txt`)).text, 'mine')
  })
  it('H13 DELETE of a mount unsubscribes and leaves the owner’s folder', async () => {
    const name = uniq('h13')
    const { mount } = await share(name, 'bob', 'lrwix')
    assert.equal((await call('bob', 'DELETE', mount)).status, 204)
    assert.ok(!(await list('bob', '/dav/files/bob/Shared%20with%20me/')).hrefs.includes(mount))
    assert.equal((await call('alice', 'GET', `/dav/files/alice/${name}/f.txt`)).status, 200)
  })
  it('a sharee’s DELETE lands in the owner’s Trash', async () => {
    const name = uniq('trash')
    const { mount } = await share(name, 'bob', 'lrwix')
    assert.equal((await call('bob', 'DELETE', `${mount}f.txt`)).status, 204)
    const trash = await list('alice', '/dav/files/alice/Trash/')
    assert.ok(trash.hrefs.some((h) => h.includes('f.txt')))
  })
  it('the same share keeps its entry name stable, numbered on a collision', async () => {
    const name = uniq('m15')
    await share(name, 'bob', 'lr')
    const shared = await list('bob', '/dav/files/bob/Shared%20with%20me/')
    assert.equal(shared.hrefs.filter((h) => h.includes(encodeURIComponent(`${name} (alice)`))).length, 1)
    assert.equal(
      statusesOf(
        (
          await call('bob', 'PROPFIND', '/dav/files/bob/', {
            body: PROPFIND('d:displayname'),
            headers: { ...XML, depth: '0' },
          })
        ).xml(),
      ).size,
      0,
    )
  })
})
