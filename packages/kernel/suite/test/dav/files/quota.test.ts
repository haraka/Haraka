import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PROPFIND, propsOf, XML } from './support.ts'
import { handlerWorld } from './world.ts'
import { parseXml } from '#dav'

const R = '/dav/files/acct-alice'
const D = (n: string) => `{DAV:}${n}`
const quotaProps = async (w: Awaited<ReturnType<typeof handlerWorld>>, path = `${R}/`) => {
  const res = await w.send('PROPFIND', path, {
    headers: { ...XML, depth: '0' },
    body: PROPFIND('d:quota-used-bytes', 'd:quota-available-bytes', 'd:quota', 'd:quotaused'),
  })
  const props = propsOf(parseXml(await res.text())).get(path)
  return {
    used: props?.get(D('quota-used-bytes')),
    available: props?.get(D('quota-available-bytes')),
    finder: [props?.get(D('quota'))?.status, props?.get(D('quotaused'))?.status],
  }
}
const text = (p?: { el: { children: readonly unknown[] } }) => p?.el.children[0]

describe('L: quota', () => {
  it('L01 and L04 used and available are the pool minus the files, mail included', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 300, limit: 1000 }) })
    try {
      await w.send('PUT', `${R}/f`, { body: 'x'.repeat(100) })
      const q = await quotaProps(w)
      assert.deepEqual([text(q.used), text(q.available)], ['400', '600'])
      assert.deepEqual(q.finder, [404, 404])
    } finally {
      await w.close()
    }
  })
  it('L02 trashing keeps the bytes counted; destroying from Trash frees them', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 0, limit: 10_000 }) })
    try {
      await w.send('PUT', `${R}/f`, { body: 'x'.repeat(1000) })
      assert.equal(text((await quotaProps(w)).used), '1000')
      await w.send('DELETE', `${R}/f`)
      assert.equal(text((await quotaProps(w)).used), '1000')
      await w.send('DELETE', `${R}/Trash/f`)
      assert.equal(text((await quotaProps(w)).used), '0')
    } finally {
      await w.close()
    }
  })
  it('L03 an account without a limit has no available bytes', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 5, limit: null }) })
    try {
      const q = await quotaProps(w)
      assert.equal(q.used?.status, 200)
      assert.equal(q.available?.status, 404)
    } finally {
      await w.close()
    }
  })
  it('L05 every resource of the account reports the same numbers', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 10, limit: 100 }) })
    try {
      await w.send('MKCOL', `${R}/d`)
      await w.send('PUT', `${R}/d/f`, { body: 'abc' })
      const [root, deep] = [await quotaProps(w), await quotaProps(w, `${R}/d/f`)]
      assert.deepEqual([text(root.used), text(root.available)], [text(deep.used), text(deep.available)])
    } finally {
      await w.close()
    }
  })
  it('F17 and F21 a body larger than the room is 507 before any byte is read', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 0, limit: 10 }) })
    try {
      let read = false
      const body = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            read = true
            c.enqueue(new Uint8Array(100))
            c.close()
          },
        },
        { highWaterMark: 0 },
      )
      const res = await w.send('PUT', `${R}/f`, { body, headers: { 'content-length': '100' } })
      assert.equal(res.status, 507)
      assert.match(await res.text(), /quota-not-exceeded/)
      assert.equal(read, false)
      assert.equal((await w.send('GET', `${R}/f`)).status, 404)
    } finally {
      await w.close()
    }
  })
  it('F18 a chunked body that crosses the limit is 507 and the old content stays', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 0, limit: 50 }) })
    try {
      await w.send('PUT', `${R}/f`, { body: 'old' })
      const res = await w.send('PUT', `${R}/f`, {
        body: new Blob(['y'.repeat(100)]).stream() as ReadableStream<Uint8Array>,
      })
      assert.equal(res.status, 507)
      assert.equal(await (await w.send('GET', `${R}/f`)).text(), 'old')
    } finally {
      await w.close()
    }
  })
  it('I18 and L08 a copy that does not fit is 507 and creates nothing', async () => {
    const w = await handlerWorld({ pool: async () => ({ used: 0, limit: 250 }) })
    try {
      await w.send('MKCOL', `${R}/d`)
      for (const n of ['a', 'b']) await w.send('PUT', `${R}/d/${n}`, { body: 'x'.repeat(100) })
      const res = await w.send('COPY', `${R}/d/`, { headers: { destination: `http://dav.test${R}/e/` } })
      assert.equal(res.status, 507)
      assert.match(await res.text(), /quota-not-exceeded/)
      assert.equal((await w.send('GET', `${R}/e/`)).status, 404)
    } finally {
      await w.close()
    }
  })
  it('G11 the node limit refuses MKCOL with 507', async () => {
    const w = await handlerWorld({ maxNodes: 3 })
    try {
      let last = 201
      for (let i = 0; i < 6 && last === 201; i++) last = (await w.send('MKCOL', `${R}/d${i}`)).status
      assert.equal(last, 507)
    } finally {
      await w.close()
    }
  })
  it('I19 a tree above the copy limit is 403 too-many-nodes and creates nothing', async () => {
    const w = await handlerWorld()
    try {
      await w.send('MKCOL', `${R}/big`)
      const view = await w.send('PROPFIND', `${R}/`, {
        headers: { ...XML, depth: '0' },
        body: PROPFIND('d:displayname'),
      })
      assert.equal(view.status, 207)
      for (let i = 0; i < 10_001; i++) {
        const r = await w.send('PUT', `${R}/big/f${i}`, { body: '' })
        assert.equal(r.status, 201)
      }
      const res = await w.send('COPY', `${R}/big/`, { headers: { destination: `http://dav.test${R}/copy/` } })
      assert.equal(res.status, 403)
      assert.match(await res.text(), /too-many-nodes/)
      assert.equal((await w.send('GET', `${R}/copy/`)).status, 404)
    } finally {
      await w.close()
    }
  })
})
