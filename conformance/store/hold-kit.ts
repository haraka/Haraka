import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, SessionId } from 'haraka/core'
import { type Collection, type GroupwareOrigin, type GroupwareStore, GroupwareError } from 'haraka-suite/groupware'
import {
  type AccountStore,
  type HeldMessage,
  type HeldObject,
  type HeldRemoval,
  type LegalHold,
  purgeOlder,
  StoreError,
  type StoreService,
  uidSet,
} from 'haraka-suite/store'
import { card, event } from './groupware-fixture.ts'
import { GW_ORIGIN, type GroupwareHarness, groupwareService } from './groupware-kit.ts'
import {
  ALICE,
  boxId,
  collect,
  input,
  message,
  ORIGIN,
  readAll,
  type StoreHarness,
  type StoreInstance,
  service,
} from './kit.ts'

const all = { ranges: [[1, 0xffff_ffff]] } as const

/** A hold that records what it kept, with the bytes read through `open`. */
export function recordingHold(held: (account: AccountId) => boolean) {
  const messages: (Omit<HeldMessage, 'open'> & { bytes: string })[] = []
  const objects: HeldObject[] = []
  const removals: HeldRemoval[] = []
  let fail: Error | null = null
  const hold: LegalHold = {
    held: async (account) => held(account),
    async keepMessages(_account, list) {
      if (fail) throw fail
      for (const { open, ...m } of list) messages.push({ ...m, bytes: (await readAll(await open())).toString() })
    },
    async keepObjects(_account, list) {
      if (fail) throw fail
      objects.push(...list)
    },
    async recordRemovals(_account, list) {
      removals.push(...list)
    },
  }
  return {
    hold,
    messages,
    objects,
    removals,
    failWith(err: Error | null) {
      fail = err
    },
  }
}

interface Ctx {
  inst: StoreInstance
  svc: StoreService
  store: AccountStore
  inbox: MailboxId
  rec: ReturnType<typeof recordingHold>
}

const uids = async (store: AccountStore, mailbox: MailboxId) =>
  (await collect(store.fetchMeta(mailbox, all, ['flags'], {}))).map((m) => m.uid)

/**
 * Legal hold at the store service (`StoreServiceOptions.hold`, `LegalHold`) and the retention purge (`purgeOlder`)
 * over each driver: a removal from a held account keeps its copy first, an unheld one keeps nothing.
 */
