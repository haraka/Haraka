import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { QueueItem, QueueRecipient } from '@haraka/queue'
import { memoryQueue } from '../../../../conformance/outbound/memory-queue.ts'
import { enqueue } from './support/harness.ts'

const dest = { class: 'remote', domain: 'a.test', transport: 'smtp', relay: null } as const
const done = (r: QueueRecipient): QueueRecipient => ({ ...r, status: 'delivered' })

describe('memoryQueue (the QueueStore contract, in memory)', () => {
  it('splits per destination, leases to one holder, and orders by priority then age', async () => {
    let now = 1000
    const q = memoryQueue({ now: () => now })
    const woke: string[] = []
    const off = q.onReady((d) => woke.push(d.domain))
    const items = await enqueue(q, { to: ['x@a.test', 'y@b.test', 'z@a.test'] })
    assert.equal(items.length, 2)
    assert.deepEqual(
      items[0]?.rcpts.map((r) => r.address.address),
      ['x@a.test', 'z@a.test'],
    )
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(woke.sort(), ['a.test', 'b.test'])
    off()
    const [l1] = await q.lease(dest, 5, 100)
    assert.ok(l1)
    assert.deepEqual(await q.lease(dest, 5, 100), [])
    now += 200
    const [again] = await q.lease(dest, 5, 100)
    assert.equal(again?.item.attempts, 1)
    await assert.rejects(q.complete(l1, l1.item.rcpts), /lease on .* lost/)
    await q.release(again as never)
    const ready = await q.ready()
    assert.equal(ready.find((r) => r.destination.domain === 'a.test')?.count, 1)
  })

  it('completes, defers and removes', async () => {
    const q = memoryQueue()
    const [a] = await enqueue(q, { to: ['x@a.test', 'y@a.test'] })
    const [l] = await q.lease(dest, 1, 1000)
    const lease = l as NonNullable<typeof l>
    await q.complete(lease, [done(lease.item.rcpts[0] as QueueRecipient), lease.item.rcpts[1] as QueueRecipient])
    const kept = (await q.get((a as QueueItem).id)) as QueueItem
    assert.equal(kept.rcpts[0]?.status, 'delivered')
    const [l2] = await q.lease(dest, 1, 1000)
    await q.defer(l2 as never, Date.now() + 60_000, kept.rcpts)
    assert.deepEqual(await q.lease(dest, 1, 1000), [])
    assert.equal((await q.list({ state: 'deferred' }, { limit: 5 })).items.length, 1)
    assert.equal(await q.retryNow({ domain: 'a.test' }), 1)
    assert.equal(await q.retryNow({ domain: 'a.test' }), 0)
    const [l3] = await q.lease(dest, 1, 1000)
    await q.complete(l3 as never, kept.rcpts.map(done))
    assert.equal(q.size, 0)
    assert.deepEqual(q.done, [(a as QueueItem).id])
    const [b] = await enqueue(q, { to: ['x@a.test'] })
    assert.equal(await q.remove((b as QueueItem).id), true)
    assert.equal(await q.remove((b as QueueItem).id), false)
    await assert.rejects(q.body((b as QueueItem).id), /no item/)
    await assert.rejects(q.quarantine((b as QueueItem).id, 'x'), /no item/)
  })

  it('lists with filters and pages; reports stats; quarantines', async () => {
    const q = memoryQueue()
    await enqueue(q, { to: ['x@a.test', 'y@b.test', 'z@c.test'], from: 'f@src.test' })
    const page1 = await q.list({}, { limit: 2 })
    assert.equal(page1.items.length, 2)
    const page2 = await q.list({}, { limit: 2, cursor: page1.cursor as string })
    assert.deepEqual([page2.items.length, page2.cursor], [1, null])
    assert.equal((await q.list({ rcpt: 'y@b.test' }, { limit: 9 })).items.length, 1)
    assert.equal(
      (await q.list({ from: 'f@src.test', class: 'remote', tenant: undefined }, { limit: 9 })).items.length,
      3,
    )
    assert.equal((await q.list({ olderThan: 0 }, { limit: 9 })).items.length, 0)
    assert.equal((await q.list({ state: 'ready' }, { limit: 9 })).items.length, 3)
    assert.equal((await q.list({ tenant: 't' as never }, { limit: 9 })).items.length, 0)
    await q.lease(dest, 1, 10_000)
    assert.equal((await q.list({ state: 'leased' }, { limit: 9 })).items.length, 1)
    const id = page1.items[1]?.id as QueueItem['id']
    await q.quarantine(id, 'bad')
    assert.equal((await q.list({ state: 'quarantined' }, { limit: 9 })).items[0]?.id, id)
    assert.equal(await q.retryNow({}), 0)
    const stats = await q.stats()
    assert.equal(stats.items, 3)
    assert.equal(stats.byClass.get('remote'), 3)
    assert.ok(stats.bytes > 0 && stats.oldest !== null)
    assert.deepEqual((await memoryQueue().stats()).oldest, null)
  })

  it('suspends a destination until a time, or until resumed', async () => {
    let now = 0
    const q = memoryQueue({ now: () => now })
    await enqueue(q, { to: ['x@a.test'] })
    await q.suspend({ class: 'remote', domain: 'a.test' }, null)
    assert.deepEqual(await q.lease(dest, 1, 100), [])
    assert.deepEqual(await q.ready(), [])
    await q.suspend({ class: 'remote', domain: 'a.test' }, 50)
    assert.deepEqual(await q.lease(dest, 1, 100), [])
    now = 60
    assert.equal((await q.lease(dest, 1, 100)).length, 1)
    await q.suspend({ class: 'remote', domain: 'other.test' }, 10)
    await q.close()
  })
})
