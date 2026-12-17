import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId, PrincipalId } from 'haraka/core'
import { type CollectionId, GroupwareError, type GroupwareOrigin, groupwareParser } from '#groupware'
import {
  type Actor,
  type ChangeBeacon,
  type ChangeOrigin,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  DEFAULT_GROUPWARE_DEFAULTS,
  type GroupwareDriver,
  groupwareSharingDriver,
  type MailView,
  MAX_DEAD_PROPERTIES,
  MemoryTables,
  onlyReplies,
  StoreError,
  uidRange,
  uidSet,
} from '#store'
import { waitFor } from '@haraka/testing'
import { sharingRowsTests } from '../../../../../conformance/sharing/rows-kit.ts'
import { invitation } from '../../../../../conformance/sharing/matrix-kit.ts'
import { CAST, fixtureResolver } from '../../../../../conformance/sharing/principals.ts'
import { memorySharingHarness, openWorld, type World } from '../../../../../conformance/sharing/world.ts'
import { card, event } from '../../../../../conformance/store/groupware-fixture.ts'
import { collect, input, message, readAll } from '../../../../../conformance/store/kit.ts'

const ORIGIN: ChangeOrigin = { protocol: 'imap', session: null }
const DELIVER: ChangeOrigin = { protocol: 'deliver', session: null }
const GW: GroupwareOrigin = { via: 'jmap', session: null, principal: null }
const code = (c: string) => (err: unknown) =>
  (err instanceof StoreError || err instanceof GroupwareError) && err.code === c
const ALICE = 'alice' as AccountId
const BOB = CAST.bob.id
const tick = () => new Promise((r) => setTimeout(r, 5))
const put = (title: string, organizer?: string) =>
  event({ uid: title, summary: title, ...(organizer ? { organizer } : {}), start: Date.UTC(2026, 5, 2) })
const PUT = (contentType = 'text/calendar') => ({ precondition: { type: 'none' }, contentType, origin: GW }) as const

describe('memory tables', () => {
  it('memory tables undo a per-user subscription', () => {
    const t = new MemoryTables()
    assert.throws(() =>
      t.atomic(() => {
        t.setUserSubscribed(BOB, 'INBOX', true)
        throw new Error('rollback')
      }),
    )
    assert.deepEqual(t.userSubscriptions(BOB), [])
    t.setUserSubscribed(BOB, 'Kept', true)
    assert.throws(() =>
      t.atomic(() => {
        t.setUserSubscribed(BOB, 'Kept', false)
        throw new Error('rollback')
      }),
    )
    assert.deepEqual(t.userSubscriptions(BOB), ['Kept'])
  })
})

