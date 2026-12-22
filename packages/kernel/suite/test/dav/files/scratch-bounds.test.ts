import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  SCRATCH_ACCOUNT_BYTES,
  SCRATCH_ACCOUNT_ENTRIES,
  SCRATCH_ENTRY_BYTES,
  SCRATCH_IDLE_MS,
} from '../../../src/dav/files/scratch-area.ts'
import { type HandlerWorld, handlerWorld } from './world.ts'

/** Bounds and expiry run on the clock the test moves. */
let w: HandlerWorld
before(async () => {
  w = await handlerWorld()
})
after(() => w.close())

const R = '/dav/files/acct-alice'
const put = (path: string, size: number | string) =>
  w.send('PUT', path, { body: typeof size === 'string' ? size : new Uint8Array(size) })
const get = (path: string) => w.send('GET', path)

describe('S: scratch bounds', () => {
  it('S40 an entry over the per-entry bound answers 201, is not stored and drops the one it replaces', async () => {
    assert.equal((await put(`${R}/._big`, 5)).status, 201)
    const over = await put(`${R}/._big`, SCRATCH_ENTRY_BYTES + 1)
    assert.equal(over.status, 204)
    assert.equal((await get(`${R}/._big`)).status, 404)
    assert.equal((await put(`${R}/._huge`, SCRATCH_ENTRY_BYTES + 1)).status, 201)
    assert.equal((await get(`${R}/._huge`)).status, 404)
    assert.equal((await put(`${R}/._edge`, SCRATCH_ENTRY_BYTES)).status, 201)
    assert.equal((await get(`${R}/._edge`)).status, 200)
  })

  it('S41 a streamed body over the bound is read and dropped', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(64 * 1024))
        if (++chunks === 40) c.close()
      },
    })
    let chunks = 0
    const res = await w.send('PUT', `${R}/._stream`, { body })
    assert.equal(res.status, 201)
    assert.equal((await get(`${R}/._stream`)).status, 404)
  })

  it('S42 past the byte bound of the account the least recently used entries go and every PUT answers 201', async () => {
    const each = SCRATCH_ENTRY_BYTES
    const n = SCRATCH_ACCOUNT_BYTES / each
    for (let i = 0; i < n; i++) assert.equal((await put(`${R}/._b${i}`, each)).status, 201)
    w.clock += 1000
    assert.equal((await get(`${R}/._b0`)).status, 200)
    w.clock += 1000
    assert.equal((await put(`${R}/._b-new`, each)).status, 201)
    assert.equal((await get(`${R}/._b0`)).status, 200, 'recently read')
    assert.equal((await get(`${R}/._b1`)).status, 404, 'least recently used')
    assert.equal((await get(`${R}/._b-new`)).status, 200)
  })

  it('S43 past the entry bound of the account the least recently used entries go', async () => {
    for (let i = 0; i < SCRATCH_ACCOUNT_ENTRIES + 10; i++) {
      w.clock += 10
      assert.equal((await put(`${R}/._e${i}`, 1)).status, 201)
    }
    assert.equal((await get(`${R}/._e0`)).status, 404)
    assert.equal((await get(`${R}/._e${SCRATCH_ACCOUNT_ENTRIES + 9}`)).status, 200)
  })

  it('S44 one account does not push out another', async () => {
    await w.send('PUT', '/dav/files/acct-bob/._keep', { body: 'bob', user: 'bob' })
    for (let i = 0; i < SCRATCH_ACCOUNT_ENTRIES + 10; i++) await put(`${R}/._f${i}`, 1)
    assert.equal((await w.send('GET', '/dav/files/acct-bob/._keep', { user: 'bob' })).status, 200)
    assert.equal((await get(`${R}/._f0`)).status, 404, 'alice lost only its own oldest')
  })

  it('S45 an entry expires an hour after its last use, not after its creation', async () => {
    await put(`${R}/._idle`, 'x')
    await put(`${R}/._used`, 'y')
    w.clock += SCRATCH_IDLE_MS - 1000
    assert.equal((await get(`${R}/._used`)).status, 200)
    w.clock += SCRATCH_IDLE_MS - 1000
    assert.equal((await get(`${R}/._used`)).status, 200)
    assert.equal((await get(`${R}/._idle`)).status, 404)
    w.clock += SCRATCH_IDLE_MS
    assert.equal((await get(`${R}/._used`)).status, 404)
  })

  it('S46 a scratch lock ends with its timeout', async () => {
    await put(`${R}/._lk`, 'x')
    const res = await w.send('LOCK', `${R}/._lk`, {
      headers: { 'content-type': 'application/xml', timeout: 'Second-60' },
      body: '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>',
    })
    const token = (res.headers.get('lock-token') as string).slice(1, -1)
    const found = () =>
      w.send('PROPFIND', `${R}/._lk`, {
        headers: { 'content-type': 'application/xml', depth: '0' },
        body: '<d:propfind xmlns:d="DAV:"><d:prop><d:lockdiscovery/></d:prop></d:propfind>',
      })
    assert.match(await (await found()).text(), new RegExp(token))
    assert.equal((await put(`${R}/._lk`, 'no token needed')).status, 204)
    w.clock += 61_000
    assert.doesNotMatch(await (await found()).text(), /activelock/)
  })
})