export function holdTests(h: StoreHarness): void {
  describe(`${h.name}: legal hold and retention purge`, () => {
    let c: Ctx
    let onHold = true
    before(async () => {
      const inst = await h.open({ pageSize: 2 })
      const rec = recordingHold((account) => onHold && account === ALICE)
      const svc = service(inst, { hold: rec.hold })
      await svc.ensureAccount(ALICE)
      const store = await svc.open(ALICE)
      c = { inst, svc, store, inbox: await boxId(store, 'INBOX'), rec }
    })
    after(async () => {
      await c.store.close()
      await c.svc.close()
      await c.inst.destroy()
    })

    it('EXPUNGE of a held account keeps each \\Deleted message, then the user no longer sees it', async () => {
      const { store, inbox, rec } = c
      await store.append(inbox, [await input(store, message(1), ['\\Deleted', '\\Seen'])], ORIGIN)
      await store.append(inbox, [await input(store, message(2))], ORIGIN)
      await store.append(inbox, [await input(store, message(3), ['\\Deleted'])], ORIGIN)
      const r = await store.expunge(inbox, null, ORIGIN)
      assert.deepEqual(r.expunged, uidSet([1, 3]))
      assert.deepEqual(await uids(store, inbox), [2])
      assert.deepEqual(
        rec.messages.map((m) => [m.mailbox.name, m.uid, m.flags, m.bytes]),
        [
          ['INBOX', 1, ['\\Seen', '\\Deleted'], message(1)],
          ['INBOX', 3, ['\\Deleted'], message(3)],
        ],
      )
      const status = await store.status(inbox)
      assert.equal(rec.messages[0]?.uidValidity, status.uidValidity)
      assert.equal(rec.messages[0]?.size, Buffer.byteLength(message(1)))
      assert.ok(rec.messages[0]?.emailId)
    })

    it('UID EXPUNGE keeps only the UIDs it removes; nothing \\Deleted means no commit', async () => {
      const { store, inbox, rec } = c
      rec.messages.length = 0
      await store.append(inbox, [await input(store, message(4), ['\\Deleted'])], ORIGIN)
      await store.append(inbox, [await input(store, message(5), ['\\Deleted'])], ORIGIN)
      const r = await store.expunge(inbox, uidSet([5]), ORIGIN)
      assert.deepEqual(r.expunged, uidSet([5]))
      assert.deepEqual(
        rec.messages.map((m) => m.uid),
        [5],
      )
      assert.deepEqual(await store.expunge(inbox, uidSet([2]), ORIGIN), { expunged: uidSet([]), modseq: null })
      await store.expunge(inbox, null, ORIGIN)
      assert.deepEqual(await uids(store, inbox), [2])
    })

    it('a failed copy fails the removal and leaves the messages', async () => {
      const { store, inbox, rec } = c
      await store.store(inbox, uidSet([2]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      rec.failWith(new StoreError('STORE_UNAVAILABLE', 'archive down', { temporary: true }))
      await assert.rejects(store.expunge(inbox, null, ORIGIN), /archive down/)
      await assert.rejects(store.deleteMailbox(inbox, ORIGIN), /archive down/)
      rec.failWith(null)
      assert.deepEqual(await uids(store, inbox), [2])
      await store.store(inbox, uidSet([2]), { op: 'remove', flags: ['\\Deleted'] }, null, ORIGIN)
    })

    it('REPLACE keeps the old version; deleting a mailbox keeps every message in it', async () => {
      const { store, inbox, rec } = c
      rec.messages.length = 0
      await store.replace(inbox, 2, await input(store, message('2b')), ORIGIN)
      assert.deepEqual(
        rec.messages.map((m) => [m.uid, m.bytes]),
        [[2, message(2)]],
      )
      const work = await store.createMailbox('Work', {}, ORIGIN)
      for (const n of [6, 7, 8]) await store.append(work.id, [await input(store, message(n))], ORIGIN)
      rec.messages.length = 0
      await store.deleteMailbox(work.id, ORIGIN)
      assert.deepEqual(
        rec.messages.map((m) => [m.mailbox.name, m.uid, m.bytes]),
        [
          ['Work', 1, message(6)],
          ['Work', 2, message(7)],
          ['Work', 3, message(8)],
        ],
      )
    })

    it('refuses to delete a held account', async () => {
      await assert.rejects(
        c.svc.deleteAccount(ALICE),
        (err) => err instanceof StoreError && err.code === 'STORE_CANNOT',
      )
    })

    it("purgeOlder expunges by SAVEDATE, page by page, and leaves the user's own \\Deleted messages", async () => {
      const { store, rec } = c
      onHold = false
      rec.messages.length = 0
      const trash = await boxId(store, 'Trash')
      // INTERNALDATE years back: the age is the SAVEDATE, which every driver keeps
      for (const n of [10, 11, 12])
        await store.append(trash, [await input(store, message(n), [], Date.UTC(2020, 0, 1))], ORIGIN)
      await store.store(trash, uidSet([3]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      const yesterday = Date.now() - 86_400_000
      assert.deepEqual(await purgeOlder(store, trash, yesterday, { origin: ORIGIN, pageSize: 2 }), {
        messages: 0,
        bytes: 0,
      })
      const later = Date.now() + 60_000
      const dry = await purgeOlder(store, trash, later, { origin: ORIGIN, pageSize: 2, dryRun: true })
      assert.equal(dry.messages, 3)
      assert.equal(
        dry.bytes,
        [10, 11, 12].reduce((n, i) => n + Buffer.byteLength(message(i)), 0),
      )
      assert.deepEqual(await uids(store, trash), [1, 2, 3])

      const seen: number[][] = []
      const r = await purgeOlder(store, trash, later, {
        origin: ORIGIN,
        pageSize: 2,
        beforeExpunge: async (page) => void seen.push(page.map((m) => m.uid)),
      })
      assert.deepEqual(r, dry)
      assert.deepEqual(seen, [[1, 2], [3]])
      assert.deepEqual(await uids(store, trash), [])
      assert.deepEqual(rec.messages, [], 'an unheld account keeps no copies')
    })

    it('a purge stopped by beforeExpunge keeps that page', async () => {
      const { store } = c
      const junk = await boxId(store, 'Junk')
      for (const n of [20, 21, 22]) await store.append(junk, [await input(store, message(n))], ORIGIN)
      await store.store(junk, uidSet([3]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      let pages = 0
      await assert.rejects(
        purgeOlder(store, junk, Date.now() + 60_000, {
          origin: ORIGIN,
          pageSize: 1,
          beforeExpunge: async () => {
            if (++pages === 2) throw new Error('archive full')
          },
        }),
        /archive full/,
      )
      assert.deepEqual(await uids(store, junk), [2, 3], "the user's \\Deleted message 3 is not expunged with page 1")
    })
  })
}

/** Legal hold at the groupware service: deleting an object or a collection keeps the objects first. */
export function groupwareHoldTests(h: GroupwareHarness): void {
  describe(`${h.name} groupware: legal hold`, () => {
    it('keeps every version that writes racing through two services replace or remove', async () => {
      const inst = await h.open()
      let onHold = true
      const rec = recordingHold(() => onHold)
      // two workers: each its own service over the one store
      const services = [groupwareService(inst, { hold: rec.hold }), groupwareService(inst, { hold: rec.hold })]
      const stores = await Promise.all(services.map((s) => s.open(ALICE)))
      const [a, b] = stores as [GroupwareStore, GroupwareStore]
      try {
        const book = (await a.collectionByName('addressbook', 'default')) as Collection
        const version = (n: number, name = 'c.vcf') => card({ fn: `v${n}`, uid: name }, name)
        const text = (bytes: Uint8Array) => Buffer.from(bytes).toString()
        // each write its own actor, `w<n>` for the write of version n
        const writer = (n: number): GroupwareOrigin => ({ ...GW_ORIGIN, session: `w${n}` as SessionId })
        const put = (s: GroupwareStore, name: string, n: number, collection = book.id) =>
          s.put(collection, name, version(n, name).bytes, version(n, name).parsed, {
            precondition: { type: 'none' },
            contentType: 'text/vcard; charset=utf-8',
            origin: writer(n),
          })
        const live = async (collection = book.id, name = 'c.vcf') => {
          const out: string[] = []
          for await (const page of a.get(collection, [name], { data: true }))
            for (const o of page) out.push(text(o.data as Uint8Array))
          return out
        }
        /** The versions handed to the hold, once each: a racing write may hand one over again (`keepObjects`). */
        const kept = () => [...new Set(rec.objects.map((o) => `${o.collection}/${o.name}:${text(o.data)}`))]
        await put(a, 'c.vcf', 0)
        await Promise.all(Array.from({ length: 10 }, (_, i) => put(i % 2 ? b : a, 'c.vcf', i + 1)))
        const versions = kept().map((k) => k.slice(k.indexOf(':') + 1))
        assert.equal(versions.length, 10)
        assert.deepEqual(
          [...versions, ...(await live())].sort(),
          Array.from({ length: 11 }, (_, n) => text(version(n).bytes)).sort(),
          'every version is kept or live',
        )
        // each kept version is recorded once, by the write of the version that followed it
        const keptAt = new Map(rec.objects.map((o) => [o.modseq, Number(/FN:v(\d+)/.exec(text(o.data))?.[1])]))
        const n = (bytes: string) => Number(/FN:v(\d+)/.exec(bytes)?.[1])
        const chain = [...keptAt].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, v]) => v)
        chain.push(n((await live())[0] as string))
        assert.deepEqual(
          rec.removals
            .map((r) => [Number(keptAt.get(r.modseq)), r.origin.session])
            .sort(([x], [y]) => Number(x) - Number(y)),
          chain
            .slice(0, -1)
            .map((v, k) => [v, `w${chain[k + 1]}`])
            .sort(([x], [y]) => Number(x) - Number(y)),
          'each record names the writer that replaced that version, once',
        )

        rec.objects.length = 0
        rec.removals.length = 0
        await Promise.allSettled([
          a.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN),
          b.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN),
        ])
        assert.equal(kept().length, 1, 'two racing deletes keep the version once')
        assert.equal(rec.removals.length, 1, 'only the delete that removed it is recorded')

        rec.objects.length = 0
        const team = await a.createCollection({ kind: 'addressbook', name: 'team', displayName: 'Team' }, GW_ORIGIN)
        await put(a, 'x.vcf', 20, team.id)
        const [added] = await Promise.allSettled([put(b, 'y.vcf', 21, team.id), a.deleteCollection(team.id, GW_ORIGIN)])
        assert.deepEqual(
          kept().sort(),
          [
            `team/x.vcf:${text(version(20, 'x.vcf').bytes)}`,
            ...(added.status === 'fulfilled' ? [`team/y.vcf:${text(version(21, 'y.vcf').bytes)}`] : []),
          ],
          'a collection delete keeps what a racing write added to it',
        )

        rec.objects.length = 0
        const other = await a.createCollection({ kind: 'addressbook', name: 'other', displayName: 'Other' }, GW_ORIGIN)
        await put(a, 'm.vcf', 30)
        await put(a, 'm.vcf', 31, other.id)
        await Promise.all([
          b.move(other.id, 'm.vcf', book.id, 'm.vcf', {
            precondition: { type: 'none' },
            overwrite: true,
            origin: GW_ORIGIN,
          }),
          put(a, 'm.vcf', 32),
        ])
        assert.deepEqual(
          [...kept().map((k) => k.slice(k.indexOf(':') + 1)), ...(await live(book.id, 'm.vcf'))].sort(),
          [30, 31, 32].map((n) => text(version(n, 'm.vcf').bytes)).sort(),
          'an overwriting move and a racing write each keep what they replace',
        )

        onHold = false
        rec.objects.length = 0
        rec.removals.length = 0
        await Promise.all(Array.from({ length: 4 }, (_, i) => put(i % 2 ? b : a, 'c.vcf', i + 40)))
        assert.deepEqual([rec.objects, rec.removals], [[], []], 'without a hold nothing is kept')
        assert.equal((await live()).length, 1)
      } finally {
        for (const s of stores) await s.close()
        for (const s of services) await s.close()
        await inst.destroy()
      }
    })

    it('keeps deleted objects of a held account and refuses to delete the account', async () => {
      const inst = await h.open()
      let onHold = true
      const rec = recordingHold(() => onHold)
      const svc = groupwareService(inst, { hold: rec.hold })
      const store = await svc.open(ALICE)
      try {
        const calendar = (await store.collectionByName('calendar', 'default')) as Collection
        const book = (await store.collectionByName('addressbook', 'default')) as Collection
        const e = event({ uid: 'e1', summary: 'Board', start: Date.UTC(2026, 5, 1, 9) })
        await store.put(calendar.id, 'e1.ics', e.bytes, e.parsed, {
          precondition: { type: 'none' },
          contentType: 'text/calendar; charset=utf-8',
          origin: GW_ORIGIN,
        })
        await store.delete(calendar.id, 'e1.ics', { type: 'none' }, GW_ORIGIN)
        const team = await store.createCollection({ kind: 'addressbook', name: 'team', displayName: 'Team' }, GW_ORIGIN)
        for (const name of ['a.vcf', 'b.vcf']) {
          const v = card({ fn: name, uid: name }, name)
          await store.put(team.id, name, v.bytes, v.parsed, {
            precondition: { type: 'none' },
            contentType: 'text/vcard; charset=utf-8',
            origin: GW_ORIGIN,
          })
        }
        await store.deleteCollection(team.id, GW_ORIGIN)
        assert.deepEqual(
          rec.objects.map((o) => [
            o.kind,
            o.collection,
            o.name,
            Buffer.from(o.data).toString() === Buffer.from(e.bytes).toString(),
          ]),
          [
            ['calendar', calendar.name, 'e1.ics', true],
            ['addressbook', 'team', 'a.vcf', false],
            ['addressbook', 'team', 'b.vcf', false],
          ],
        )
        assert.equal(rec.objects[0]?.contentType, 'text/calendar; charset=utf-8')
        await assert.rejects(
          svc.deleteAccount(ALICE),
          (err) => err instanceof GroupwareError && err.code === 'GW_FORBIDDEN',
        )
        rec.failWith(new Error('archive down'))
        const v = card({ fn: 'c', uid: 'c' }, 'c.vcf')
        await store.put(book.id, 'c.vcf', v.bytes, v.parsed, {
          precondition: { type: 'none' },
          contentType: 'text/vcard; charset=utf-8',
          origin: GW_ORIGIN,
        })
        await assert.rejects(store.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN), /archive down/)
        onHold = false
        await store.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN)
        assert.equal(rec.objects.length, 3)
      } finally {
        await store.close()
        await svc.close()
        await inst.destroy()
      }
    })
  })
}
