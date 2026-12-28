import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { PAGE_DEFAULTS } from '../../src/booking/model.ts'
import { SlugRegistry } from '../../src/booking/registry.ts'

const at = { domain: 'one.test', slug: 'intro' }
const page = { ...PAGE_DEFAULTS, id: 'p1', slug: 'intro', title: 'Intro' }
const mine = { account: 'A', page: 'p1' }

function registry() {
  let now = 0
  const kv = createMemoryKv({ now: () => now, monotonic: () => now })
  return {
    registry: new SlugRegistry(
      () => kv,
      async () => false,
    ),
    at: (ms: number): void => {
      now = ms
    },
  }
}

test('a retired address is held for its page until its last booking ends, and is no live address', async () => {
  const { registry: r, at: setNow } = registry()
  await r.retire(at, mine, page, 60)
  assert.deepEqual(await r.retired(at), { ref: mine, page })
  assert.equal(await r.lookup(at), null)
  assert.equal(await r.claim(at, { account: 'B', page: 'p2' }), false)
  assert.equal(await r.claim(at, { account: 'A', page: 'p9' }), false, 'another page of the same owner')
  setNow(61_000)
  assert.equal(await r.retired(at), null)
  assert.equal(await r.claim(at, { account: 'B', page: 'p2' }), true)
})

test('the page that retired from an address takes it back, and the retirement ends', async () => {
  const { registry: r } = registry()
  await r.retire(at, mine, page, 3600)
  assert.equal(await r.claim(at, mine), true)
  assert.equal(await r.retired(at), null)
  assert.deepEqual(await r.lookup(at), mine)
})