describe('sharing service details', () => {
  let w: World
  let alice: Actor
  let bob: Actor
  let owner: MailView
  let inbox: MailboxId
  before(async () => {
    w = await openWorld(memorySharingHarness, { maxGrants: 2, usersMayShareWithAnyone: true })
    alice = await w.actor('alice')
    bob = await w.actor('bob')
    owner = await w.sharing.openMail(alice, ALICE)
    inbox = (await owner.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
    for (const n of [1, 2]) await owner.append(inbox, [await input(owner, message(n), ['$Old'])], ORIGIN)
  })
  after(async () => {
    await owner.close()
    await w.close()
  })

  it('resolves a grantee from a principal href (last segment), mailto: or a name; empty segments are names', async () => {
    const id = async (text: string) => w.sharing.resolveGrantee(alice, text)
    assert.equal(await id('/dav/principals/users/bob/'), BOB)
    assert.equal(await id('https://x.test/dav/principals/bob'), BOB)
    assert.equal(await id('mailto:bob'), BOB)
    assert.equal(await id('anyone'), 'anyone')
    assert.equal(await id('/principals//bob'), null)
    assert.equal(await id('/dav/principals/users/%ZZ/'), null)
    // quadratic before (a lazy repeat over `x/` tried at every `/principals/`): now one split
    assert.equal(await id(`${'c/principals/'.repeat(1 << 14)}/p`), null)
  })

  it('caps an ACL at max_grants; an individual without an account gets no ShareEvent', async () => {
    const box = await owner.createMailbox('Capped', {}, ORIGIN)
    await owner.setAcl(box.id, { identifier: CAST.ops.id, rights: 'lr' })
    await owner.setAcl(box.id, { identifier: BOB, rights: 'lr' })
    await owner.setAcl(box.id, { identifier: BOB, rights: 'lrs' })
    await assert.rejects(owner.setAcl(box.id, { identifier: CAST.carol.id, rights: 'lr' }), code('STORE_LIMIT'))
    const gw = await w.sharing.openGroupware(alice, ALICE)
    const cal = await gw.createCollection({ kind: 'calendar', name: 'capped' }, GW)
    await gw.setAcl(cal.id, { identifier: BOB, rights: 'lr' }, GW)
    await gw.setAcl(cal.id, { identifier: CAST.ops.id, rights: 'lr' }, GW)
    await assert.rejects(gw.setAcl(cal.id, { identifier: CAST.carol.id, rights: 'lr' }, GW), code('GW_LIMIT'))
    await owner.setAcl(box.id, { identifier: CAST.ops.id, rights: null })
    await owner.setAcl(box.id, { identifier: BOB, rights: null })
    await gw.setAcl(cal.id, { identifier: CAST.ops.id, rights: null }, GW)
  })

  it('names who changed a share: the display name, else the login; the address when there is one', async () => {
    const erin = await w.actor('erin')
    const mail = await w.sharing.openMail(erin, 'erin' as AccountId)
    const erinBox = await mail.createMailbox('From Erin', {}, ORIGIN)
    await mail.setAcl(erinBox.id, { identifier: CAST.carol.id, rights: 'lr' })
    await w.sharing.setAccountShare(await w.actor('ops'), ALICE, {
      grantee: CAST.carol.id,
      rights: { addressbook: 'lr' },
      send: null,
    })
    const events = await w.sharing.shareEvents(await w.actor('carol'))
    assert.deepEqual(events.find((e) => e.object === erinBox.id)?.changedBy, {
      principal: CAST.erin.id,
      name: 'erin',
      email: 'erin@t1.example',
    })
    assert.deepEqual(events.find((e) => e.kind === 'addressbook')?.changedBy, {
      principal: CAST.ops.id,
      name: 'Ops',
      email: null,
    })
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.carol.id, remove: true })
    await mail.close()
  })

  it('lists accessible accounts: namespaces, kinds, send rights, read-only and creation rights, in owner order', async () => {
    const support = await w.actor('support')
    await w.sharing.setAccountShare(support, 'support' as AccountId, {
      grantee: CAST.team.id,
      rights: { mailbox: 'lrswite', calendar: 'k' },
      send: 'as',
    })
    const erin = await w.actor('erin')
    await w.sharing.setAccountShare(erin, 'erin' as AccountId, { grantee: BOB, rights: { calendar: '0' }, send: null })
    const box = await owner.createMailbox('Listed', {}, ORIGIN)
    await owner.setAcl(box.id, { identifier: BOB, rights: 'lr' })
    const accounts = await w.sharing.accounts(bob)
    assert.deepEqual(
      accounts.map((a) => [a.account, a.namespace, a.kinds, a.send, a.readOnly, a.mayCreate.calendar, a.subscribed]),
      [
        ['bob', 'personal', ['mailbox', 'calendar', 'addressbook'], null, false, true, true],
        ['alice', 'other', ['mailbox', 'calendar'], null, true, false, true],
        ['support', 'shared', ['mailbox'], 'as', false, true, false],
      ],
    )
    const team = await w.sharing.openMail(bob, 'support' as AccountId)
    assert.equal(team.settings.seen, 'shared')
    await team.close()
    assert.deepEqual(await w.sharing.sendAs(bob, 'support@t1.example'), {
      allowed: true,
      account: 'support',
      mode: 'as',
    })
    assert.deepEqual(await w.sharing.sendAs(bob, 'bob@t1.example'), { allowed: true, account: 'bob', mode: 'own' })
    assert.deepEqual(await w.sharing.sendAs(bob, 'alice@t1.example'), { allowed: false })
    assert.deepEqual(await w.sharing.sendAs(bob, 'all@t1.example'), { allowed: false })
    assert.deepEqual(await w.sharing.sendAs(await w.actor('dave'), 'support@t1.example'), { allowed: false })
    assert.deepEqual(await w.sharing.accounts({ ...bob, principal: 'p-ghost' as PrincipalId }), [])
    assert.deepEqual(await w.sharing.accounts(await w.actor('ops')), [])
    w.principals.remove(CAST.support.id)
    try {
      assert.deepEqual(
        (await w.sharing.accounts(bob)).map((a) => a.account),
        ['bob', 'alice'],
      )
    } finally {
      w.principals.set(CAST.support)
    }
    await w.sharing.setAccountShare(support, 'support' as AccountId, { grantee: CAST.team.id, remove: true })
    await owner.setAcl(box.id, { identifier: BOB, rights: null })
  })

  it('watchAccess wakes on grants to the actor, its groups and anyone, and survives a directory failure', async () => {
    let woken = 0
    const stop = w.sharing.watchAccess(bob, () => woken++)
    // the group subscriptions follow a directory lookup
    await tick()
    const box = await owner.createMailbox('Woken', {}, ORIGIN)
    await owner.setAcl(box.id, { identifier: CAST.staff.id, rights: 'l' })
    await owner.setAcl(box.id, { identifier: 'anyone', rights: 'l' })
    await waitFor(() => woken >= 2, 'wake-ups for the staff and anyone grants')
    stop()
    w.principals.down(true)
    w.now += 120_000
    try {
      const quiet = w.sharing.watchAccess(bob, () => {})
      await tick()
      quiet()
    } finally {
      w.principals.down(false)
    }
    await owner.deleteMailbox(box.id, ORIGIN)
  })

  it('a sharee reads a blob it saw long ago: the view remembers recent blobs only and looks older ones up', async () => {
    const box = await owner.createMailbox('ManyBlobs', {}, ORIGIN)
    const inputs = []
    for (let i = 0; i < 4097; i++) inputs.push(await input(owner, message(`blob ${i}`)))
    await owner.append(box.id, inputs, ORIGIN)
    await owner.setAcl(box.id, { identifier: BOB, rights: 'lr' })
    const v = await w.sharing.openMail(bob, ALICE)
    const metas = await collect(v.fetchMeta(box.id, uidRange(1, 4097), ['blob', 'size'], {}))
    const first = metas[0] as { blob: BlobId; size: number }
    const bytes = await readAll(await v.openPart({ blob: first.blob, start: 0, end: first.size }))
    assert.match(Buffer.from(bytes).toString(), /blob 0/)
    // a blob the view could not read is not remembered: once shared, it reads
    const hidden = await owner.createMailbox('HiddenBlob', {}, ORIGIN)
    await owner.append(hidden.id, [await input(owner, message('hidden'))], ORIGIN)
    const [secret] = (await collect(owner.fetchMeta(hidden.id, uidRange(1, 1), ['blob', 'size'], {}))) as {
      blob: BlobId
      size: number
    }[]
    const part = { blob: secret?.blob as BlobId, start: 0, end: secret?.size as number }
    await assert.rejects(v.openPart(part), { code: 'BLOB_NOT_FOUND' })
    await owner.setAcl(hidden.id, { identifier: BOB, rights: 'lr' })
    assert.match(Buffer.from(await readAll(await v.openPart(part))).toString(), /hidden/)
    await v.close()
    await owner.deleteMailbox(box.id, ORIGIN)
    await owner.deleteMailbox(hidden.id, ORIGIN)
  })

  it('a sharee reads, searches, sorts, threads, replaces and copies within its rights', async () => {
    await owner.setAcl(inbox, { identifier: BOB, rights: 'lrsite' })
    const v = await w.sharing.openMail(bob, ALICE)
    const range = await v.resolvePart({
      mailbox: inbox,
      uidValidity: (await v.status(inbox)).uidValidity,
      uid: 1,
      section: '',
    })
    assert.ok((await readAll(await v.openPart(range))).length > 0)
    assert.deepEqual(await v.search(inbox, { key: 'all' }), uidSet([1, 2]))
    assert.deepEqual([...(await v.sort(inbox, [{ key: 'size', reverse: false }], { key: 'all' }))].length, 2)
    assert.equal((await v.thread(inbox, 'REFERENCES', { key: 'all' })).length, 2)
    assert.deepEqual(await v.searchAccount(null, { key: 'all' }), [{ mailbox: inbox, uids: uidSet([1, 2]) }])
    const r = await v.replace(inbox, 2, await input(v, message('r'), ['\\Seen', '$Kw']), ORIGIN)
    const [m] = await collect(v.fetchMeta(inbox, uidSet([r.uid]), ['flags'], {}))
    assert.deepEqual(m?.flags, ['\\Seen'])
    const archive = (await owner.mailboxes()).find((b) => b.name === 'Archive')?.id as MailboxId
    await owner.setAcl(archive, { identifier: BOB, rights: 'lri' })
    const copied = await v.copy(inbox, uidSet([1]), archive, false, ORIGIN)
    const [c] = await collect(owner.fetchMeta(archive, uidSet([copied.mapping[0]?.[1] as number]), ['flags'], {}))
    assert.deepEqual(c?.flags, [], 'rule 5: $Old is dropped without w')
    assert.deepEqual((await v.copy(inbox, uidSet([99]), archive, false, ORIGIN)).mapping, [])
    await assert.rejects(v.updateMailbox(inbox, { sortOrder: 2 }, ORIGIN), code('STORE_NO_PERMISSION'))
    await owner.setAcl(archive, { identifier: BOB, rights: 'lrswitex' })
    assert.equal((await v.updateMailbox(archive, { sortOrder: 7 }, ORIGIN)).sortOrder, 7)
    const back = await v.copy(archive, uidSet([copied.mapping[0]?.[1] as number]), inbox, true, ORIGIN)
    assert.equal(back.mapping.length, 1)
    await v.subscribe('Archive', false)
    assert.ok((await v.subscriptions()).includes('INBOX') && !(await v.subscriptions()).includes('Archive'))
    await assert.rejects(v.subscribe('Nowhere', true), code('STORE_NO_MAILBOX'))
    await owner.setAcl(archive, { identifier: BOB, rights: null })
    await v.close()
  })

  it('STORE keeps only the flags the actor may set, also for a replace', async () => {
    await owner.setAcl(inbox, { identifier: BOB, rights: 'lrs' })
    const v = await w.sharing.openMail(bob, ALICE)
    const flags = async (store: MailView) =>
      (await collect(store.fetchMeta(inbox, uidSet([1]), ['flags'], {})))[0]?.flags
    await v.store(inbox, uidSet([1]), { op: 'replace', flags: ['\\Seen', '\\Flagged'] }, null, ORIGIN)
    assert.deepEqual(await flags(v), ['\\Seen', '$Old'])
    await v.store(inbox, uidSet([1]), { op: 'replace', flags: [] }, null, ORIGIN)
    assert.deepEqual(await flags(v), ['$Old'])
    await v.store(inbox, uidSet([1]), { op: 'replace', flags: ['$New'] }, null, ORIGIN)
    await v.store(inbox, uidSet([1]), { op: 'add', flags: ['\\Seen', '\\Deleted'] }, null, ORIGIN)
    assert.deepEqual(await flags(v), ['\\Seen', '$Old'])
    await assert.rejects(
      v.store(inbox, uidSet([1]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN),
      code('STORE_NO_PERMISSION'),
    )
    await owner.setAcl(inbox, { identifier: BOB, rights: 'lr' })
    await assert.rejects(
      v.store(inbox, uidSet([1]), { op: 'replace', flags: ['\\Seen'] }, null, ORIGIN),
      code('STORE_NO_PERMISSION'),
    )
    await owner.setAcl(inbox, { identifier: BOB, rights: 'lri' })
    await assert.rejects(v.append(inbox, [await input(v, message('p'))], DELIVER), code('STORE_NO_PERMISSION'))
    await v.close()
  })

  it('server metadata: a sharee reads and writes only its /private entries; /shared on a mailbox needs w', async () => {
    const value = new TextEncoder().encode('v')
    await owner.setMetadata(null, [{ name: '/shared/admin', value }])
    const v = await w.sharing.openMail(bob, ALICE)
    const from = await v.changesSince(0n, 100_000)
    await v.setMetadata(null, [{ name: '/private/mine', value }])
    await assert.rejects(v.setMetadata(null, [{ name: '/shared/x', value }]), code('STORE_NO_PERMISSION'))
    await assert.rejects(v.setMetadata(inbox, [{ name: '/shared/x', value }]), code('STORE_NO_PERMISSION'))
    assert.deepEqual(
      (await v.getMetadata(null, ['/private', '/shared'], { depth: 'infinity' })).map((e) => e.name),
      ['/private/mine'],
    )
    assert.deepEqual(
      (await owner.getMetadata(null, ['/shared'], { depth: 'infinity' })).map((e) => e.name),
      ['/shared/admin'],
    )
    await owner.setMetadata(null, [{ name: '/shared/later', value }])
    const gone = await owner.createMailbox('Gone', {}, ORIGIN)
    await owner.deleteMailbox(gone.id, ORIGIN)
    const r = await v.changesSince(from.status === 'ok' ? from.highest : 0n, 100_000)
    const metadata = r.status === 'ok' ? r.changes.filter((c) => c.type === 'metadata') : []
    assert.deepEqual(
      metadata.map((c) => c.type === 'metadata' && c.name),
      ['/private/mine'],
    )
    assert.equal((await owner.changesSince(0n, 1)).status, 'ok')
    const d = await w.parts.driver.open(ALICE)
    await d.trimTombstones(await d.highestModseq())
    assert.equal((await v.changesSince(1n, 10)).status, 'expired')
    await v.close()
  })

  it('imapsieve metadata: refuses /shared/imapsieve for all views and /private/imapsieve for sharees (RFC 6785 §3.2)', async () => {
    const val = new TextEncoder().encode('evil')
    // Owner may set /private/imapsieve/script, never /shared/imapsieve/*
    await owner.setMetadata(inbox, [{ name: '/private/imapsieve/script', value: val }])
    await owner.setMetadata(null, [{ name: '/private/imapsieve/script', value: val }])
    await assert.rejects(
      owner.setMetadata(inbox, [{ name: '/shared/imapsieve/script', value: val }]),
      code('STORE_NO_PERMISSION'),
    )
    await assert.rejects(
      owner.setMetadata(null, [{ name: '/SHARED/IMAPSIEVE/SCRIPT', value: val }]),
      code('STORE_NO_PERMISSION'),
    )

    // Sharee with lrw cannot set /private/imapsieve/* or /shared/imapsieve/* on Alice's mailbox or server
    const shared = await owner.createMailbox('SieveShared', {}, ORIGIN)
    const hidden = await owner.createMailbox('SieveHidden', {}, ORIGIN)
    await owner.setAcl(shared.id, { identifier: BOB, rights: 'lrw' })
    const v = await w.sharing.openMail(bob, ALICE)
    try {
      await assert.rejects(
        v.setMetadata(shared.id, [{ name: '/private/imapsieve/script', value: val }]),
        code('STORE_NO_PERMISSION'),
      )
      await assert.rejects(
        v.setMetadata(shared.id, [{ name: '/shared/imapsieve/script', value: val }]),
        code('STORE_NO_PERMISSION'),
      )
      await assert.rejects(
        v.setMetadata(null, [{ name: '/private/imapsieve/script', value: val }]),
        code('STORE_NO_PERMISSION'),
      )
      // Unknown mailbox still answers STORE_NO_MAILBOX (Rule 2)
      await assert.rejects(
        v.setMetadata(hidden.id, [{ name: '/private/imapsieve/script', value: val }]),
        code('STORE_NO_MAILBOX'),
      )
    } finally {
      await v.close()
    }
  })

  it("a sharee's beacon is delivered when its rights cannot be read", async () => {
    const v = await w.sharing.openMail(bob, ALICE)
    const seen: ChangeBeacon[] = []
    const stop = v.watch({ type: 'account' }, (b) => seen.push(b))
    w.principals.down(true)
    w.now += 120_000
    try {
      await owner.append(inbox, [await input(owner, message('down'))], ORIGIN)
      await waitFor(() => seen.some((b) => b.mailbox === inbox), 'the beacon')
    } finally {
      w.principals.down(false)
    }
    stop()
    await v.close()
  })

  it('new mailboxes copy the parent ACL and every template, parents first', async () => {
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.carol.id, rights: { mailbox: 'lr' }, send: null })
    await owner.createMailbox('Deep/Er/Est', {}, ORIGIN)
    const boxes = await owner.mailboxes()
    for (const name of ['Deep', 'Deep/Er', 'Deep/Er/Est']) {
      const id = boxes.find((m) => m.name === name)?.id as MailboxId
      assert.deepEqual(await owner.getAcl(id), [{ identifier: CAST.carol.id, rights: 'lr' }], name)
    }
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.carol.id, remove: true })
  })

  it('calendars: lookup by name, creation rights, per-user subscription, moves, queries and changes', async () => {
    const gw = await w.sharing.openGroupware(alice, ALICE)
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.carol.id, rights: { mailbox: 'l' }, send: null })
    const a = await gw.createCollection({ kind: 'calendar', name: 'cal-a' }, GW)
    const b = await gw.createCollection({ kind: 'calendar', name: 'cal-b' }, GW)
    const book = await gw.createCollection({ kind: 'addressbook', name: 'book' }, GW)
    const e = put('ev1', 'bob@t1.example')
    const plain = put('ev2')
    await gw.put(a.id, 'ev1.ics', e.bytes, e.parsed, PUT())
    await gw.put(a.id, 'ev2.ics', plain.bytes, plain.parsed, PUT())
    await gw.setAcl(a.id, { identifier: BOB, rights: 'lrte2' }, GW)
    await gw.setAcl(b.id, { identifier: BOB, rights: 'lri' }, GW)
    const v = await w.sharing.openGroupware(bob, ALICE)
    const token = await v.token()
    assert.equal(typeof token, 'bigint')
    const beacons: unknown[] = []
    const stop = v.watch((x) => beacons.push(x))
    assert.equal((await v.collectionByName('calendar', 'cal-a'))?.id, a.id)
    assert.equal(await v.collectionByName('calendar', 'default'), null)
    assert.equal(await v.collectionByName('calendar', 'nope'), null)
    await assert.rejects(v.createCollection({ kind: 'calendar', name: 'x' }, GW), code('GW_NO_PERMISSION'))
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.erin.id, rights: { calendar: '0' }, send: null })
    const erin = await w.sharing.openGroupware(await w.actor('erin'), ALICE)
    await assert.rejects(erin.createCollection({ kind: 'calendar', name: 'x' }, GW), code('GW_NO_PERMISSION'))
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.erin.id, remove: true })
    await assert.rejects(erin.createCollection({ kind: 'calendar', name: 'x' }, GW), code('GW_NO_COLLECTION'))
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.carol.id, rights: { calendar: 'lrk' }, send: null })
    const made = await gw.createCollection({ kind: 'calendar', name: 'templated' }, GW)
    assert.deepEqual(await gw.getAcl(made.id), [{ identifier: CAST.carol.id, rights: 'lr0' }])
    await v.updateCollection(a.id, { isSubscribed: false }, GW)
    assert.equal((await v.collection(a.id)).isSubscribed, false)
    const mine = put('ev1', 'bob@t1.example')
    await v.put(a.id, 'ev1.ics', mine.bytes, mine.parsed, PUT())
    await assert.rejects(v.put(a.id, 'ev2.ics', plain.bytes, plain.parsed, PUT()), code('GW_NO_PERMISSION'))
    const someone = put('ev1', 'carol@t1.example')
    await assert.rejects(v.put(a.id, 'ev1.ics', someone.bytes, someone.parsed, PUT()), code('GW_NO_PERMISSION'))
    const c = card({ fn: 'C', uid: 'ev1' }, 'ev1.ics')
    await assert.rejects(v.put(a.id, 'ev1.ics', c.bytes, c.parsed, PUT('text/vcard')), code('GW_NO_PERMISSION'))
    await v.move(a.id, 'ev1.ics', b.id, 'moved.ics', { precondition: { type: 'none' }, overwrite: false, origin: GW })
    await assert.rejects(
      v.move(b.id, 'moved.ics', a.id, 'back.ics', { precondition: { type: 'none' }, overwrite: false, origin: GW }),
      code('GW_NO_PERMISSION'),
    )
    const hits = async (view: typeof v, collections: CollectionId[] | null) => {
      const out: string[] = []
      for await (const page of view.query({ kind: 'calendar', collections }, {})) out.push(...page.map((h) => h.name))
      return out.toSorted()
    }
    assert.deepEqual(await hits(v, null), ['ev2.ics', 'moved.ics'])
    assert.deepEqual(await hits(v, ['Cnone' as CollectionId, book.id]), [])
    assert.deepEqual(await hits(gw, [a.id]), ['ev2.ics'])
    const since = await v.changesSince({ kind: 'calendar' }, null, 1000)
    assert.equal(since.status, 'ok')
    await gw.setAcl(b.id, { identifier: BOB, rights: null }, GW)
    const later = await v.changesSince({ kind: 'calendar' }, since.status === 'ok' ? since.token : null, 1000)
    assert.ok(later.status === 'ok' && later.collections.some((x) => x.id === b.id && x.removed))
    assert.ok(later.status === 'ok' && later.objects.every((o) => o.collection !== b.id))
    await gw.deleteCollection(b.id, GW)
    assert.equal((await gw.changesSince({ kind: 'calendar' }, null, 1000)).status, 'ok')
    const d = await w.parts.groupware.open(ALICE, null)
    await d.trimTombstones(await d.token())
    assert.equal((await v.changesSince({ kind: 'calendar' }, 1n, 10)).status, 'expired')
    await waitFor(() => beacons.length > 0, 'a beacon')
    stop()
    await w.sharing.setAccountShare(alice, ALICE, { grantee: CAST.carol.id, remove: true })
    await v.close()
  })

  it('a sharee may MOVE over an existing object only with w on the destination', async () => {
    const gw = await w.sharing.openGroupware(alice, ALICE)
    const from = await gw.createCollection({ kind: 'calendar', name: 'mv-from' }, GW)
    const to = await gw.createCollection({ kind: 'calendar', name: 'mv-to' }, GW)
    for (const [coll, title] of [
      [from.id, 'mover'],
      [to.id, 'victim'],
    ] as const) {
      const e = put(title)
      await gw.put(coll, `${title}.ics`, e.bytes, e.parsed, PUT())
    }
    await gw.setAcl(from.id, { identifier: BOB, rights: 'lrte' }, GW)
    await gw.setAcl(to.id, { identifier: BOB, rights: 'lri' }, GW)
    const v = await w.sharing.openGroupware(bob, ALICE)
    const over = { precondition: { type: 'none' }, overwrite: true, origin: GW } as const
    await assert.rejects(v.move(from.id, 'mover.ics', to.id, 'victim.ics', over), code('GW_PRECONDITION'))
    assert.equal((await collect(gw.get(to.id, ['victim.ics'], {}))).length, 1)
    await gw.setAcl(to.id, { identifier: BOB, rights: 'lriw' }, GW)
    await v.move(from.id, 'mover.ics', to.id, 'victim.ics', over)
    await v.close()
  })

  it("a sharee's dead properties are its own, over the owner's; null removes the sharee's value", async () => {
    const gw = await w.sharing.openGroupware(alice, ALICE)
    const cal = await gw.createCollection(
      {
        kind: 'calendar',
        name: 'dead',
        deadProperties: { '{x:}a': '<a xmlns="x:">owner</a>', '{x:}b': '<b xmlns="x:">b</b>' },
      },
      GW,
    )
    await gw.setAcl(cal.id, { identifier: BOB, rights: 'lr' }, GW)
    const v = await w.sharing.openGroupware(bob, ALICE)
    await v.updateCollection(
      cal.id,
      { deadProperties: { '{x:}a': '<a xmlns="x:">bob</a>', '{x:}c': '<c xmlns="x:">c</c>' } },
      GW,
    )
    await v.updateCollection(cal.id, { deadProperties: { '{x:}c': null } }, GW)
    assert.deepEqual((await v.collection(cal.id)).deadProperties, {
      '{x:}a': '<a xmlns="x:">bob</a>',
      '{x:}b': '<b xmlns="x:">b</b>',
    })
    assert.equal((await gw.collection(cal.id)).deadProperties['{x:}a'], '<a xmlns="x:">owner</a>')
    const many = Object.fromEntries(Array.from({ length: MAX_DEAD_PROPERTIES }, (_, i) => [`{x:}m${i}`, '<m/>']))
    await assert.rejects(v.updateCollection(cal.id, { deadProperties: many }, GW), code('GW_LIMIT'))
  })

  it('find: a known mailbox by name, listed or not; nothing for an unknown or missing one', async () => {
    const parent = await owner.createMailbox('Hid', {}, ORIGIN)
    const child = await owner.createMailbox('Hid/Den', {}, ORIGIN)
    await owner.setAcl(child.id, { identifier: BOB, rights: 'ri' })
    await owner.setAcl(inbox, { identifier: BOB, rights: 'lr' })
    const v = await w.sharing.openMail(bob, ALICE)
    assert.ok(!(await v.mailboxes()).some((m) => m.id === child.id))
    const found = await v.find('Hid/Den')
    assert.deepEqual([found?.id, found?.myRights, found?.parent], [child.id, 'ri', null])
    assert.equal(await v.find('Hid'), null)
    assert.equal(await v.find('Nope'), null)
    assert.equal((await owner.find('Hid/Den'))?.parent, parent.id)
    assert.equal((await owner.find('Hid'))?.myRights, 'lrswipkxtea')
    await v.close()
  })

  it("RSVP: with `1` a delegate changes only the owner's participation (and per-user parts)", async () => {
    const gw = await w.sharing.openGroupware(alice, ALICE)
    const cal = await gw.createCollection({ kind: 'calendar', name: 'rsvp' }, GW)
    const inv = invitation('inv1', 'NEEDS-ACTION')
    await gw.put(cal.id, 'inv1.ics', inv.bytes, inv.parsed, PUT())
    await gw.setAcl(cal.id, { identifier: BOB, rights: '1' }, GW)
    const v = await w.sharing.openGroupware(bob, ALICE)
    const yes = invitation('inv1', 'ACCEPTED')
    assert.equal((await v.collection(cal.id)).myRights, '1')
    assert.equal((await v.collectionByName('calendar', 'rsvp'))?.id, cal.id)
    assert.ok(!(await v.collections('calendar')).some((x) => x.id === cal.id))
    assert.deepEqual(await v.getById([(await collect(gw.get(cal.id, null, {})))[0]?.id as never], {}), [])
    await assert.rejects(collect(v.get(cal.id, null, {})), code('GW_NO_COLLECTION'))
    await v.put(cal.id, 'inv1.ics', yes.bytes, yes.parsed, PUT())
    const renamed = invitation('inv1', 'DECLINED', 'Renamed')
    await assert.rejects(v.put(cal.id, 'inv1.ics', renamed.bytes, renamed.parsed, PUT()), code('GW_NO_PERMISSION'))
    const theirs = invitation('inv1', 'ACCEPTED')
    const text = new TextDecoder()
      .decode(theirs.bytes)
      .replace('PARTSTAT=ACCEPTED:mailto:carol', 'PARTSTAT=DECLINED:mailto:carol')
    const carolChanged = groupwareParser.parseObject('calendar', new TextEncoder().encode(text), 'inv1.ics', {
      window: { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) },
    })
    assert.equal(onlyReplies(theirs.parsed, carolChanged, ['alice@t1.example']), false)
    const c = card({ fn: 'C', uid: 'inv1' }, 'inv1.ics')
    await assert.rejects(v.put(cal.id, 'inv1.ics', c.bytes, c.parsed, PUT('text/vcard')), code('GW_NO_PERMISSION'))
    assert.equal(onlyReplies(c.parsed, c.parsed, []), false)
    const lone = groupwareParser.parseObject('calendar', put('lone').bytes, 'lone.ics', {
      window: { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) },
    })
    assert.equal(onlyReplies(lone, lone, []), true)
    await assert.rejects(v.put(cal.id, 'new.ics', yes.bytes, yes.parsed, PUT()), code('GW_NO_PERMISSION'))
    await gw.setAcl(cal.id, { identifier: BOB, rights: null }, GW)
    await assert.rejects(v.put(cal.id, 'inv1.ics', yes.bytes, yes.parsed, PUT()), code('GW_NO_COLLECTION'))
    await assert.rejects(v.collection(cal.id), code('GW_NO_COLLECTION'))
    assert.equal(await v.collectionByName('calendar', 'rsvp'), null)
    const series = (partstat: string, alarm: string) =>
      new TextEncoder().encode(
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//x//y//EN',
          'BEGIN:VEVENT',
          'UID:series',
          'DTSTAMP:20260101T000000Z',
          'DTSTART:20260601T100000Z',
          'DTEND:20260601T110000Z',
          'RRULE:FREQ=DAILY;COUNT=3',
          'SUMMARY:Daily',
          'ORGANIZER:mailto:carol@t1.example',
          'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@t1.example',
          'END:VEVENT',
          'BEGIN:VEVENT',
          'UID:series',
          'DTSTAMP:20260101T000000Z',
          'RECURRENCE-ID:20260602T100000Z',
          'DTSTART:20260602T100000Z',
          'DTEND:20260602T110000Z',
          'SUMMARY:Daily',
          'ORGANIZER:mailto:carol@t1.example',
          `ATTENDEE;PARTSTAT=${partstat}:mailto:alice@t1.example`,
          'BEGIN:VALARM',
          `TRIGGER:${alarm}`,
          'ACTION:DISPLAY',
          'END:VALARM',
          'END:VEVENT',
          'END:VCALENDAR',
          '',
        ].join('\r\n'),
      )
    const parse = (b: Uint8Array) =>
      groupwareParser.parseObject('calendar', b, 'series.ics', {
        window: { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) },
      })
    assert.equal(
      onlyReplies(parse(series('NEEDS-ACTION', '-PT5M')), parse(series('ACCEPTED', '-PT15M')), ['alice@t1.example']),
      true,
    )
    // two PUTs parse with windows a moment apart (dav.ini past/future around now): only content counts
    const later = (b: Uint8Array) =>
      groupwareParser.parseObject('calendar', b, 'series.ics', {
        window: { start: Date.UTC(2025, 0, 1) + 1, end: Date.UTC(2027, 6, 1) },
      })
    assert.equal(
      onlyReplies(parse(series('NEEDS-ACTION', '-PT5M')), later(series('ACCEPTED', '-PT5M')), ['alice@t1.example']),
      true,
    )
    assert.equal(
      onlyReplies(parse(series('NEEDS-ACTION', '-PT5M')), later(series('ACCEPTED', '-PT5M').map((x) => x)), []),
      false,
    )
    await v.close()
  })

  it('a store failure while checking that an account exists is not taken for a missing account', async () => {
    const down = { ...w.store, open: async () => Promise.reject(new StoreError('STORE_UNAVAILABLE', 'down')) }
    const principals = fixtureResolver(Object.values(CAST))
    const sharing = createSharingService({
      store: down,
      groupware: w.groupware,
      driver: groupwareSharingDriver({
        groupware: w.parts.groupware,
        index: createMemoryShareIndex(),
        defaults: DEFAULT_GROUPWARE_DEFAULTS,
      }),
      principals,
      notifier: w.notifier,
    })
    await assert.rejects(sharing.openMail(bob, ALICE), code('STORE_UNAVAILABLE'))
    await assert.rejects(w.sharing.openMail(bob, 'gina' as AccountId), code('STORE_NO_MAILBOX'))
    w.principals.remove(CAST.carol.id)
    try {
      assert.deepEqual((await w.sharing.verifyIndex(['carol' as AccountId], false)).problems, [])
    } finally {
      w.principals.set(CAST.carol)
    }
  })

  it('switched off: only the own account, and no sharee opens anything', async () => {
    const off = await openWorld(memorySharingHarness, { enabled: false })
    try {
      const a = await off.actor('alice')
      const b = await off.actor('bob')
      const mail = await off.sharing.openMail(a, ALICE)
      const box = (await mail.mailboxes())[0]?.id as MailboxId
      await mail.setAcl(box, { identifier: BOB, rights: 'lr' })
      assert.deepEqual(
        (await off.sharing.accounts(b)).map((x) => x.account),
        ['bob'],
      )
      await assert.rejects(off.sharing.openMail(b, ALICE), code('STORE_NO_MAILBOX'))
      await assert.rejects(off.sharing.openGroupware(b, ALICE), code('GW_NO_COLLECTION'))
      assert.deepEqual(await off.sharing.sendAs(b, 'alice@t1.example'), { allowed: false })
      await mail.close()
    } finally {
      await off.close()
    }
  })
})

