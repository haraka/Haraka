import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { MailboxId, PrincipalId } from 'haraka/core'
import { type AccountStore, type Change, type StoreService, uidSet } from 'haraka-suite/store'
import { ALICE, boxId, collect, input, message, ORIGIN, type StoreHarness, type StoreInstance, service } from './kit.ts'

const BOB = 'p-bob' as PrincipalId
const CAROL = 'p-carol' as PrincipalId
const all = { ranges: [[1, 0xffff_ffff]] } as const

interface Ctx {
  inst: StoreInstance
  svc: StoreService
  owner: AccountStore
  bob: AccountStore
  inbox: MailboxId
  archive: MailboxId
}

async function flagsOf(store: AccountStore, mailbox: MailboxId) {
  return (await collect(store.fetchMeta(mailbox, all, ['flags'], {}))).map((m) => [m.uid, m.flags])
}

const seenUids = async (store: AccountStore, mailbox: MailboxId) =>
  (await collect(store.fetchMeta(mailbox, all, ['flags'], {})))
    .filter((m) => m.flags?.includes('\\Seen'))
    .map((m) => m.uid)

const since = async (store: AccountStore, modseq: bigint): Promise<readonly Change[]> => {
  const r = await store.changesSince(modseq, 1000)
  assert.equal(r.status, 'ok')
  return r.status === 'ok' ? r.changes : []
}

/**
 * `MailStoreDriver.open(account, signal, { perUser })` (docs/reference/sharing.md §4): a sharee's own \Seen,
 * subscriptions and /private metadata, each change on the account's MODSEQ and change log. Every driver passes it.
 */
