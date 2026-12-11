import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId, Uid } from 'haraka/core'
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
})
