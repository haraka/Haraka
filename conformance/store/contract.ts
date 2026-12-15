import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, Modseq } from 'haraka/core'
import {
  type AccountStore,
  type ChangeBeacon,
  type StoreService,
  StoreError,
  uidRange,
  uidSet,
} from 'haraka-suite/store'
import {
  ALICE,
  boxId,
  collect,
  input,
  message,
  ORIGIN,
  putBlob,
  readAll,
  type StoreHarness,
  type StoreInstance,
  service,
} from './kit.ts'

const code = (c: string) => (err: unknown) => err instanceof StoreError && err.code === c

interface Ctx {
  inst: StoreInstance
  svc: StoreService
  store: AccountStore
  inbox: MailboxId
  archive: MailboxId
}

async function fresh(h: StoreHarness, pageSize?: number): Promise<Ctx> {
  const inst = await h.open(pageSize ? { pageSize } : {})
  const svc = service(inst, pageSize ? { pageSize } : {})
  await svc.ensureAccount(ALICE)
  const store = await svc.open(ALICE)
  return { inst, svc, store, inbox: await boxId(store, 'INBOX'), archive: await boxId(store, 'Archive') }
}

async function done(c: Ctx) {
  await c.store.close()
  await c.svc.close()
  await c.inst.destroy()
}

async function append(c: Ctx, mailbox: MailboxId, n: number | string, flags: string[] = [], extra = {}) {
  return c.store.append(mailbox, [await input(c.store, message(n, extra), flags)], ORIGIN)
}

