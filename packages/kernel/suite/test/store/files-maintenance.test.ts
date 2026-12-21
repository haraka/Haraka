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

describe('an overwrite on a held account', () => {
  it('keeps each replaced version as a hidden row, out of the quota, until the hold is released', async () => {
    const held = new Set([ALICE])
    const s = setup(held)
    const store = await s.files.open(ALICE)
    const root = await store.root()
    const put = async (text: string) =>
      (await store.put({ parent: root.id, name: 'draft.txt' }, new Blob([text]).stream(), { origin: SYSTEM })).node
    const v1 = await put('version one')
    const v2 = await put('version two!')
    const v3 = await put('version three')
    assert.equal(v1.id, v3.id)

    assert.equal((await store.usage()).bytes, v3.size, 'the hidden versions are out of the quota')
    assert.deepEqual(
      (await store.list(root.id, { limit: 10 })).items.map((n) => n.name),
      ['draft.txt', 'Trash'],
    )
    s.clock.t += 100 * HOUR
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    for (const v of [v1, v2]) assert.equal(await s.blobs.has(v.blob as BlobId), true)
    assert.deepEqual(await s.service.verify(ALICE), { ok: true, problems: [] })
    assert.deepEqual(await s.files.sweep(ALICE), { purged: 0, freedBytes: 0 })

    held.clear()
    assert.deepEqual(await s.files.sweep(ALICE), { purged: 2, freedBytes: v1.size + v2.size })
    s.clock.t += 3 * DAY
    assert.equal((await s.service.gc()).removed, 2)
    assert.equal(await s.blobs.has(v3.blob as BlobId), true)
    assert.equal(await new Response((await store.read(v3.id)).stream).text(), 'version three')
  })

  it('keeps the version a set-content in a batch replaces; an account that is not held keeps nothing', async () => {
    const s = setup(new Set([ALICE]))
    const overwrite = async (account: AccountId, text: string) => {
      const store = await s.files.open(account)
      const node = await s.putFile(account, 'a.txt', `original of ${account}`)
      const writer = store.blobWriter()
      await writer.write(Buffer.from(text))
      const blob = await writer.commit()
      await store.apply([{ op: 'set-content', id: node.id, blob }], { onExists: 'fail', origin: SYSTEM, atomic: true })
      return node
    }
    const held = await overwrite(ALICE, 'replaced')
    const free = await overwrite(BOB, 'replaced')
    s.clock.t += 100 * HOUR
    assert.equal((await s.service.gc()).removed, 1)
    assert.equal(await s.blobs.has(held.blob as BlobId), true)
    assert.equal(await s.blobs.has(free.blob as BlobId), false)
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
