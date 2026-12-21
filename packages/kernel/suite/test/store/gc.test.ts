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
  DEFAULT_GC_GRACE_MS,
} from '#store'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { ALICE, boxId, input, message, ORIGIN } from '../../../../../conformance/store/kit.ts'

const HOUR = 3_600_000
const SYSTEM = { protocol: 'system', principal: null, session: null } as const

function setup() {
  const clock = { t: 1_000_000_000 }
  const blobs = createMemoryBlobStore({ now: () => clock.t })
  const notifier = createInProcessNotifier()
  const files = createFilesService({ driver: createMemoryFilesDriver(), blobs, notifier, now: () => clock.t })
  const service = createStoreService({
    driver: createMemoryDriver(),
    blobs,
    notifier,
    indexer: fixtureIndexer(),
    files,
  })
  const upload = async (text: string) => {
    const w = blobs.writer()
    await w.write(Buffer.from(text))
    return w.commit()
  }
  const putFile = async (account: AccountId, name: string, text: string) => {
    const store = await files.open(account)
    const root = await store.root()
    return (await store.put({ parent: root.id, name }, new Blob([text]).stream(), { origin: SYSTEM })).node
  }
  return { clock, blobs, files, service, upload, putFile }
}

describe('blob GC', () => {
  it('keeps an unreferenced blob for the 48 hour grace period, then removes it', async () => {
    const s = setup()
    const blob = await s.upload('uploaded, never referenced')
    assert.equal(DEFAULT_GC_GRACE_MS, 48 * HOUR)
    s.clock.t += 47 * HOUR
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    assert.equal(await s.blobs.has(blob.id), true)
    s.clock.t += 2 * HOUR
    assert.deepEqual(await s.service.gc(), { removed: 1, bytes: blob.size })
    assert.equal(await s.blobs.has(blob.id), false)
  })

  it('never removes the blob of a mail message or of a file, whatever its state, while a row names it', async () => {
    const s = setup()
    await s.service.ensureAccount(ALICE)
    const mail = await s.service.open(ALICE)
    const inbox = await boxId(mail, 'INBOX')
    const [appended] = (await mail.append(inbox, [await input(mail, message(1))], ORIGIN)).uids
    assert.ok(appended)
    const file = await s.putFile(ALICE, 'doc.txt', 'file bytes')
    const trashed = await s.putFile(ALICE, 'old.txt', 'trashed bytes')
    const gone = await s.putFile(ALICE, 'gone.txt', 'destroyed bytes')
    const store = await s.files.open(ALICE)
    await store.trash([trashed.id], { onExists: 'fail', origin: SYSTEM, atomic: false })
    await store.destroy([gone.id], false, { onExists: 'fail', origin: SYSTEM, atomic: false })

    s.clock.t += 1000 * HOUR
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    assert.equal(await s.blobs.has(file.blob as BlobId), true)
    assert.equal(await s.blobs.has(trashed.blob as BlobId), true)
    assert.equal(await s.blobs.has(gone.blob as BlobId), true, 'a purge-pending row still names its blob')
    assert.equal((await mail.status(inbox)).messages, 1)

    assert.deepEqual(await s.files.sweep(ALICE), { purged: 1, freedBytes: gone.size })
    assert.deepEqual(await s.service.gc(), { removed: 1, bytes: gone.size })
    assert.equal(await s.blobs.has(gone.blob as BlobId), false)
    assert.equal(await s.blobs.has(file.blob as BlobId), true)
    assert.equal(await new Response((await store.read(file.id)).stream).text(), 'file bytes')
    await mail.close()
  })

  it('keeps a blob that another file still names after its twin is purged', async () => {
    const s = setup()
    const a = await s.putFile(ALICE, 'a.txt', 'same bytes')
    const b = await s.putFile('bob' as AccountId, 'b.txt', 'same bytes')
    assert.equal(a.blob, b.blob)
    const store = await s.files.open(ALICE)
    await store.destroy([a.id], false, { onExists: 'fail', origin: SYSTEM, atomic: false })
    await s.files.sweep(ALICE)
    s.clock.t += 100 * HOUR
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    assert.equal(await s.blobs.has(b.blob as BlobId), true)
  })

  it('loses nothing when it runs while a file is being put', async () => {
    const s = setup()
    const store = await s.files.open(ALICE)
    const root = await store.root()
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let sent: () => void = () => {}
    const halfSent = new Promise<void>((resolve) => {
      sent = resolve
    })
    async function* body() {
      yield Buffer.from('first half, ')
      sent()
      await held
      yield Buffer.from('second half')
    }
    const putting = store.put({ parent: root.id, name: 'race.txt' }, body(), { origin: SYSTEM })
    await halfSent
    s.clock.t += 100 * HOUR
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    release()
    const node = (await putting).node
    // committed between the GC's mark and its sweep: young, so kept
    s.clock.t += 1
    assert.deepEqual(await s.service.gc(), { removed: 0, bytes: 0 })
    assert.equal(await new Response((await store.read(node.id)).stream).text(), 'first half, second half')
  })

  it('frees the blobs of a deleted account once the grace period has passed', async () => {
    const s = setup()
    await s.service.ensureAccount(ALICE)
    const mail = await s.service.open(ALICE)
    const inbox = await boxId(mail, 'INBOX')
    await mail.append(inbox, [await input(mail, message(1))], ORIGIN)
    await mail.close()
    const file = await s.putFile(ALICE, 'doc.txt', 'file bytes')
    await s.service.deleteAccount(ALICE)
    await s.files.deleteAccount(ALICE)
    s.clock.t += 49 * HOUR
    const swept = await s.service.gc()
    assert.equal(swept.removed, 2)
    assert.equal(await s.blobs.has(file.blob as BlobId), false)
  })

  it('a dry run counts the unreferenced blobs of any age and removes none', async () => {
    const s = setup()
    const kept = await s.putFile(ALICE, 'doc.txt', 'kept bytes')
    const blob = await s.upload('young and unreferenced')
    assert.deepEqual(await s.service.gc(undefined, { dryRun: true }), { removed: 1, bytes: blob.size })
    assert.equal(await s.blobs.has(blob.id), true)
    assert.equal(await s.blobs.has(kept.blob as BlobId), true)
  })
})
