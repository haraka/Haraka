import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { type CollectionId, GroupwareError, type ObjectId } from 'haraka-suite/groupware'
import {
  createMemoryShareIndex,
  DEFAULT_GROUPWARE_DEFAULTS,
  type GroupwareDriver,
  groupwareSharingDriver,
} from 'haraka-suite/store'
import { CAST } from './principals.ts'

const ALICE = 'alice' as AccountId
const BOB = CAST.bob.id
const code = (c: string) => (err: unknown) => err instanceof GroupwareError && err.code === c

/** `AccountSharingDriver` over a groupware driver: the rows every store driver keeps for sharing. */
export function sharingRowsTests(
  name: string,
  open: () => Promise<{ readonly groupware: GroupwareDriver; destroy(): Promise<void> }>,
): void {
  describe(`${name}: sharing rows`, () => {
    it('per-user rows, forgetting and share events', async () => {
      const { groupware, destroy } = await open()
      try {
        const driver = groupwareSharingDriver({
          groupware,
          index: createMemoryShareIndex(),
          defaults: DEFAULT_GROUPWARE_DEFAULTS,
        })
        const sd = await driver.open(ALICE)
        assert.equal(driver.name, groupware.name)
        const gw = await groupware.open(ALICE, null)
        const [cal] = await gw.collections('calendar')
        const id = (cal as { id: CollectionId }).id
        await sd.setPerUserCollection(BOB, id, { color: 'red' })
        await sd.setPerUserCollection(BOB, id, { sortOrder: 2 })
        assert.deepEqual(Object.fromEntries(await sd.perUserCollections(BOB)), { [id]: { color: 'red', sortOrder: 2 } })
        await sd.setPerUserCollection(BOB, id, null)
        assert.equal((await sd.perUserCollections(BOB)).size, 0)
        await assert.rejects(sd.setPerUserEvent(BOB, 'Onone' as ObjectId, {}), code('GW_NO_OBJECT'))
        await sd.setCollectionAcl(id, { identifier: BOB, rights: 'lr' })
        await sd.setCollectionAcl(id, { identifier: CAST.carol.id, rights: 'lr' })
        const other = (await gw.collections('addressbook'))[0] as { id: CollectionId }
        await sd.setCollectionAcl(other.id, { identifier: BOB, rights: 'lr' })
        await sd.forget(BOB)
        assert.deepEqual(await sd.collectionAcl(id), [{ identifier: CAST.carol.id, rights: 'lr' }])
        assert.deepEqual(await sd.collectionAcl(other.id), [])
        const event = (n: number, at: number) => ({
          id: `n${n}`,
          at,
          changedBy: { principal: null, name: 'x', email: null },
          kind: 'mailbox' as const,
          account: ALICE,
          object: '1',
          name: 'INBOX',
          oldRights: null,
          newRights: 'lr',
        })
        await sd.putShareEvents([event(2, 5), event(1, 9), event(3, 5)], [])
        assert.deepEqual(
          (await sd.shareEvents()).map((e) => e.id),
          ['n2', 'n3', 'n1'],
        )
      } finally {
        await destroy()
      }
    })

    it('concurrent grants, revokes and per-user patches of one collection all land', async () => {
      const { groupware, destroy } = await open()
      try {
        const sd = await groupwareSharingDriver({
          groupware,
          index: createMemoryShareIndex(),
          defaults: DEFAULT_GROUPWARE_DEFAULTS,
        }).open(ALICE)
        const [cal] = await (await groupware.open(ALICE, null)).collections('calendar')
        const id = (cal as { id: CollectionId }).id
        const carol = CAST.carol.id
        await sd.setCollectionAcl(id, { identifier: BOB, rights: 'lr' })
        await Promise.all([
          sd.setCollectionAcl(id, { identifier: BOB, rights: null }),
          sd.setCollectionAcl(id, { identifier: carol, rights: 'lr' }),
        ])
        assert.deepEqual(await sd.collectionAcl(id), [{ identifier: carol, rights: 'lr' }])
        await sd.setCollectionAcl(id, { identifier: BOB, rights: 'l' })
        assert.deepEqual(
          (await sd.collectionAcl(id)).map((e) => e.identifier),
          [BOB, carol].toSorted(),
        )
        await Promise.all([
          sd.setPerUserCollection(BOB, id, { color: 'red' }),
          sd.setPerUserCollection(BOB, id, { sortOrder: 2 }),
        ])
        assert.deepEqual(Object.fromEntries(await sd.perUserCollections(BOB)), { [id]: { color: 'red', sortOrder: 2 } })
      } finally {
        await destroy()
      }
    })
  })
}