describe('account preparation', () => {
  it('applies the free/busy template again on the next open after it failed', async () => {
    let failAcl = true
    const memory = createMemoryGroupwareDriver()
    const groupware: GroupwareDriver = {
      ...memory,
      async open(account, defaults, signal) {
        const d = await memory.open(account, defaults, signal)
        return {
          ...d,
          putSharing(rows, touch, s) {
            if (failAcl && rows.some((r) => r.key.startsWith('acl'))) {
              failAcl = false
              return Promise.reject(new Error('disk full'))
            }
            return d.putSharing(rows, touch, s)
          },
        }
      },
    }
    const flaky = { name: 'flaky', open: async () => ({ ...(await memorySharingHarness.open()), groupware }) }
    const w = await openWorld(flaky, { freebusy: 'tenant' })
    const alice = await w.actor('alice')
    await assert.rejects(w.sharing.openGroupware(alice, ALICE), /disk full/)
    const gw = await w.sharing.openGroupware(alice, ALICE)
    const cal = (await gw.collections('calendar')).find((c) => c.role === 'default') as { id: CollectionId }
    assert.deepEqual(await gw.getAcl(cal.id), [{ identifier: 'anyone', rights: '0' }])
    await w.close()
  })
})

describe("a list's own account", () => {
  it('names the list in an ACL entry, which its members read through as a group; nobody else may name a list', async () => {
    const w = await openWorld(memorySharingHarness)
    const list = { ...CAST.list, account: 'all' as AccountId }
    w.principals.set(list)
    w.principals.set({ ...CAST.carol, memberOf: [list.id] })
    try {
      const own = await w.sharing.openMail(await w.sharing.actor(list.id), list.account)
      const inbox = (await own.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      await own.setAcl(inbox, { identifier: list.id, rights: 'lrs' })
      const carol = await w.actor('carol')
      assert.deepEqual(
        (await w.sharing.accounts(carol)).map((a) => [a.account, a.readOnly]),
        [
          ['carol', false],
          ['all', true],
        ],
      )
      const member = await w.sharing.openMail(carol, list.account)
      assert.deepEqual(
        (await member.mailboxes()).map((m) => [m.name, m.myRights]),
        [['INBOX', 'lrs']],
      )
      await member.close()
      await assert.rejects(w.sharing.openMail(await w.actor('bob'), list.account), code('STORE_NO_MAILBOX'))
      const alice = await w.sharing.openMail(await w.actor('alice'), ALICE)
      const box = (await alice.mailboxes())[0]?.id as MailboxId
      await assert.rejects(alice.setAcl(box, { identifier: list.id, rights: 'lr' }), code('STORE_NO_PERMISSION'))
      await alice.close()
      await own.setAcl(inbox, { identifier: list.id, rights: null })
      await assert.rejects(w.sharing.openMail(carol, list.account), code('STORE_NO_MAILBOX'))
      await own.close()
    } finally {
      await w.close()
    }
  })
})

sharingRowsTests('memory', async () => ({ groupware: createMemoryGroupwareDriver(), destroy: async () => {} }))

describe("othersWrite: what one user writes into another's account", () => {
  it('sees appends, replaces and copies in by a sharee; never the owner or a delivery', async () => {
    const seen: string[] = []
    const w = await openWorld(memorySharingHarness, {}, undefined, async (m, store) => {
      const text = Buffer.from(await readAll(await store.openPart({ blob: m.blob.id, start: 0, end: m.blob.size })))
      seen.push(text.toString().split('\r\n')[0] as string)
      const out = store.blobWriter()
      await out.write(Buffer.from(`X-Seen: yes\r\n${text}`))
      return { ...m, blob: await out.commit() }
    })
    try {
      const alice = await w.sharing.openMail(await w.actor('alice'), ALICE)
      const inbox = (await alice.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      await alice.setAcl(inbox, { identifier: BOB, rights: 'lrsitep' })
      const bob = await w.sharing.openMail(await w.actor('bob'), ALICE)
      const own = await w.sharing.openMail(await w.actor('bob'), 'bob' as AccountId)
      const bobInbox = (await own.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      await alice.append(inbox, [await input(alice, message('owner'))], ORIGIN)
      await own.append(bobInbox, [await input(own, message('bob-own'))], ORIGIN)
      await bob.append(inbox, [await input(bob, message('posted'))], DELIVER)
      assert.deepEqual(seen, [])
      await bob.append(inbox, [await input(bob, message('appended'))], ORIGIN)
      await bob.replace(inbox, 1, await input(bob, message('replaced')), ORIGIN)
      await bob.copyFrom(own, bobInbox, uidSet([1]), inbox, false, ORIGIN)
      assert.equal(seen.length, 3)
      const firstLines: string[] = []
      for await (const page of alice.fetchMeta(inbox, uidRange(1, 100), ['blob', 'size'], {}))
        for (const m of page)
          firstLines.push(
            Buffer.from(await readAll(await alice.openPart({ blob: m.blob as never, start: 0, end: m.size as number })))
              .toString()
              .split('\r\n')[0] as string,
          )
      assert.equal(firstLines.filter((l) => l === 'X-Seen: yes').length, 3)
      // the replace took the owner's message's place
      assert.equal(firstLines.length, 4)
      for (const v of [alice, bob, own]) await v.close()
    } finally {
      await w.close()
    }
  })
})
