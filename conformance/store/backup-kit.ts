import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { backupAccount, restoreAccount } from 'haraka-suite/store'
import { fixtureIndexer } from './fixture-index.ts'
import { ALICE, boxId, input, message, ORIGIN, readAll, type StoreHarness, service } from './kit.ts'

/** Backup of a used account, restore into a fresh store of the same driver, backup again: the dumps match. */
export function backupTests(h: StoreHarness): void {
  describe(`${h.name}: backup and restore`, () => {
    it('round-trips mailboxes, messages, flags, ids, subscriptions, ACL and METADATA', async () => {
      const a = await h.open()
      const b = await h.open()
      try {
        const svc = service(a)
        await svc.ensureAccount(ALICE)
        const store = await svc.open(ALICE)
        const inbox = await boxId(store, 'INBOX')
        await store.append(
          inbox,
          [await input(store, message(1), ['\\Seen', 'Work']), await input(store, message(2))],
          ORIGIN,
        )
        const sub = await store.createMailbox('Lists/haraka', { specialUse: ['\\Important'] }, ORIGIN)
        await store.copy(inbox, { ranges: [[1, 2]] }, sub.id, true, ORIGIN)
        await store.append(inbox, [await input(store, message(3), ['\\Answered'])], ORIGIN)
        await store.subscribe('Lists/haraka', true)
        await store.subscribe('Sent', false)
        await store.setAcl(sub.id, { identifier: 'bob', rights: 'lr' })
        await store.setMetadata(sub.id, [{ name: '/private/comment', value: Buffer.from('lists') }])
        await store.setMetadata(null, [{ name: '/shared/admin', value: Buffer.from([0, 1, 2]) }])
        const dump = await backupAccount(a.driver, ALICE)
        assert.equal(dump.mailboxes.find((m) => m.name === 'Lists/haraka')?.messages.length, 2)
        for (const mb of dump.mailboxes)
          for (const m of mb.messages) {
            const w = b.blobs.writer()
            await w.write(await readAll(await a.blobs.get(m.blob)))
            assert.equal((await w.commit()).id, m.blob)
          }
        const restored = 'restored' as AccountId
        await restoreAccount(b.driver, b.blobs, fixtureIndexer(), dump, { account: restored, pageSize: 1 })
        const again = await backupAccount(b.driver, restored)
        const norm = (d: typeof dump) => ({
          ...d,
          account: '',
          mailboxes: d.mailboxes.toSorted((x, y) => (x.name < y.name ? -1 : 1)),
        })
        assert.deepEqual(norm(again), norm(dump))
        assert.deepEqual(await service(b).verify(restored), { ok: true, problems: [] })
        await assert.rejects(
          restoreAccount(b.driver, b.blobs, fixtureIndexer(), {
            ...dump,
            mailboxes: [{ name: 'a/b', specialUse: [], acl: [], metadata: [], messages: [] }],
          }),
          /without its parent/,
        )
        await store.close()
      } finally {
        await a.destroy()
        await b.destroy()
      }
    })
  })
}
