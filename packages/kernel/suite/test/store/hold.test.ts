import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId, Uid } from 'haraka/core'
import type { Collection } from '#groupware'
import {
  type AccountStore,
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createStoreService,
  type MessageMeta,
  purgeOlder,
} from '#store'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { card } from '../../../../../conformance/store/groupware-fixture.ts'
import { GW_ORIGIN } from '../../../../../conformance/store/groupware-kit.ts'
import { recordingHold } from '../../../../../conformance/store/hold-kit.ts'
import { ORIGIN } from '../../../../../conformance/store/kit.ts'

const A = 'a' as AccountId

describe('legal hold and purge units', () => {
  it('purgeOlder falls back to INTERNALDATE for messages stored before SAVEDATE was kept', async () => {
    const rows: MessageMeta[] = [
      { uid: 1 as Uid, saveDate: null, internalDate: 10, size: 5 },
      { uid: 2 as Uid, saveDate: null, internalDate: 30, size: 7 },
    ]
    // only fetchMeta is read on a dry run
    const store = {
      async *fetchMeta() {
        yield rows
      },
    } as unknown as AccountStore
    assert.deepEqual(await purgeOlder(store, 'm' as MailboxId, 20, { origin: ORIGIN, pageSize: 10, dryRun: true }), {
      messages: 1,
      bytes: 5,
    })
  })

  it('deletes an account that is not on hold', async () => {
    const rec = recordingHold(() => false)
    const driver = createMemoryDriver()
    const svc = createStoreService({
      driver,
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: fixtureIndexer(),
      hold: rec.hold,
    })
    await svc.ensureAccount(A)
    await svc.deleteAccount(A)
    const gw = createGroupwareService({
      driver: createMemoryGroupwareDriver(),
      notifier: createInProcessNotifier(),
      hold: rec.hold,
    })
    await (await gw.open(A)).close()
    await gw.deleteAccount(A)
    assert.deepEqual([rec.messages, rec.objects], [[], []])
  })

  it('keeps every version of a held object that concurrent writes replace or remove', async () => {
    const rec = recordingHold(() => true)
    const gw = createGroupwareService({
      driver: createMemoryGroupwareDriver(),
      notifier: createInProcessNotifier(),
      hold: rec.hold,
    })
    const store = await gw.open(A)
    const book = (await store.collectionByName('addressbook', 'default')) as Collection
    const version = (n: number) => card({ fn: `v${n}`, uid: 'c' }, 'c.vcf')
    const put = (n: number) =>
      store.put(book.id, 'c.vcf', version(n).bytes, version(n).parsed, {
        precondition: { type: 'none' },
        contentType: 'text/vcard; charset=utf-8',
        origin: GW_ORIGIN,
      })
    const text = (b: Uint8Array) => Buffer.from(b).toString()
    await put(0)
    await Promise.all([1, 2, 3, 4, 5].map(put))
    const kept = rec.objects.map((o) => text(o.data))
    const live: string[] = []
    for await (const page of store.get(book.id, ['c.vcf'], { data: true }))
      for (const o of page) live.push(text(o.data as Uint8Array))
    const all = [...kept, ...live].sort()
    assert.equal(new Set(kept).size, 5, 'no version is kept twice')
    assert.deepEqual(all, [0, 1, 2, 3, 4, 5].map((n) => text(version(n).bytes)).sort(), 'no version is lost')
    rec.objects.length = 0
    await Promise.all([
      store.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN),
      store.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN).catch(() => null),
    ])
    assert.equal(rec.objects.length, 1, 'a removal keeps the version it removes once')
    await store.close()
    await gw.close()
  })
})
