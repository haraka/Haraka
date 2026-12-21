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
  type MailStoreDriver,
} from '#store'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { boxId, collect, input, message, ORIGIN, readAll } from '../../../../../conformance/store/kit.ts'

const HOUR = 3_600_000
const A = 'a' as AccountId
const B = 'b' as AccountId

// GC scans the accounts one after another, so a blob that a row starts to name after its new account was scanned, and
// that its old account loses before that account is scanned, is named by no scan. Its age is old, as it is no upload.
describe('blob GC while a message moves between accounts', () => {
  it('keeps the blob of a message that moved from an account GC had not read to one it had read', async () => {
    const clock = { t: 1_000_000_000 }
    const blobs = createMemoryBlobStore({ now: () => clock.t })
    const notifier = createInProcessNotifier()
    const inner = createMemoryDriver()
    const mail = createStoreService({ driver: inner, blobs, notifier, indexer: fixtureIndexer() })
    let beforeOpen: (account: AccountId) => Promise<void> = async () => {}
    const driver: MailStoreDriver = {
      ...inner,
      open: async (account, ...rest) => {
        await beforeOpen(account)
        return inner.open(account, ...rest)
      },
    }
    const gc = createStoreService({ driver, blobs, notifier, indexer: fixtureIndexer() })

    await mail.ensureAccount(A)
    await mail.ensureAccount(B)
    const from = await mail.open(B)
    const inboxB = await boxId(from, 'INBOX')
    const kept = await input(from, message(1))
    const [uid] = (await from.append(inboxB, [kept], ORIGIN)).uids
    clock.t += 100 * HOUR

    beforeOpen = async (account) => {
      if (account !== B) return
      beforeOpen = async () => {}
      // the move: a copy into account a, which GC has read, then the removal from account b, which it has not
      const to = await mail.open(A)
      await to.append(
        await boxId(to, 'INBOX'),
        [{ blob: kept.blob, flags: [], internalDate: kept.internalDate }],
        ORIGIN,
      )
      await to.close()
      const gone = { ranges: [[uid as number, uid as number]] } as never
      await from.store(inboxB, gone, { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      await from.expunge(inboxB, gone, ORIGIN)
    }
    await gc.gc()

    assert.equal(await blobs.has(kept.blob.id as BlobId), true)
    const to = await mail.open(A)
    const [box] = await collect(to.fetchMeta(await boxId(to, 'INBOX'), { ranges: [[1, 0xffff_ffff]] }, ['blob'], {}))
    const stored = await readAll(await to.openPart({ blob: box?.blob as BlobId, start: 0, end: kept.blob.size }))
    assert.equal(stored.toString(), message(1))
    await to.close()
    await from.close()
  })

  it('keeps the blob of a file that moved from an account GC had not read to one it had read', async () => {
    const clock = { t: 1_000_000_000 }
    const blobs = createMemoryBlobStore({ now: () => clock.t })
    const notifier = createInProcessNotifier()
    const system = { protocol: 'system', principal: null, session: null } as const
    const inner = createMemoryFilesDriver({ now: () => clock.t })
    const files = createFilesService({ driver: inner, blobs, notifier, now: () => clock.t })
    let beforeOpen: (account: AccountId) => Promise<void> = async () => {}
    const driver = {
      ...inner,
      open: async (...a: Parameters<typeof inner.open>) => {
        await beforeOpen(a[0])
        return inner.open(...a)
      },
    }
    const gc = createStoreService({
      driver: createMemoryDriver(),
      blobs,
      notifier,
      indexer: fixtureIndexer(),
      files: createFilesService({ driver, blobs, notifier, now: () => clock.t }),
    })
    const source = await files.open(B)
    const sourceRoot = await source.root()
    const { node } = await source.put(
      { parent: sourceRoot.id, name: 'moved.txt' },
      new Blob(['moving bytes']).stream(),
      {
        origin: system,
      },
    )
    clock.t += 100 * HOUR

    beforeOpen = async (account) => {
      if (account !== B) return
      beforeOpen = async () => {}
      const target = await files.open(A)
      const root = await target.root()
      await target.apply(
        [{ op: 'create', parent: root.id, name: 'moved.txt', blob: { id: node.blob as BlobId, size: node.size } }],
        {
          onExists: 'fail',
          origin: system,
          atomic: true,
        },
      )
      await source.destroy([node.id], false, { onExists: 'fail', origin: system, atomic: false })
      await files.sweep(B)
    }
    await gc.gc()

    const target = await files.open(A)
    const copy = await target.child((await target.root()).id, 'moved.txt')
    assert.equal(await new Response((await target.read(copy?.id as never)).stream).text(), 'moving bytes')
  })
})