export function perUserTests(h: StoreHarness): void {
  describe(`${h.name}: per-user state`, () => {
    let c: Ctx
    before(async () => {
      const inst = await h.open()
      const svc = service(inst)
      await svc.ensureAccount(ALICE)
      const owner = await svc.open(ALICE)
      const bob = await svc.open(ALICE, undefined, { perUser: BOB })
      c = { inst, svc, owner, bob, inbox: await boxId(owner, 'INBOX'), archive: await boxId(owner, 'Archive') }
      for (const n of [1, 2, 3])
        await owner.append(c.inbox, [await input(owner, message(n), n === 1 ? ['\\Seen', '\\Flagged'] : [])], ORIGIN)
    })
    after(async () => {
      await c.owner.close()
      await c.bob.close()
      await c.svc.close()
      await c.inst.destroy()
    })

    it("keeps a sharee's \\Seen apart from the owner's, in flags, counts and search", async () => {
      assert.deepEqual(await flagsOf(c.bob, c.inbox), [
        [1, ['\\Flagged']],
        [2, []],
        [3, []],
      ])
      assert.equal((await c.bob.status(c.inbox)).unseen, 3)
      assert.equal((await c.bob.status(c.inbox)).firstUnseen, 1)
      const r = await c.bob.store(c.inbox, uidSet([2, 3]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
      const allSeen = await c.svc.open(ALICE, undefined, { perUser: 'p-dan' as PrincipalId })
      await allSeen.store(c.inbox, uidSet([1, 2, 3]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
      assert.deepEqual([(await allSeen.status(c.inbox)).unseen, (await allSeen.status(c.inbox)).firstUnseen], [0, null])
      await allSeen.close()
      assert.deepEqual(r.modified, uidSet([2, 3]))
      assert.deepEqual(await seenUids(c.bob, c.inbox), [2, 3])
      assert.deepEqual(await seenUids(c.owner, c.inbox), [1])
      assert.deepEqual([(await c.bob.status(c.inbox)).unseen, (await c.bob.status(c.inbox)).firstUnseen], [1, 1])
      assert.deepEqual([(await c.owner.status(c.inbox)).unseen, (await c.owner.status(c.inbox)).firstUnseen], [2, 2])
      const seen = { key: 'flag', flag: '\\Seen', present: true } as const
      assert.deepEqual(await c.bob.search(c.inbox, seen), uidSet([2, 3]))
      assert.deepEqual(await c.owner.search(c.inbox, seen), uidSet([1]))
      assert.deepEqual(await c.bob.search(c.inbox, { op: 'not', of: seen }), uidSet([1]))
      assert.deepEqual(await c.bob.searchAccount([c.inbox], { op: 'and', of: [seen] }), [
        { mailbox: c.inbox, uids: uidSet([2, 3]) },
      ])
    })

    it('shares every other flag, and splits a mixed change in one commit', async () => {
      const before = await c.owner.status(c.inbox)
      await c.bob.store(c.inbox, uidSet([1]), { op: 'add', flags: ['\\Seen', '\\Answered'] }, null, ORIGIN)
      assert.deepEqual(await flagsOf(c.owner, c.inbox), [
        [1, ['\\Seen', '\\Answered', '\\Flagged']],
        [2, []],
        [3, []],
      ])
      assert.deepEqual((await flagsOf(c.bob, c.inbox))[0], [1, ['\\Seen', '\\Answered', '\\Flagged']])
      // replace keeps the owner's \Seen in the shared column and sets only the sharee's own
      await c.bob.store(c.inbox, uidSet([1]), { op: 'replace', flags: ['\\Flagged'] }, null, ORIGIN)
      assert.deepEqual((await flagsOf(c.owner, c.inbox))[0], [1, ['\\Seen', '\\Flagged']])
      assert.deepEqual((await flagsOf(c.bob, c.inbox))[0], [1, ['\\Flagged']])
      // a no-op writes nothing
      const noop = await c.bob.store(c.inbox, uidSet([1]), { op: 'remove', flags: ['\\Seen'] }, null, ORIGIN)
      assert.deepEqual(noop.modified, uidSet([]))
      assert.ok((await c.owner.status(c.inbox)).highestModseq > before.highestModseq)
    })

    it("logs a sharee's changes for it alone, on the account MODSEQ", async () => {
      const from = (await c.owner.status(c.inbox)).highestModseq
      await c.bob.store(c.inbox, uidSet([1]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
      await c.owner.store(c.inbox, uidSet([2]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
      const mine = await since(c.bob, from)
      assert.deepEqual(
        mine.map((ch) => [ch.type, ch.type === 'flags' && 'flags' in ch]),
        [
          ['flags', false],
          ['flags', false],
        ],
      )
      assert.equal(mine[0]?.type === 'flags' && mine[0].principal, BOB)
      const owners = await since(c.owner, from)
      assert.deepEqual(
        owners.map((ch) => [ch.type, ch.type === 'flags' && ch.flags]),
        [['flags', ['\\Seen']]],
      )
      // CONDSTORE: the sharee's change moves its MODSEQ, which the owner does not see
      const [b1] = await collect(c.bob.fetchMeta(c.inbox, uidSet([1]), ['modseq'], {}))
      const [o1] = await collect(c.owner.fetchMeta(c.inbox, uidSet([1]), ['modseq'], {}))
      assert.ok((b1?.modseq ?? 0n) > (o1?.modseq ?? 0n))
      assert.deepEqual(await collect(c.bob.fetchMeta(c.inbox, all, [], { changedSince: from })), [
        { uid: 1 },
        { uid: 2 },
      ])
      assert.deepEqual(await c.bob.search(c.inbox, { key: 'modseq', min: b1?.modseq ?? 0n }), uidSet([1, 2]))
      // UNCHANGEDSINCE compares the sharee's MODSEQ
      const r = await c.bob.store(c.inbox, uidSet([1]), { op: 'add', flags: ['$x'] }, o1?.modseq ?? 0n, ORIGIN)
      assert.deepEqual(r.failed, uidSet([1]))
    })

    it("APPEND, COPY, MOVE and REPLACE keep each principal's \\Seen with the message", async () => {
      const from = await c.owner.changesSince(0n, 1).then((r) => (r.status === 'ok' ? r.highest : 0n))
      const appended = await c.bob.append(c.inbox, [await input(c.bob, message(4), ['\\Seen', '\\Draft'])], ORIGIN)
      const uid = appended.uids[0] as number
      assert.deepEqual((await flagsOf(c.owner, c.inbox)).at(-1), [uid, ['\\Draft']])
      assert.deepEqual((await flagsOf(c.bob, c.inbox)).at(-1), [uid, ['\\Seen', '\\Draft']])
      const appendOf = (changes: readonly Change[]) => changes.find((ch) => ch.type === 'append' && ch.uid === uid)
      assert.deepEqual(appendOf(await since(c.bob, from))?.type === 'append' && appendOf(await since(c.bob, from)), {
        type: 'append',
        modseq: appended.modseq,
        mailbox: c.inbox,
        uid,
        emailId: (appendOf(await since(c.owner, from)) as unknown as { emailId: string }).emailId,
        flags: ['\\Seen', '\\Draft'],
      })
      assert.deepEqual((appendOf(await since(c.owner, from)) as unknown as { flags: string[] }).flags, ['\\Draft'])
      const copied = await c.owner.copy(c.inbox, uidSet([uid]), c.archive, false, ORIGIN)
      const moved = await c.owner.copy(c.inbox, uidSet([uid]), c.archive, true, ORIGIN)
      const [, inArchive] = (moved.mapping[0] ?? []) as [number, number]
      assert.deepEqual(await seenUids(c.bob, c.archive), [copied.mapping[0]?.[1], inArchive])
      assert.deepEqual(await seenUids(c.owner, c.archive), [])
      const replaced = await c.bob.replace(c.archive, inArchive, await input(c.bob, message(5), ['\\Seen']), ORIGIN)
      assert.deepEqual(await seenUids(c.bob, c.archive), [copied.mapping[0]?.[1], replaced.uid])
      assert.deepEqual(await seenUids(c.owner, c.archive), [])
    })

    it('keeps subscriptions and /private metadata per principal', async () => {
      await c.bob.subscribe('Archive', false)
      await c.bob.subscribe('INBOX', true)
      await c.bob.subscribe('INBOX', true)
      await c.bob.subscribe('Nonexistent', true)
      await c.bob.subscribe('Gone', true)
      await c.bob.subscribe('Gone', false)
      assert.deepEqual(await c.bob.subscriptions(), ['INBOX', 'Nonexistent'])
      assert.ok((await c.owner.subscriptions()).includes('Archive'))
      const boxes = await c.bob.mailboxes()
      assert.deepEqual(
        boxes.filter((m) => m.subscribed).map((m) => m.name),
        ['INBOX'],
      )
      const owners = await since(c.owner, 0n)
      assert.ok(owners.every((ch) => !('principal' in ch && ch.principal)))
      const value = new TextEncoder().encode('mine')
      await c.bob.setMetadata(c.inbox, [
        { name: '/private/comment', value },
        { name: '/shared/comment', value },
      ])
      await c.bob.setMetadata(null, [{ name: '/private/x', value }])
      const names = async (store: AccountStore, mailbox: MailboxId | null) =>
        (await store.getMetadata(mailbox, ['/private', '/shared'], { depth: 'infinity' })).map((e) => e.name)
      assert.deepEqual(await names(c.bob, c.inbox), ['/private/comment', '/shared/comment'])
      assert.deepEqual(await names(c.owner, c.inbox), ['/shared/comment'])
      assert.deepEqual(await names(c.bob, null), ['/private/x'])
      assert.deepEqual(await names(c.owner, null), [])
      await c.bob.setMetadata(c.inbox, [{ name: '/private/comment', value: null }])
      await c.bob.setMetadata(null, [{ name: '/private/x', value: null }])
      assert.deepEqual(await names(c.bob, null), [])
      assert.deepEqual(await names(c.bob, c.inbox), ['/shared/comment'])
    })

    it("shared seen mode keeps the owner's \\Seen and per-user subscriptions", async () => {
      const carol = await c.svc.open(ALICE, undefined, { perUser: CAROL, seen: 'shared' })
      try {
        assert.deepEqual(await seenUids(carol, c.inbox), await seenUids(c.owner, c.inbox))
        await carol.store(c.inbox, uidSet([3]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
        assert.ok((await seenUids(c.owner, c.inbox)).includes(3))
        assert.deepEqual(await carol.subscriptions(), [])
        assert.equal((await carol.status(c.inbox)).unseen, (await c.owner.status(c.inbox)).unseen)
      } finally {
        await carol.close()
      }
    })

    it('deleting a mailbox drops its per-user rows', async () => {
      const box = await c.owner.createMailbox('Gone', {}, ORIGIN)
      await c.bob.append(box.id, [await input(c.bob, message(6), ['\\Seen'])], ORIGIN)
      await c.bob.setMetadata(box.id, [{ name: '/private/a', value: new Uint8Array([1]) }])
      await c.owner.deleteMailbox(box.id, ORIGIN)
      const again = await c.owner.createMailbox('Gone', {}, ORIGIN)
      await c.owner.append(again.id, [await input(c.owner, message(7))], ORIGIN)
      assert.deepEqual(await seenUids(c.bob, again.id), [])
      assert.deepEqual(await c.bob.getMetadata(again.id, ['/private'], { depth: 'infinity' }), [])
    })
  })
}