/** The driver contract (08 §6.1), scenario by scenario, through `AccountStore`. Every driver passes it unchanged. */
export function contractTests(h: StoreHarness): void {
  describe(`${h.name}: accounts`, () => {
    it('creates accounts with subscribed default mailboxes, refuses duplicates and unknown accounts', async () => {
      const inst = await h.open()
      try {
        const svc = service(inst)
        await svc.ensureAccount(ALICE)
        await svc.ensureAccount(ALICE)
        await assert.rejects(
          inst.driver.createAccount(ALICE, { mailboxes: [{ name: 'INBOX', specialUse: [] }] }),
          code('STORE_EXISTS'),
        )
        await assert.rejects(inst.driver.open('nobody' as AccountId), code('STORE_NO_MAILBOX'))
        await svc.ensureAccount('bob' as AccountId)
        assert.deepEqual((await collect(inst.driver.accounts())).toSorted(), ['alice', 'bob'])
        const store = await svc.open(ALICE)
        const boxes = await store.mailboxes()
        assert.deepEqual(
          boxes.map((m) => m.name),
          ['Archive', 'Drafts', 'INBOX', 'Junk', 'Sent', 'Trash'],
        )
        assert.ok(boxes.every((m) => m.subscribed && m.selectable && m.delimiter === '/' && m.parent === null))
        assert.deepEqual(boxes.find((m) => m.name === 'Junk')?.specialUse, ['\\Junk'])
        assert.equal(new Set(boxes.map((m) => m.uidValidity)).size, boxes.length)
        assert.deepEqual(await store.subscriptions(), ['Archive', 'Drafts', 'INBOX', 'Junk', 'Sent', 'Trash'])
        await store.close()
        await svc.deleteAccount('bob' as AccountId)
        assert.deepEqual(await collect(inst.driver.accounts()), ['alice'])
        assert.deepEqual(await inst.driver.migrate(), { from: h.schemaVersion ?? 1, to: h.schemaVersion ?? 1 })
      } finally {
        await inst.destroy()
      }
    })
  })

  describe(`${h.name}: messages`, () => {
    let c: Ctx
    before(async () => {
      c = await fresh(h)
    })
    after(() => done(c))

    it('APPEND allocates increasing UIDs and one MODSEQ per call, and counts the mailbox', async () => {
      const before = await c.store.status(c.inbox)
      assert.equal(before.uidNext, 1)
      assert.equal(before.messages, 0)
      const one = await append(c, c.inbox, 1, ['\\Seen', 'Work'])
      assert.deepEqual(one.uids, [1])
      assert.equal(one.uidValidity, before.uidValidity)
      assert.ok(one.modseq > before.highestModseq)
      const multi = await c.store.append(
        c.inbox,
        [await input(c.store, message(2)), await input(c.store, message(3), ['\\Deleted'])],
        ORIGIN,
      )
      assert.deepEqual(multi.uids, [2, 3])
      assert.ok(multi.modseq > one.modseq)
      const s = await c.store.status(c.inbox)
      assert.equal(s.uidNext, 4)
      assert.equal(s.messages, 3)
      assert.equal(s.unseen, 2)
      assert.equal(s.firstUnseen, 2)
      assert.equal(s.deleted, 1)
      assert.equal(s.highestModseq, multi.modseq)
      assert.deepEqual(s.keywords, ['Work'])
      assert.equal(s.appendLimit, null)
      assert.ok(s.size > 0)
      assert.deepEqual([...(await c.store.select(c.inbox, {})).uids], [1, 2, 3])
    })

    it('stores flags in normal form and returns only the requested fields', async () => {
      const r = await append(c, c.archive, 'f', ['work', '\\recent', '\\flagged', 'WORK', '\\SEEN'])
      const [m] = await collect(c.store.fetchMeta(c.archive, uidSet(r.uids), ['flags', 'modseq', 'size', 'ids'], {}))
      assert.deepEqual(m?.flags, ['\\Seen', '\\Flagged', 'work'])
      assert.equal(m?.modseq, r.modseq)
      assert.equal(m?.internalDate, undefined)
      assert.match(String(m?.emailId), /\S/)
      assert.match(String(m?.threadId), /\S/)
      const [full] = await collect(
        c.store.fetchMeta(
          c.archive,
          uidSet(r.uids),
          ['internalDate', 'saveDate', 'blob', 'envelope', 'bodyStructure', 'preview', 'sort', 'thread', 'index'],
          {},
        ),
      )
      assert.equal(full?.internalDate, Date.UTC(2026, 2, 2, 10))
      assert.equal(typeof full?.saveDate, 'number')
      assert.equal(full?.envelope?.subject, 'message f')
      assert.equal(full?.bodyStructure?.kind, 'single')
      assert.equal(full?.preview, 'body f')
      assert.equal(full?.sort?.subject, 'message f')
      assert.equal(full?.thread?.messageId, '<mf@example.com>')
      assert.equal(full?.index?.blob, full?.blob)
      const bytes = await readAll(await c.store.openPart({ blob: full?.blob as never, start: 0, end: 4 }))
      assert.equal(bytes.toString(), 'From')
    })

    it('refuses invalid input and leaves no partial state', async () => {
      const s = await c.store.status(c.inbox)
      const d = await c.inst.driver.open(ALICE)
      const highest = await d.highestModseq()
      const ok = await input(c.store, message('ok'))
      await assert.rejects(
        c.store.append(c.inbox, [ok, await input(c.store, message('bad'), ['bad flag'])], ORIGIN),
        code('STORE_CANNOT'),
      )
      await assert.rejects(c.store.append(c.inbox, [{ ...ok, internalDate: Number.NaN }], ORIGIN), code('STORE_CANNOT'))
      await assert.rejects(c.store.append('999999' as MailboxId, [ok], ORIGIN), code('STORE_NO_MAILBOX'))
      await assert.rejects(
        c.store.append(c.inbox, [{ ...ok, blob: { id: 'ab'.repeat(32) as never, size: 1, created: true } }], ORIGIN),
        code('BLOB_NOT_FOUND'),
      )
      await assert.rejects(c.store.status('999999' as MailboxId), code('STORE_NO_MAILBOX'))
      assert.deepEqual(await c.store.status(c.inbox), s)
      assert.equal(await d.highestModseq(), highest)
      await d.close()
    })

    it('STORE adds, removes and replaces, honours UNCHANGEDSINCE, and skips no-ops', async () => {
      const add = await c.store.store(c.inbox, uidRange(1, 3), { op: 'add', flags: ['\\Flagged'] }, null, ORIGIN)
      assert.deepEqual(add.modified, uidRange(1, 3))
      assert.deepEqual(add.failed.ranges, [])
      const again = await c.store.store(c.inbox, uidRange(1, 3), { op: 'add', flags: ['\\flagged'] }, null, ORIGIN)
      assert.deepEqual(again.modified.ranges, [])
      const metas = await collect(c.store.fetchMeta(c.inbox, uidRange(1, 3), ['modseq', 'flags'], {}))
      const m1 = metas[0]?.modseq as Modseq
      assert.ok(metas.every((m) => m.modseq === m1))
      await c.store.store(c.inbox, uidSet([2]), { op: 'remove', flags: ['\\Flagged'] }, null, ORIGIN)
      const cond = await c.store.store(c.inbox, uidRange(1, 3), { op: 'replace', flags: ['$Done'] }, m1, ORIGIN)
      assert.deepEqual(cond.failed, uidSet([2]))
      assert.deepEqual(cond.modified, uidSet([1, 3]))
      await c.store.store(c.inbox, uidSet([2]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      const after = await collect(c.store.fetchMeta(c.inbox, uidRange(1, 3), ['flags'], {}))
      assert.deepEqual(
        after.map((m) => m.flags),
        [['$Done'], ['\\Deleted'], ['$Done']],
      )
      const missing = await c.store.store(c.inbox, uidSet([77]), { op: 'add', flags: ['x'] }, null, ORIGIN)
      assert.deepEqual([missing.modified.ranges, missing.failed.ranges], [[], []])
      await assert.rejects(
        c.store.store(c.inbox, uidSet([1]), { op: 'add', flags: ['\\Bogus'] }, null, ORIGIN),
        code('STORE_CANNOT'),
      )
    })

    it('CHANGEDSINCE and QRESYNC read what changed after a MODSEQ', async () => {
      const s = await c.store.status(c.inbox)
      await c.store.store(c.inbox, uidSet([1]), { op: 'add', flags: ['\\Answered'] }, null, ORIGIN)
      const changed = await collect(
        c.store.fetchMeta(c.inbox, uidRange(1, 100), ['flags'], { changedSince: s.highestModseq }),
      )
      assert.deepEqual(
        changed.map((m) => m.uid),
        [1],
      )
      const sel = await c.store.select(c.inbox, { qresync: { uidValidity: s.uidValidity, modseq: s.highestModseq } })
      assert.deepEqual(sel.vanished?.ranges, [])
      assert.deepEqual(
        (await collect(sel.changed as AsyncIterable<readonly { uid: number }[]>)).map((m) => m.uid),
        [1],
      )
      const other = await c.store.select(c.inbox, { qresync: { uidValidity: s.uidValidity + 1, modseq: 1n } })
      assert.equal(other.vanished, undefined)
    })

    it('EXPUNGE removes only \\Deleted messages, records tombstones and updates quota', async () => {
      const q0 = (await c.store.quota())[0]?.resources.get('MESSAGE')?.usage as number
      const s = await c.store.status(c.inbox)
      const none = await c.store.expunge(c.inbox, uidSet([1]), ORIGIN)
      assert.deepEqual([none.expunged.ranges, none.modseq], [[], null])
      const r = await c.store.expunge(c.inbox, null, ORIGIN)
      assert.deepEqual(r.expunged, uidSet([2]))
      assert.ok((r.modseq as Modseq) > s.highestModseq)
      assert.deepEqual([...(await c.store.select(c.inbox, {})).uids], [1, 3])
      const sel = await c.store.select(c.inbox, { qresync: { uidValidity: s.uidValidity, modseq: s.highestModseq } })
      assert.deepEqual(sel.vanished, uidSet([2]))
      const within = await c.store.select(c.inbox, {
        qresync: { uidValidity: s.uidValidity, modseq: s.highestModseq, knownUids: uidSet([1, 3]) },
      })
      assert.deepEqual(within.vanished?.ranges, [])
      assert.equal((await c.store.quota())[0]?.resources.get('MESSAGE')?.usage, q0 - 1)
      assert.equal((await c.store.status(c.inbox)).highestModseq, r.modseq)
    })

    it('COPY and MOVE keep EMAILID, map UIDs, and a MOVE is one commit', async () => {
      const ids = await c.store.emailIds(c.inbox, uidRange(1, 10))
      const copy = await c.store.copy(c.inbox, uidRange(1, 10), c.archive, false, ORIGIN)
      const dst = await c.store.status(c.archive)
      assert.equal(copy.uidValidity, dst.uidValidity)
      assert.deepEqual(
        copy.mapping.map(([s]) => s),
        [1, 3],
      )
      const copied = await c.store.emailIds(c.archive, uidSet(copy.mapping.map(([, d]) => d)))
      assert.deepEqual([...copied.values()], [...ids.values()])
      const [meta] = await collect(
        c.store.fetchMeta(c.archive, uidSet([copy.mapping[0]?.[1] as number]), ['flags', 'modseq'], {}),
      )
      assert.deepEqual(meta?.flags, ['\\Answered', '$Done'])
      assert.equal(meta?.modseq, copy.modseq)
      const move = await c.store.copy(c.inbox, uidSet([3]), c.archive, true, ORIGIN)
      assert.deepEqual([...(await c.store.select(c.inbox, {})).uids], [1])
      assert.equal((await c.store.status(c.inbox)).highestModseq, move.modseq)
      assert.equal((await c.store.status(c.archive)).highestModseq, move.modseq)
      const log = await c.store.changesSince(copy.modseq, 100)
      assert.ok(log.status === 'ok')
      assert.deepEqual(log.changes.map((x) => [x.type, x.modseq]).toSorted(), [
        ['append', move.modseq],
        ['expunge', move.modseq],
      ])
      const empty = await c.store.copy(c.inbox, uidSet([99]), c.archive, true, ORIGIN)
      assert.deepEqual(empty.mapping, [])
      const self = await c.store.copy(c.inbox, uidSet([1]), c.inbox, true, ORIGIN)
      assert.deepEqual(self.mapping, [[1, 4]])
      assert.deepEqual([...(await c.store.select(c.inbox, {})).uids], [4])
      await assert.rejects(
        c.store.copy(c.inbox, uidSet([4]), 'nope' as MailboxId, false, ORIGIN),
        code('STORE_NO_MAILBOX'),
      )
    })

    it('REPLACE appends and expunges the old UID in one commit', async () => {
      const r = await c.store.replace(c.inbox, 4, await input(c.store, message('r'), ['\\Draft']), ORIGIN)
      assert.equal(r.uid, 5)
      assert.deepEqual([...(await c.store.select(c.inbox, {})).uids], [5])
      const log = await c.store.changesSince(r.modseq - 1n, 100)
      assert.ok(log.status === 'ok')
      assert.deepEqual(log.changes.map((x) => x.type).toSorted(), ['append', 'expunge'])
      await assert.rejects(
        c.store.replace(c.inbox, 4, await input(c.store, message('r2')), ORIGIN),
        code('STORE_NO_MESSAGE'),
      )
    })

    it('resolves IMAP sections to blob ranges and decodes on request', async () => {
      const s = await c.store.status(c.inbox)
      const ref = { mailbox: c.inbox, uidValidity: s.uidValidity, uid: 5 }
      const whole = await c.store.resolvePart({ ...ref, section: '' })
      const text = await readAll(await c.store.openPart(whole))
      assert.match(text.toString(), /^From: .*body r\r\n$/s)
      const header = await c.store.resolvePart({ ...ref, section: 'HEADER' })
      assert.match((await readAll(await c.store.openPart(header))).toString(), /\r\n\r\n$/)
      const body = await c.store.resolvePart({ ...ref, section: '1', partial: { offset: 2, length: 3 } })
      assert.equal((await readAll(await c.store.openPart({ ...body, decode: true }))).toString(), 'dy ')
      await assert.rejects(
        c.store.resolvePart({ ...ref, uidValidity: s.uidValidity + 1, section: '' }),
        code('STORE_UIDVALIDITY'),
      )
      await assert.rejects(c.store.resolvePart({ ...ref, uid: 4, section: '' }), code('STORE_NO_MESSAGE'))
    })

    it('a large STORE commits in pages, each with its own MODSEQ', async () => {
      const p = await fresh(h, 2)
      try {
        await p.store.append(p.inbox, await Promise.all([1, 2, 3, 4, 5].map((n) => input(p.store, message(n)))), ORIGIN)
        const r = await p.store.store(p.inbox, uidRange(1, 5), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
        assert.deepEqual(r.modified, uidRange(1, 5))
        const modseqs = new Set(
          (await collect(p.store.fetchMeta(p.inbox, uidRange(1, 5), ['modseq'], {}))).map((m) => m.modseq),
        )
        assert.equal(modseqs.size, 3)
        assert.equal((await collect(p.store.fetchMeta(p.inbox, uidRange(1, 5), ['flags'], {}))).length, 5)
        const log = await p.store.changesSince(0n, 3)
        assert.ok(log.status === 'ok' && log.more)
      } finally {
        await done(p)
      }
    })
  })

  describe(`${h.name}: mailboxes`, () => {
    let c: Ctx
    before(async () => {
      c = await fresh(h)
    })
    after(() => done(c))

    it('CREATE makes missing parents, refuses duplicates and bad names', async () => {
      const mb = await c.store.createMailbox('Projects/2026/Q1', { specialUse: ['\\Archive'] }, ORIGIN)
      assert.equal(mb.name, 'Projects/2026/Q1')
      assert.deepEqual(mb.specialUse, ['\\Archive'])
      assert.equal(mb.subscribed, false)
      const all = await c.store.mailboxes()
      const parent = all.find((m) => m.name === 'Projects/2026')
      assert.equal(mb.parent, parent?.id)
      assert.equal(parent?.parent, all.find((m) => m.name === 'Projects')?.id)
      await assert.rejects(c.store.createMailbox('Projects', {}, ORIGIN), code('STORE_EXISTS'))
      await assert.rejects(c.store.createMailbox('inbox', {}, ORIGIN), code('STORE_EXISTS'))
      for (const bad of ['', 'a//b', '/a', 'a/', 'a*', 'b%', 'c\u0001'])
        await assert.rejects(c.store.createMailbox(bad, {}, ORIGIN), code('STORE_CANNOT'), bad)
      await assert.rejects(c.store.createMailbox('x'.repeat(1100), {}, ORIGIN), code('STORE_LIMIT'))
      assert.equal((await c.store.createMailbox('inbox/sub', {}, ORIGIN)).name, 'INBOX/sub')
    })

    it('RENAME moves the subtree and keeps ids and UIDVALIDITY; refuses existing targets and self-nesting', async () => {
      const before = await c.store.mailboxes()
      const p = before.find((m) => m.name === 'Projects')
      const q1 = before.find((m) => m.name === 'Projects/2026/Q1')
      const r = await c.store.renameMailbox(p?.id as MailboxId, 'Work/Old', ORIGIN)
      assert.equal(r.id, p?.id)
      assert.equal(r.uidValidity, p?.uidValidity)
      const after = await c.store.mailboxes()
      assert.equal(after.find((m) => m.id === q1?.id)?.name, 'Work/Old/2026/Q1')
      assert.ok(after.some((m) => m.name === 'Work'))
      await assert.rejects(c.store.renameMailbox(r.id, 'Sent', ORIGIN), code('STORE_EXISTS'))
      await assert.rejects(c.store.renameMailbox(r.id, 'Work/Old/inner', ORIGIN), code('STORE_CANNOT'))
      await assert.rejects(c.store.renameMailbox('nope' as MailboxId, 'x', ORIGIN), code('STORE_NO_MAILBOX'))
    })

    it('RENAME INBOX moves its messages to a new mailbox and leaves INBOX empty', async () => {
      await append(c, c.inbox, 1)
      await append(c, c.inbox, 2)
      const r = await c.store.renameMailbox(c.inbox, 'Old Inbox', ORIGIN)
      assert.notEqual(r.id, c.inbox)
      assert.equal((await c.store.status(r.id)).messages, 2)
      assert.equal((await c.store.status(c.inbox)).messages, 0)
      assert.ok((await c.store.mailboxes()).some((m) => m.name === 'INBOX/sub'))
    })

    it('DELETE refuses INBOX and parents, removes messages, and never reuses a UIDVALIDITY', async () => {
      await assert.rejects(c.store.deleteMailbox(c.inbox, ORIGIN), code('STORE_CANNOT'))
      const work = await boxId(c.store, 'Work')
      await assert.rejects(c.store.deleteMailbox(work, ORIGIN), code('STORE_CANNOT'))
      const old = await boxId(c.store, 'Old Inbox')
      const q0 = (await c.store.quota())[0]?.resources.get('STORAGE')?.usage as number
      const validity = (await c.store.status(old)).uidValidity
      await c.store.deleteMailbox(old, ORIGIN)
      assert.ok(((await c.store.quota())[0]?.resources.get('STORAGE')?.usage as number) < q0)
      await assert.rejects(c.store.status(old), code('STORE_NO_MAILBOX'))
      const again = await c.store.createMailbox('Old Inbox', {}, ORIGIN)
      assert.ok(again.uidValidity > validity)
      const validities = (await c.store.mailboxes()).map((m) => m.uidValidity)
      assert.equal(new Set(validities).size, validities.length)
    })

    it('subscriptions are by name and survive the mailbox', async () => {
      await c.store.subscribe('Work', true, undefined)
      await c.store.subscribe('Ghost', true)
      await c.store.subscribe('Sent', false)
      await c.store.subscribe('Sent', false)
      const subs = await c.store.subscriptions()
      assert.ok(subs.includes('Work') && subs.includes('Ghost') && !subs.includes('Sent'))
      assert.equal((await c.store.mailboxes()).find((m) => m.name === 'Work')?.subscribed, true)
      await assert.rejects(c.store.subscribe('a//b', true), code('STORE_CANNOT'))
    })

    it('ACL entries set, replace and delete; METADATA by depth; MYRIGHTS for the owner', async () => {
      await c.store.setAcl(c.inbox, { identifier: 'bob', rights: 'rlrs' })
      await c.store.setAcl(c.inbox, { identifier: 'carol', rights: 'l' })
      await c.store.setAcl(c.inbox, { identifier: 'carol', rights: null })
      assert.deepEqual(await c.store.getAcl(c.inbox), [{ identifier: 'bob', rights: 'lrs' }])
      assert.match(await c.store.myRights(c.inbox), /^[a-z]+$/)
      await assert.rejects(c.store.myRights('nope' as MailboxId), code('STORE_NO_MAILBOX'))
      await assert.rejects(c.store.getAcl('nope' as MailboxId), code('STORE_NO_MAILBOX'))
      const v = (s: string) => Buffer.from(s)
      await c.store.setMetadata(c.inbox, [
        { name: '/private/Comment', value: v('hi') },
        { name: '/private/vendor/x', value: v('1') },
        { name: '/private/vendor/x/y', value: v('22') },
      ])
      await c.store.setMetadata(null, [{ name: '/shared/admin', value: v('root@example.com') }])
      const names = async (depth: 0 | 1 | 'infinity', maxSize?: number) =>
        (await c.store.getMetadata(c.inbox, ['/private/vendor'], { depth, ...(maxSize ? { maxSize } : {}) })).map(
          (e) => e.name,
        )
      assert.deepEqual(await names(0), [])
      assert.deepEqual(await names(1), ['/private/vendor/x'])
      assert.deepEqual(await names('infinity'), ['/private/vendor/x', '/private/vendor/x/y'])
      assert.deepEqual(await names('infinity', 1), ['/private/vendor/x'])
      const [comment] = await c.store.getMetadata(c.inbox, ['/PRIVATE/comment'], { depth: 0 })
      assert.equal(Buffer.from(comment?.value as Uint8Array).toString(), 'hi')
      await c.store.setMetadata(c.inbox, [{ name: '/private/comment', value: null }])
      assert.deepEqual(await c.store.getMetadata(c.inbox, ['/private/comment'], { depth: 0 }), [])
      assert.equal((await c.store.getMetadata(null, ['/shared/admin'], { depth: 0 })).length, 1)
      await c.store.setMetadata(null, [{ name: '/shared/admin', value: null }])
      assert.deepEqual(await c.store.getMetadata(null, ['/shared/admin'], { depth: 0 }), [])
      await assert.rejects(c.store.setMetadata(c.inbox, [{ name: '/other/x', value: null }]), code('STORE_CANNOT'))
      await assert.rejects(
        c.store.getMetadata('nope' as MailboxId, ['/private/x'], { depth: 0 }),
        code('STORE_NO_MAILBOX'),
      )
    })
  })

  describe(`${h.name}: change log`, () => {
    it('explains every change in MODSEQ order, pages on commit boundaries, and expires after a trim', async () => {
      const c = await fresh(h)
      try {
        const start = await c.store.changesSince(0n, 1000)
        assert.ok(start.status === 'ok')
        assert.deepEqual([...new Set(start.changes.map((x) => x.type))].toSorted(), [
          'mailbox-create',
          'mailbox-update',
        ])
        const m0 = start.highest
        const a = await c.store.append(
          c.inbox,
          [await input(c.store, message(1)), await input(c.store, message(2))],
          ORIGIN,
        )
        await c.store.store(c.inbox, uidRange(1, 2), { op: 'replace', flags: ['\\Seen'] }, null, ORIGIN)
        await c.store.store(c.inbox, uidSet([1]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
        await c.store.expunge(c.inbox, null, ORIGIN)
        const mb = await c.store.createMailbox('X', {}, ORIGIN)
        await c.store.renameMailbox(mb.id, 'Y', ORIGIN)
        await c.store.setAcl(mb.id, { identifier: 'bob', rights: 'l' })
        await c.store.setMetadata(mb.id, [{ name: '/private/a', value: Buffer.from('1') }])
        await c.store.subscribe('Y', true)
        await c.store.deleteMailbox(mb.id, ORIGIN)
        const all = await c.store.changesSince(m0, 1000)
        assert.ok(all.status === 'ok' && !all.more)
        assert.deepEqual(
          all.changes.map((x) => x.type),
          [
            'append',
            'append',
            'flags',
            'flags',
            'expunge',
            'mailbox-create',
            'mailbox-rename',
            'acl',
            'metadata',
            'mailbox-update',
            'mailbox-delete',
          ],
        )
        const first = all.changes[0]
        assert.ok(first?.type === 'append' && first.uid === 1 && first.modseq === a.modseq && first.mailbox === c.inbox)
        const flags = all.changes[2]
        assert.ok(flags?.type === 'flags')
        assert.deepEqual([flags.uids, flags.flags], [uidRange(1, 2), ['\\Seen']])
        const rename = all.changes[6]
        assert.ok(rename?.type === 'mailbox-rename' && rename.from === 'X' && rename.to === 'Y')
        for (let i = 1; i < all.changes.length; i++)
          assert.ok((all.changes[i]?.modseq as Modseq) >= (all.changes[i - 1]?.modseq as Modseq))
        assert.equal(all.highest, await c.inst.driver.open(ALICE).then((d) => d.highestModseq()))
        // limit 1 inside a two-entry commit returns the whole commit
        const page = await c.store.changesSince(m0, 1)
        assert.ok(page.status === 'ok' && page.more && page.changes.length === 2 && page.highest === a.modseq)
        const next = await c.store.changesSince(page.highest, 2)
        assert.ok(next.status === 'ok' && next.more && next.changes.length === 2)
        const d = await c.inst.driver.open(ALICE)
        assert.equal(await d.trimTombstones(a.modseq + 1n), start.changes.length + 2)
        assert.equal(await d.trimTombstones(a.modseq), 0)
        const expired = await c.store.changesSince(m0, 10)
        assert.deepEqual(expired, { status: 'expired', oldest: a.modseq, highest: all.highest })
        assert.equal((await c.store.changesSince(a.modseq, 100)).status, 'ok')
        const vanished = await d.vanished(c.inbox, 0n)
        assert.deepEqual(vanished, uidSet([1]))
        assert.ok((await d.trimTombstones(all.highest + 100n)) > 0)
        assert.equal((await c.store.changesSince(all.highest, 10)).status, 'ok')
        await d.close()
      } finally {
        await done(c)
      }
    })

    it('marks an append by the delivery step delivered; client appends, copies and REPLACE are not', async () => {
      const c = await fresh(h)
      try {
        const deliver = { protocol: 'deliver', session: null } as const
        const m0 = (await c.store.changesSince(0n, 1000)).highest
        await c.store.append(c.inbox, [await input(c.store, message(1))], deliver)
        await append(c, c.inbox, 2)
        await c.store.copy(c.inbox, uidSet([1]), c.archive, false, ORIGIN)
        await c.store.replace(c.inbox, 2, await input(c.store, message(3)), ORIGIN)
        const raw = new TextEncoder().encode(message(4))
        await c.store.appendRaw?.(c.inbox, [{ raw, flags: [], internalDate: Date.now() }], deliver)
        await c.store.appendRaw?.(c.inbox, [{ raw, flags: [], internalDate: Date.now() }], ORIGIN)
        const all = await c.store.changesSince(m0, 1000)
        assert.ok(all.status === 'ok')
        const appends = all.changes.flatMap((x) => (x.type === 'append' ? [x.delivered === true] : []))
        assert.deepEqual(
          appends,
          c.store.appendRaw ? [true, false, false, false, true, false] : [true, false, false, false],
        )
      } finally {
        await done(c)
      }
    })

    it('publishes a beacon after every commit and fires the store events', async () => {
      const inst = await h.open()
      const events: string[] = []
      const svc = service(inst, { onEvent: (e) => events.push(e.hook) })
      try {
        await svc.ensureAccount(ALICE)
        const store = await svc.open(ALICE)
        const inbox = await boxId(store, 'INBOX')
        const junk = await boxId(store, 'Junk')
        const beacons: ChangeBeacon[] = []
        const ac = new AbortController()
        store.watch({ type: 'account' }, (b) => beacons.push(b), ac.signal)
        const a = await store.append(inbox, [await input(store, message(1))], ORIGIN)
        await store.store(inbox, uidSet([1]), { op: 'add', flags: ['x'] }, null, ORIGIN)
        await store.copy(inbox, uidSet([1]), junk, false, ORIGIN)
        await store.copy(junk, uidSet([1]), inbox, true, ORIGIN)
        await store.replace(inbox, 2, await input(store, message(2)), ORIGIN)
        await store.store(inbox, uidSet([1]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
        await store.expunge(inbox, null, ORIGIN)
        const mb = await store.createMailbox('T', {}, ORIGIN)
        await store.renameMailbox(mb.id, 'U', ORIGIN)
        await store.deleteMailbox(mb.id, ORIGIN)
        await new Promise((r) => setImmediate(r))
        assert.equal(beacons[0]?.modseq, a.modseq)
        assert.deepEqual(beacons[0]?.types, ['append'])
        assert.ok(beacons.every((b) => b.account === ALICE))
        assert.deepEqual(events, [
          'message_appended',
          'flags_changed',
          'message_appended',
          'message_moved',
          'message_expunged',
          'message_appended',
          'flags_changed',
          'message_expunged',
          'mailbox_changed',
          'mailbox_changed',
          'mailbox_changed',
        ])
        ac.abort()
        const n = beacons.length
        await store.subscribe('U', true)
        await new Promise((r) => setImmediate(r))
        assert.equal(beacons.length, n)
        await store.close()
      } finally {
        await svc.close()
        await inst.destroy()
      }
    })
  })

  describe(`${h.name}: search, sort, thread`, () => {
    let c: Ctx
    before(async () => {
      c = await fresh(h)
      const day = (d: number) => Date.UTC(2026, 0, d, 12)
      const add = async (n: number, extra: Record<string, string>, flags: string[], date: number, body?: string) =>
        c.store.append(
          c.inbox,
          [{ ...(await input(c.store, message(n, extra, body), flags)), internalDate: date }],
          ORIGIN,
        )
      await add(
        1,
        { Subject: 'Lunch', From: 'Zed <zed@example.com>', Date: 'Sat, 03 Jan 2026 09:00:00 +0000' },
        ['\\Seen'],
        day(5),
        'pizza please\r\n',
      )
      await add(
        2,
        {
          Subject: 'Re: Lunch',
          'In-Reply-To': '<m1@example.com>',
          References: '<m1@example.com>',
          From: 'amy <amy@example.com>',
          Date: 'Sun, 04 Jan 2026 09:00:00 +0000',
        },
        ['\\Flagged'],
        day(6),
      )
      await add(
        3,
        {
          Subject: 'Invoice',
          From: 'Bob <bob@example.org>',
          Cc: 'carol@example.com',
          Date: 'Fri, 02 Jan 2026 09:00:00 +0000',
        },
        [],
        day(7),
        `${'x'.repeat(2000)}\r\n`,
      )
      await add(
        4,
        {
          Subject: 'Re: Re: lunch',
          References: '<m1@example.com> <m2@example.com>',
          Date: 'Mon, 05 Jan 2026 09:00:00 +0000',
        },
        ['$Work'],
        day(8),
      )
    })
    after(() => done(c))

    const q = (query: Parameters<AccountStore['search']>[1]) => c.store.search(c.inbox, query)

    it('evaluates every key, nested and/or/not', async () => {
      assert.deepEqual(await q({ key: 'all' }), uidRange(1, 4))
      assert.deepEqual(await q({ key: 'uid', set: uidSet([2, 4, 9]) }), uidSet([2, 4]))
      assert.deepEqual(await q({ key: 'flag', flag: '\\seen', present: false }), uidSet([2, 3, 4]))
      assert.deepEqual(await q({ key: 'size', larger: 1000 }), uidSet([3]))
      assert.deepEqual(await q({ key: 'size', smaller: 1000 }), uidSet([1, 2, 4]))
      const date = (field: 'internalDate' | 'sentDate' | 'saveDate', cmp: 'before' | 'on' | 'since', d: string) =>
        q({ key: 'date', field, cmp, day: d, tzOffsetMinutes: 0 })
      assert.deepEqual(await date('internalDate', 'on', '2026-01-06'), uidSet([2]))
      assert.deepEqual(await date('internalDate', 'before', '2026-01-07'), uidSet([1, 2]))
      assert.deepEqual(await date('internalDate', 'since', '2026-01-07'), uidSet([3, 4]))
      assert.deepEqual(await date('sentDate', 'before', '2026-01-03'), uidSet([3]))
      assert.deepEqual(await date('saveDate', 'before', '2000-01-01'), uidSet([]))
      assert.deepEqual(
        await q({ key: 'date', field: 'internalDate', cmp: 'on', day: '2026-01-05', tzOffsetMinutes: 720 }),
        uidSet([]),
      )
      assert.deepEqual(await q({ key: 'age', cmp: 'older', seconds: 1 }), uidRange(1, 4))
      assert.deepEqual(await q({ key: 'age', cmp: 'younger', seconds: 1 }), uidSet([]))
      assert.deepEqual(await q({ key: 'text', field: 'subject', value: 'LUNCH' }), uidSet([1, 2, 4]))
      assert.deepEqual(await q({ key: 'text', field: 'from', value: 'example.org' }), uidSet([3]))
      assert.deepEqual(await q({ key: 'text', field: 'cc', value: 'carol' }), uidSet([3]))
      assert.deepEqual(await q({ key: 'text', field: 'to', value: 'alice' }), uidRange(1, 4))
      assert.deepEqual(await q({ key: 'text', field: 'bcc', value: 'x' }), uidSet([]))
      assert.deepEqual(await q({ key: 'text', field: 'body', value: 'PIZZA' }), uidSet([1]))
      assert.deepEqual(await q({ key: 'text', field: 'text', value: 'pizza' }), uidSet([1]))
      assert.deepEqual(await q({ key: 'text', field: 'text', value: 'invoice' }), uidSet([3]))
      assert.deepEqual(await q({ key: 'header', name: 'in-reply-to', value: '' }), uidSet([2]))
      assert.deepEqual(await q({ key: 'header', name: 'REFERENCES', value: 'm2@' }), uidSet([4]))
      assert.deepEqual(await q({ op: 'not', of: { key: 'flag', flag: '\\Flagged', present: true } }), uidSet([1, 3, 4]))
      assert.deepEqual(
        await q({
          op: 'or',
          of: [
            { key: 'uid', set: uidSet([1]) },
            { key: 'size', larger: 1000 },
          ],
        }),
        uidSet([1, 3]),
      )
      assert.deepEqual(
        await q({
          op: 'and',
          of: [
            { key: 'text', field: 'subject', value: 'lunch' },
            { key: 'flag', flag: '$work', present: true },
          ],
        }),
        uidSet([4]),
      )
      const [m] = await collect(c.store.fetchMeta(c.inbox, uidSet([3]), ['ids', 'modseq'], {}))
      assert.deepEqual(await q({ key: 'emailId', id: m?.emailId as never }), uidSet([3]))
      assert.deepEqual(await q({ key: 'threadId', id: m?.threadId as never }), uidSet([3]))
      assert.deepEqual(await q({ key: 'modseq', min: m?.modseq as Modseq }), uidSet([3, 4]))
      await assert.rejects(q({ key: 'semantic', text: 'lunch' }), code('SEARCH_UNAVAILABLE'))
      const across = await c.store.searchAccount(null, { key: 'text', field: 'subject', value: 'invoice' })
      assert.deepEqual(across.find((r) => r.mailbox === c.inbox)?.uids, uidSet([3]))
      assert.ok(across.filter((r) => r.mailbox !== c.inbox).every((r) => r.uids.ranges.length === 0))
      assert.deepEqual(await c.store.searchAccount([c.archive], { key: 'all' }), [
        { mailbox: c.archive, uids: uidSet([]) },
      ])
      const d = await c.inst.driver.open(ALICE)
      assert.deepEqual(await d.query(null, { key: 'emailId', id: m?.emailId as never }), [m?.emailId])
      await d.close()
    })

    it('SORT orders by RFC 5256 keys, ties by UID', async () => {
      const sort = async (
        keys: { key: string; reverse: boolean }[],
        query: Parameters<AccountStore['search']>[1] = { key: 'all' },
      ) => [...(await c.store.sort(c.inbox, keys as never, query))]
      assert.deepEqual(await sort([{ key: 'date', reverse: false }]), [3, 1, 2, 4])
      assert.deepEqual(await sort([{ key: 'arrival', reverse: true }]), [4, 3, 2, 1])
      assert.deepEqual(
        await sort([
          { key: 'subject', reverse: false },
          { key: 'date', reverse: true },
        ]),
        [3, 4, 2, 1],
      )
      assert.deepEqual(await sort([{ key: 'from', reverse: false }]), [2, 3, 4, 1])
      assert.deepEqual(await sort([{ key: 'size', reverse: true }], { key: 'uid', set: uidSet([1, 3]) }), [3, 1])
    })

    it('THREAD by ORDEREDSUBJECT and REFERENCES', async () => {
      assert.deepEqual(await c.store.thread(c.inbox, 'ORDEREDSUBJECT', { key: 'all' }), [
        { uid: 3, children: [] },
        {
          uid: 1,
          children: [
            { uid: 2, children: [] },
            { uid: 4, children: [] },
          ],
        },
      ])
      assert.deepEqual(await c.store.thread(c.inbox, 'REFERENCES', { key: 'all' }), [
        { uid: 3, children: [] },
        { uid: 1, children: [{ uid: 2, children: [{ uid: 4, children: [] }] }] },
      ])
    })
  })

  describe(`${h.name}: JMAP support`, () => {
    let c: Ctx
    const events: string[] = []
    before(async () => {
      const inst = await h.open({})
      const svc = service(inst, {
        onEvent: (e) => events.push(`${e.hook}:${e.hook === 'mailbox_changed' ? e.args[1] : ''}`),
      })
      await svc.ensureAccount(ALICE)
      const store = await svc.open(ALICE)
      c = { inst, svc, store, inbox: await boxId(store, 'INBOX'), archive: await boxId(store, 'Archive') }
    })
    after(() => done(c))

    const changesAfter = async (m: Modseq) => {
      const r = await c.store.changesSince(m, 1000)
      assert.equal(r.status, 'ok')
      return r.status === 'ok' ? r.changes : []
    }
    const ids = async (mailbox: MailboxId) => [...(await c.store.emailIds(mailbox, uidRange(1, 0xffff_ffff))).entries()]

    it('expunge, MOVE, REPLACE and DELETE tombstones name the removed EMAILIDs, in UID order', async () => {
      await c.store.append(
        c.inbox,
        await Promise.all([1, 2, 3, 4].map((n) => input(c.store, message(`j${n}`)))),
        ORIGIN,
      )
      const before = await ids(c.inbox)
      const m0 = (await c.store.status(c.inbox)).highestModseq
      await c.store.store(c.inbox, uidSet([1, 3]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      await c.store.expunge(c.inbox, null, ORIGIN)
      const expunge = (await changesAfter(m0)).find((x) => x.type === 'expunge')
      assert.deepEqual(expunge?.type === 'expunge' && [expunge.uids, expunge.emailIds], [
        uidSet([1, 3]),
        [before[0]?.[1], before[2]?.[1]],
      ])
      const m1 = (await c.store.status(c.inbox)).highestModseq
      await c.store.copy(c.inbox, uidSet([4, 2]), c.archive, true, ORIGIN)
      const moved = (await changesAfter(m1)).find((x) => x.type === 'expunge')
      assert.deepEqual(moved?.type === 'expunge' && moved.emailIds, [before[1]?.[1], before[3]?.[1]])
      const [uid, id] = (await ids(c.archive))[0] as [number, string]
      const m2 = (await c.store.status(c.archive)).highestModseq
      await c.store.replace(c.archive, uid, await input(c.store, message('j5')), ORIGIN)
      const replaced = (await changesAfter(m2)).find((x) => x.type === 'expunge')
      assert.deepEqual(replaced?.type === 'expunge' && replaced.emailIds, [id])
      const box = await c.store.createMailbox('Doomed', {}, ORIGIN)
      await c.store.append(box.id, [await input(c.store, message('j6')), await input(c.store, message('j7'))], ORIGIN)
      const doomed = await ids(box.id)
      const m3 = (await c.store.status(box.id)).highestModseq
      await c.store.deleteMailbox(box.id, ORIGIN)
      const del = (await changesAfter(m3)).find((x) => x.type === 'mailbox-delete')
      assert.deepEqual(del?.type === 'mailbox-delete' && [del.uids, del.emailIds], [
        uidSet(doomed.map(([u]) => u)),
        doomed.map(([, e]) => e),
      ])
    })

    it('updateMailbox sets special-use and sort order in one logged commit; a no-op writes nothing', async () => {
      const box = await c.store.createMailbox('Receipts', {}, ORIGIN)
      events.length = 0
      const updated = await c.store.updateMailbox(
        box.id,
        { specialUse: ['\\Archive', '\\Archive'], sortOrder: 7 },
        ORIGIN,
      )
      assert.deepEqual([updated.specialUse, updated.sortOrder], [['\\Archive'], 7])
      assert.ok(updated.modseq > box.modseq)
      const log = await changesAfter(box.modseq)
      assert.deepEqual(
        log.map((x) => x.type === 'mailbox-update' && [x.specialUse, x.sortOrder]),
        [[['\\Archive'], 7]],
      )
      assert.deepEqual(events, ['mailbox_changed:updated'])
      const same = await c.store.updateMailbox(box.id, { specialUse: ['\\Archive'], sortOrder: 7 }, ORIGIN)
      assert.equal(same.modseq, updated.modseq)
      const order = await c.store.updateMailbox(box.id, { sortOrder: 3 }, ORIGIN)
      assert.deepEqual([order.specialUse, order.sortOrder], [['\\Archive'], 3])
      const use = await c.store.updateMailbox(box.id, { specialUse: [] }, ORIGIN)
      assert.deepEqual([use.specialUse, use.sortOrder], [[], 3])
      await c.store.updateMailbox(box.id, { specialUse: ['\\Archive'] }, ORIGIN)
      const listed = (await c.store.mailboxes()).find((m) => m.id === box.id)
      assert.deepEqual([listed?.specialUse, listed?.sortOrder], [['\\Archive'], 3])
      await assert.rejects(c.store.updateMailbox(box.id, { sortOrder: -1 }, ORIGIN), code('STORE_CANNOT'))
      await assert.rejects(c.store.updateMailbox('nope' as MailboxId, {}, ORIGIN), code('STORE_NO_MAILBOX'))
    })

    it('setMetadata resolves with the commit MODSEQ', async () => {
      const m = await c.store.setMetadata(null, [{ name: '/private/vendor/jmap/x', value: Buffer.from('1') }])
      const r = await c.store.changesSince(m - 1n, 10)
      assert.ok(r.status === 'ok' && r.highest === m && r.changes.every((x) => x.modseq === m))
    })

    it("claimRecent raises a mailbox's \\Recent mark for every opening of the account (contract 11)", async () => {
      const other = await c.svc.open(ALICE)
      try {
        assert.equal(await c.store.claimRecent(c.archive, 0), 0)
        assert.equal(await c.store.claimRecent(c.archive, 5), 0)
        assert.equal(await other.claimRecent(c.archive, 3), 5)
        assert.equal(await other.claimRecent(c.archive, 9), 5)
        assert.equal(await c.store.claimRecent(c.archive, 0), 9)
        assert.equal(await c.store.claimRecent(c.inbox, 0), 0)
        await assert.rejects(c.store.claimRecent('nope' as MailboxId, 1), code('STORE_NO_MAILBOX'))
      } finally {
        await other.close()
      }
    })
  })

  describe(`${h.name}: maintenance`, () => {
    it('verify passes on a used store; gc keeps referenced and young blobs', async () => {
      const c = await fresh(h)
      try {
        await append(c, c.inbox, 1)
        await putBlob(c.store, 'orphan bytes')
        assert.deepEqual(await c.svc.verify(null), { ok: true, problems: [] })
        assert.deepEqual(await c.svc.verify(ALICE), { ok: true, problems: [] })
        assert.deepEqual(await c.svc.gc(), { removed: 0, bytes: 0 })
        const sweeper = service(c.inst, { gcGraceMs: -1 })
        assert.deepEqual(await sweeper.gc(), { removed: 1, bytes: 12 })
        const blobs = await collect((await c.inst.driver.open(ALICE)).blobs())
        assert.equal(blobs.length, 1)
        assert.equal(await c.inst.blobs.has(blobs[0] as never), true)
      } finally {
        await done(c)
      }
    })

    it('an aborted signal stops calls and pages', async () => {
      const c = await fresh(h)
      try {
        await append(c, c.inbox, 1)
        const ac = new AbortController()
        ac.abort()
        await assert.rejects(c.store.status(c.inbox, ac.signal))
        await assert.rejects(collect(c.store.fetchMeta(c.inbox, uidRange(1, 9), ['flags'], {}, ac.signal)))
        assert.equal((await c.store.status(c.inbox)).messages, 1)
      } finally {
        await done(c)
      }
    })

    it('a restart keeps every committed change', { skip: !h.durable }, async () => {
      const c = await fresh(h)
      try {
        await append(c, c.inbox, 1, ['\\Seen'])
        const mb = await c.store.createMailbox('Kept', {}, ORIGIN)
        await c.store.store(c.inbox, uidSet([1]), { op: 'add', flags: ['kw'] }, null, ORIGIN)
        await c.store.setMetadata(null, [{ name: '/private/k', value: Buffer.from('v') }])
        const before = {
          boxes: await c.store.mailboxes(),
          status: await c.store.status(c.inbox),
          log: await c.store.changesSince(0n, 10_000),
        }
        await c.store.close()
        await c.svc.close()
        const parts = await c.inst.restart()
        const svc = service(parts)
        const store = await svc.open(ALICE)
        assert.deepEqual(await store.mailboxes(), before.boxes)
        assert.deepEqual(await store.status(c.inbox), before.status)
        assert.deepEqual(await store.changesSince(0n, 10_000), before.log)
        await store.deleteMailbox(mb.id, ORIGIN)
        const again = await store.createMailbox('Kept', {}, ORIGIN)
        assert.ok(again.uidValidity > mb.uidValidity)
        const next = await store.append(c.inbox, [await input(store, message(2))], ORIGIN)
        assert.deepEqual(next.uids, [2])
        assert.ok(next.modseq > before.status.highestModseq)
        assert.deepEqual(await svc.verify(ALICE), { ok: true, problems: [] })
        await store.close()
        c.store = await svc.open(ALICE)
        c.svc = svc
      } finally {
        await done(c)
      }
    })
  })
}
