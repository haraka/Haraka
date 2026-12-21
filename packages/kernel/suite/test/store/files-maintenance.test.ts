import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId } from 'haraka/core'
import {
  createFilesService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryFilesDriver,
  createStoreService,
} from '#store'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { ALICE } from '../../../../../conformance/store/kit.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const SYSTEM = { protocol: 'system', principal: null, session: null } as const
const BOB = 'bob' as AccountId

function setup(held: Set<AccountId> = new Set()) {
  const clock = { t: 1_000_000_000 }
  const blobs = createMemoryBlobStore({ now: () => clock.t })
  const notifier = createInProcessNotifier()
  const files = createFilesService({
    driver: createMemoryFilesDriver({ now: () => clock.t }),
    blobs,
    notifier,
    now: () => clock.t,
    trashKeep: 30 * DAY,
    hold: { held: async (account) => held.has(account) },
    ensureAccount: (account) => service.ensureAccount(account),
  })
  const service = createStoreService({
    driver: createMemoryDriver(),
    blobs,
    notifier,
    indexer: fixtureIndexer(),
    files,
  })
  const putFile = async (account: AccountId, name: string, text: string) => {
    const store = await files.open(account)
    const root = await store.root()
    return (await store.put({ parent: root.id, name }, new Blob([text]).stream(), { origin: SYSTEM })).node
  }
  return { clock, blobs, files, service, putFile }
}
const opts = { onExists: 'fail', origin: SYSTEM, atomic: false } as const

describe('the files sweep on a held account', () => {
  it('hides destroyed and expired rows but keeps them and their blobs until the hold is released', async () => {
    const held = new Set([ALICE])
    const s = setup(held)
    const store = await s.files.open(ALICE)
    const destroyed = await s.putFile(ALICE, 'destroyed.txt', 'destroyed bytes')
    const old = await s.putFile(ALICE, 'old.txt', 'old bytes')
    const kept = await s.putFile(ALICE, 'kept.txt', 'kept bytes')
    await store.destroy([destroyed.id], false, opts)
    await store.trash([old.id], opts)
    s.clock.t += 31 * DAY

    assert.deepEqual(await s.files.sweep(ALICE), { purged: 0, freedBytes: 0 })
    assert.deepEqual(
      (await store.get([destroyed.id, old.id, kept.id])).map((n) => n.name),
      ['kept.txt'],
    )
    assert.equal((await store.usage()).bytes, kept.size, 'hidden rows are out of the quota')
    s.clock.t += 100 * DAY
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    assert.equal(await s.blobs.has(destroyed.blob as BlobId), true)
    assert.equal(await s.blobs.has(old.blob as BlobId), true)
    assert.deepEqual(await s.service.verify(ALICE), { ok: true, problems: [] })

    held.clear()
    assert.deepEqual(await s.files.sweep(ALICE), { purged: 2, freedBytes: destroyed.size + old.size })
    s.clock.t += 3 * DAY
    assert.equal((await s.service.gc()).removed, 2)
    assert.equal(await s.blobs.has(kept.blob as BlobId), true)
  })

  it('purges an account that is not held while another account is', async () => {
    const s = setup(new Set([ALICE]))
    const a = await s.putFile(ALICE, 'a.txt', 'alice bytes')
    const b = await s.putFile(BOB, 'b.txt', 'bob bytes')
    for (const [account, node] of [
      [ALICE, a],
      [BOB, b],
    ] as const)
      await (await s.files.open(account)).destroy([node.id], false, opts)
    assert.equal((await s.files.sweep(ALICE)).purged, 0)
    assert.equal((await s.files.sweep(BOB)).purged, 1)
  })
})

describe('store verify with files', () => {
  it('reports a file whose blob is missing, with its account, and checks one account on request', async () => {
    const s = setup()
    const a = await s.putFile(ALICE, 'a.txt', 'alice bytes')
    await s.putFile(BOB, 'b.txt', 'bob bytes')
    assert.deepEqual(await s.service.verify(null), { ok: true, problems: [] })
    await s.blobs.delete(a.blob as BlobId)
    const all = await s.service.verify(null)
    assert.equal(all.ok, false)
    assert.deepEqual(all.problems, [{ code: 'files-blob-missing', detail: `${ALICE} ${a.blob}` }])
    assert.deepEqual((await s.service.verify(ALICE)).problems.length, 1)
    assert.deepEqual(await s.service.verify(BOB), { ok: true, problems: [] })
  })
})
