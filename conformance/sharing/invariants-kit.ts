import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type AccountId, type MailboxId, type PrincipalId, SUPPORTED_RIGHTS } from 'haraka/core'
import { GroupwareError, type GroupwareOrigin } from 'haraka-suite/groupware'
import { type Actor, type ChangeBeacon, type ChangeOrigin, type MailView, StoreError, uidSet } from 'haraka-suite/store'
import { bounded, waitFor } from '@haraka/testing'
import { event } from '../store/groupware-fixture.ts'
import { collect, input, message } from '../store/kit.ts'
import { CAST } from './principals.ts'
import { openWorld, type SharingHarness, type World } from './world.ts'

const ORIGIN: ChangeOrigin = { protocol: 'imap', session: null }
const GW: GroupwareOrigin = { via: 'jmap', session: null, principal: null }
const code = (c: string) => (err: unknown) =>
  (err instanceof StoreError || err instanceof GroupwareError) && err.code === c
const ALICE = 'alice' as AccountId
const BOB = CAST.bob.id

interface Cast {
  alice: Actor
  bob: Actor
  carol: Actor
  dave: Actor
  ops: Actor
  ta: Actor
  ta2: Actor
}

async function cast(w: World): Promise<Cast> {
  const out: Record<string, Actor> = {}
  for (const who of ['alice', 'bob', 'carol', 'dave', 'ops', 'ta', 'ta2'] as const) out[who] = await w.actor(who)
  return out as unknown as Cast
}

const boxId = async (v: MailView, name: string) => (await v.mailboxes()).find((m) => m.name === name)?.id as MailboxId

async function seed(v: MailView, mailbox: MailboxId, n: number, flags: string[] = []) {
  return (await v.append(mailbox, [await input(v, message(n), flags)], ORIGIN)).uids[0] as number
}

/** The DESIGN §6 invariants and the service's own rules, at the store level. Every sharing driver passes them. */
export function sharingTests(h: SharingHarness): void {
  describe(`${h.name}: sharing invariants`, () => {
    let w: World
    let c: Cast
    let owner: MailView
    let inbox: MailboxId
    before(async () => {
      w = await openWorld(h)
      c = await cast(w)
      owner = await w.sharing.openMail(c.alice, ALICE)
      inbox = await boxId(owner, 'INBOX')
      await seed(owner, inbox, 1)
      await seed(owner, inbox, 2, ['\\Flagged'])
    })
    after(async () => {
      await owner.close()
      await w.close()
    })

    it('1: the owner holds every right and is never in an ACL', async () => {
      assert.equal(await owner.myRights(inbox), SUPPORTED_RIGHTS.mailbox)
      assert.equal(await owner.myRights('999' as MailboxId), '')
      await assert.rejects(owner.setAcl(inbox, { identifier: CAST.alice.id, rights: 'lr' }), code('STORE_CANNOT'))
      await assert.rejects(owner.setAcl(inbox, { identifier: CAST.alice.id, rights: null }), code('STORE_CANNOT'))
      await assert.rejects(
        w.sharing.setAccountShare(c.alice, ALICE, { grantee: CAST.alice.id, rights: { mailbox: 'lr' }, send: null }),
        code('STORE_CANNOT'),
      )
      assert.deepEqual(await owner.getAcl(inbox), [])
      assert.ok((await owner.mailboxes()).every((m) => m.myRights === SUPPORTED_RIGHTS.mailbox))
    })

    it('2: an unknown mailbox answers exactly as a missing one', async () => {
      const bob = await w.sharing.openMail(c.bob, ALICE).catch((e) => e)
      assert.ok(code('STORE_NO_MAILBOX')(bob))
      const archive = await boxId(owner, 'Archive')
      await owner.setAcl(archive, { identifier: BOB, rights: 'lr' })
      const view = await w.sharing.openMail(c.bob, ALICE)
      for (const id of [inbox, '999' as MailboxId]) {
        assert.equal(await view.myRights(id), '')
        await assert.rejects(view.status(id), code('STORE_NO_MAILBOX'))
        await assert.rejects(view.getAcl(id), code('STORE_NO_MAILBOX'))
        await assert.rejects(view.select(id, {}), code('STORE_NO_MAILBOX'))
      }
      await assert.rejects(view.getAcl(archive), code('STORE_NO_PERMISSION'))
      await owner.setAcl(archive, { identifier: BOB, rights: null })
      await assert.rejects(view.status(archive), code('STORE_NO_MAILBOX'))
      await view.close()
    })

    it('3: resolveGrantee gives one answer for unknown, foreign and non-target identifiers', async () => {
      const r = (t: string) => w.sharing.resolveGrantee(c.alice, t)
      assert.equal(await r('bob'), BOB)
      assert.equal(await r('bob@t1.example'), BOB)
      assert.equal(await r('mailto:BOB@t1.example'), BOB)
      assert.equal(await r('/dav/principals/bob/'), BOB)
      assert.equal(await r('$team'), CAST.team.id)
      assert.equal(await r('anyone'), 'anyone')
      assert.equal(await r('authenticated'), 'anyone')
      for (const t of ['nobody', 'dave', '$outsiders', 'support', 'all@t1.example', 'gone', '$bob'])
        assert.equal(await r(t), null, t)
      assert.equal(await w.sharing.granteeName(BOB), 'bob')
      assert.equal(await w.sharing.granteeName(CAST.team.id), '$team')
      assert.equal(await w.sharing.granteeName('anyone'), 'anyone')
      assert.equal(await w.sharing.granteeName('p-deleted' as PrincipalId), null)
      for (const target of [CAST.dave.id, CAST.support.id, CAST.list.id, CAST.gone.id, 'p-x' as PrincipalId, 'anyone'])
        await assert.rejects(owner.setAcl(inbox, { identifier: target, rights: 'lr' }), code('STORE_NO_PERMISSION'))
    })

    it('4: per-user \\Seen, subscriptions and /private metadata never leak; shared seen mode shares \\Seen', async () => {
      await owner.setAcl(inbox, { identifier: BOB, rights: 'lrsw' })
      const bob = await w.sharing.openMail(c.bob, ALICE)
      assert.equal(bob.settings.seen, 'per-user')
      assert.equal((await bob.status(inbox)).unseen, 2)
      await bob.store(inbox, uidSet([1]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
      assert.equal((await bob.status(inbox)).unseen, 1)
      assert.equal((await owner.status(inbox)).unseen, 2)
      assert.ok((await bob.mailboxes()).find((m) => m.id === inbox)?.subscribed, 'SH25: a direct grant subscribes')
      assert.equal((await owner.mailboxes()).find((m) => m.id === inbox)?.subscribed, true)
      await bob.subscribe('INBOX', false)
      assert.equal((await owner.mailboxes()).find((m) => m.id === inbox)?.subscribed, true)
      await bob.setMetadata(inbox, [{ name: '/private/note', value: new TextEncoder().encode('b') }])
      assert.deepEqual(await owner.getMetadata(inbox, ['/private'], { depth: 'infinity' }), [])
      await w.sharing.setAccountSettings(c.alice, ALICE, { seen: 'shared' })
      const shared = await w.sharing.openMail(c.bob, ALICE)
      assert.equal(shared.settings.seen, 'shared')
      await shared.store(inbox, uidSet([2]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
      assert.equal((await owner.status(inbox)).unseen, 1)
      await w.sharing.setAccountSettings(c.alice, ALICE, { seen: 'per-user' })
      await owner.store(inbox, uidSet([2]), { op: 'remove', flags: ['\\Seen'] }, null, ORIGIN)
      assert.deepEqual(await w.sharing.accountShares(c.alice, ALICE), {
        shares: [],
        settings: { seen: 'per-user' },
      })
      await shared.close()
      await bob.close()
    })

    it('4: per-user calendar properties and alerts never leak', async () => {
      const gw = await w.sharing.openGroupware(c.alice, ALICE)
      const cal = await gw.createCollection({ kind: 'calendar', name: 'team', color: 'blue' }, GW)
      const e = event({ uid: 'standup', organizer: 'alice@t1.example' })
      const put = await gw.put(cal.id, 'standup.ics', e.bytes, e.parsed, {
        precondition: { type: 'none' },
        contentType: 'text/calendar',
        origin: GW,
      })
      await gw.setAcl(cal.id, { identifier: BOB, rights: 'lrs' }, GW)
      const bob = await w.sharing.openGroupware(c.bob, ALICE)
      const mine = await bob.collection(cal.id)
      assert.deepEqual([mine.color, mine.isSubscribed, mine.myRights, mine.acl], ['blue', true, 'lrs0', null])
      const after = await bob.updateCollection(cal.id, { color: 'red', sortOrder: 3 }, GW)
      assert.equal(after.color, 'red')
      assert.equal((await gw.collection(cal.id)).color, 'blue')
      await assert.rejects(bob.updateCollection(cal.id, { description: 'x' }, GW), code('GW_NO_PERMISSION'))
      await bob.setPerUser(put.id, { alerts: {}, useDefaultAlerts: false }, GW)
      assert.deepEqual((await bob.perUser([put.id])).get(put.id), { alerts: {}, useDefaultAlerts: false })
      assert.equal((await gw.perUser([put.id])).size, 0)
      await assert.rejects(gw.setPerUser(put.id, null, GW), code('GW_FORBIDDEN'))
      await assert.rejects(bob.setPerUser('Onone' as never, null, GW), code('GW_NO_OBJECT'))
      assert.deepEqual(
        (await gw.getAcl(cal.id)).map((e) => [e.identifier, e.rights]),
        [[BOB, 'lrs0']],
      )
      assert.equal((await gw.collection(cal.id)).acl?.length, 1)
      await bob.close()
    })

    it('7: a sharee sees changes to what it can see, and nothing of the rest', async () => {
      const box = await owner.createMailbox('Watched', {}, ORIGIN)
      const hidden = await owner.createMailbox('Hidden', {}, ORIGIN)
      await owner.setAcl(box.id, { identifier: BOB, rights: 'lr' })
      const bob = await w.sharing.openMail(c.bob, ALICE)
      const from = (await bob.changesSince(0n, 10_000)) as { highest: bigint }
      const beacons: ChangeBeacon[] = []
      const { promise: probed, resolve } = Promise.withResolvers<void>()
      const stop = bob.watch({ type: 'account' }, (b) => {
        if (b.mailbox === null && b.types.includes('metadata')) resolve()
        else beacons.push(b)
      })
      await seed(owner, box.id, 10)
      await seed(owner, hidden.id, 11)
      await owner.setAcl(hidden.id, { identifier: CAST.carol.id, rights: 'l' })
      await owner.renameMailbox(hidden.id, 'Hidden2', ORIGIN)
      await owner.subscribe('Watched', false)
      // an account-level beacon reaches every watcher, after the ones before it
      await owner.setMetadata(null, [{ name: '/private/vendor/probe', value: null }])
      await bounded(probed, 'the account-level probe beacon')
      stop()
      assert.ok(
        beacons.every((b) => b.mailbox === null || b.mailbox === box.id),
        JSON.stringify(beacons.map((b) => b.mailbox)),
      )
      assert.ok(beacons.some((b) => b.mailbox === box.id))
      const r = await bob.changesSince(from.highest, 10_000)
      assert.equal(r.status, 'ok')
      const changes = r.status === 'ok' ? r.changes : []
      assert.ok(changes.every((ch) => ch.mailbox === box.id || ch.type === 'mailbox-delete' || ch.mailbox === null))
      assert.ok(changes.some((ch) => ch.type === 'append' && ch.mailbox === box.id))
      await owner.setAcl(box.id, { identifier: BOB, rights: 'l' })
      const later = await bob.changesSince(from.highest, 10_000)
      const kinds =
        later.status === 'ok' ? later.changes.filter((ch) => ch.mailbox === box.id).map((ch) => ch.type) : []
      assert.ok(!kinds.includes('append'), 'without r the appends are gone')
      assert.ok(kinds.includes('mailbox-update'), 'the ACL change reads as an update')
      await owner.setAcl(box.id, { identifier: BOB, rights: null })
      const gone = await bob.changesSince(from.highest, 10_000)
      assert.ok(
        gone.status === 'ok' && gone.changes.some((ch) => ch.type === 'mailbox-delete' && ch.mailbox === box.id),
      )
      await bob.close()
    })

    it('8: an individual grant and its revocation write ShareEvents; group grants do not', async () => {
      const box = await owner.createMailbox('Events', {}, ORIGIN)
      let fired = 0
      const stop = w.sharing.watchAccess(c.carol, () => fired++)
      await owner.setAcl(box.id, { identifier: CAST.carol.id, rights: 'lr' })
      await owner.setAcl(box.id, { identifier: CAST.carol.id, rights: 'lrs' })
      await owner.setAcl(box.id, { identifier: CAST.carol.id, rights: null })
      await owner.setAcl(box.id, { identifier: CAST.team.id, rights: 'lr' })
      await waitFor(() => fired >= 3, 'the access events of three individual grants')
      stop()
      const events = (await w.sharing.shareEvents(c.carol)).filter((e) => e.object === box.id)
      assert.deepEqual(
        events.map((e) => [e.oldRights, e.newRights, e.kind, e.name, e.changedBy.principal]),
        [
          [null, 'lr', 'mailbox', 'Events', CAST.alice.id],
          ['lr', 'lrs', 'mailbox', 'Events', CAST.alice.id],
          ['lrs', null, 'mailbox', 'Events', CAST.alice.id],
        ],
      )
      await w.sharing.dismissShareEvents(c.carol, [events[0]?.id as string])
      assert.equal((await w.sharing.shareEvents(c.carol)).filter((e) => e.object === box.id).length, 2)
      assert.deepEqual(await w.sharing.shareEvents(c.ops), [])
      await w.sharing.dismissShareEvents(c.ops, ['x'])
      assert.ok((await w.sharing.shareEvents(c.bob)).every((e) => e.object !== box.id))
    })

    it('9: forgetting a principal removes it everywhere; its id never regains access', async () => {
      const box = await owner.createMailbox('Forget', {}, ORIGIN)
      await owner.setAcl(box.id, { identifier: CAST.carol.id, rights: 'lr' })
      const gw = await w.sharing.openGroupware(c.alice, ALICE)
      const book = await gw.createCollection({ kind: 'addressbook', name: 'forget' }, GW)
      await gw.setAcl(book.id, { identifier: CAST.carol.id, rights: 'lr' }, GW)
      await w.sharing.setAccountShare(c.alice, ALICE, {
        grantee: CAST.carol.id,
        rights: { addressbook: 'lr' },
        send: 'as',
      })
      await w.sharing.forgetPrincipal(CAST.carol.id)
      assert.ok((await owner.getAcl(box.id)).every((e) => e.identifier !== CAST.carol.id))
      assert.ok((await gw.getAcl(book.id)).every((e) => e.identifier !== CAST.carol.id))
      assert.ok((await w.sharing.accountShares(c.alice, ALICE)).shares.every((s) => s.grantee !== CAST.carol.id))
      assert.ok((await w.parts.index.find([CAST.carol.id], null)).length === 0)
      await assert.rejects(w.sharing.openMail(c.carol, ALICE), code('STORE_NO_MAILBOX'))
      await w.sharing.forgetPrincipal('p-nobody' as PrincipalId)
    })

    it("10: a sharee's appends count against the owner's quota; a cross-account copy stores no new blob", async () => {
      await owner.setAcl(inbox, { identifier: BOB, rights: 'lrsitwe' })
      const bob = await w.sharing.openMail(c.bob, ALICE)
      const mine = await w.sharing.openMail(c.bob, 'bob' as AccountId)
      const before = (await owner.quota())[0]?.resources.get('MESSAGE')?.usage as number
      await seed(bob, inbox, 20)
      assert.equal((await owner.quota())[0]?.resources.get('MESSAGE')?.usage, before + 1)
      const myInbox = await boxId(mine, 'INBOX')
      const blobsBefore = (await collect(w.parts.blobs.list())).length
      const copied = await mine.copyFrom(bob, inbox, uidSet([1]), myInbox, false, ORIGIN)
      assert.equal(copied.mapping.length, 1)
      const [src] = await collect(bob.fetchMeta(inbox, uidSet([1]), ['blob'], {}))
      const [dst] = await collect(mine.fetchMeta(myInbox, uidSet([copied.mapping[0]?.[1] as number]), ['blob'], {}))
      assert.equal(src?.blob, dst?.blob)
      assert.equal((await collect(w.parts.blobs.list())).length, blobsBefore)
      const empty = await mine.copyFrom(bob, inbox, uidSet([9999]), myInbox, false, ORIGIN)
      assert.deepEqual(empty.mapping, [])
      const moved = await bob.copyFrom(mine, myInbox, uidSet([copied.mapping[0]?.[1] as number]), inbox, true, ORIGIN)
      assert.equal(moved.mapping.length, 1)
      assert.equal((await mine.status(myInbox)).messages, 0)
      await owner.setAcl(inbox, { identifier: BOB, rights: 'lr' })
      await assert.rejects(mine.copyFrom(bob, inbox, uidSet([1]), myInbox, true, ORIGIN), code('STORE_NO_PERMISSION'))
      await owner.setAcl(inbox, { identifier: BOB, rights: null })
      await assert.rejects(mine.copyFrom(bob, inbox, uidSet([1]), myInbox, true, ORIGIN), code('STORE_NO_MAILBOX'))
      await bob.close()
      await mine.close()
    })

    it('a grant to someone whose store account does not exist yet creates it and its ShareEvent', async () => {
      const FRANK = 'frank' as AccountId
      await assert.rejects(w.store.open(FRANK), code('STORE_NO_MAILBOX'))
      const box = await owner.createMailbox('ForFrank', {}, ORIGIN)
      await owner.setAcl(box.id, { identifier: CAST.frank.id, rights: 'lr' })
      const frank = await w.actor('frank')
      assert.deepEqual(
        (await w.sharing.shareEvents(frank)).map((e) => [e.object, e.newRights]),
        [[box.id, 'lr']],
      )
      // a collection's ShareEvent names it as people see it (DAV:displayname, JMAP name), not by its URL segment
      const gw = await w.sharing.openGroupware(c.alice, ALICE)
      const cal = await gw.createCollection({ kind: 'calendar', name: 'frank-cal', displayName: 'Frank time' }, GW)
      await gw.setAcl(cal.id, { identifier: CAST.frank.id, rights: 'lr' }, GW)
      assert.equal((await w.sharing.shareEvents(frank)).find((e) => e.object === cal.id)?.name, 'Frank time')
      await gw.setAcl(cal.id, { identifier: CAST.frank.id, rights: null }, GW)
      await w.sharing.setAccountShare(c.alice, ALICE, {
        grantee: CAST.frank.id,
        rights: { calendar: 'lr' },
        send: null,
      })
      await w.sharing.setAccountShare(c.alice, ALICE, { grantee: CAST.frank.id, remove: true })
      await owner.setAcl(box.id, { identifier: CAST.frank.id, rights: null })
    })

    it('admins in scope create a missing account when they manage it; nobody else creates one', async () => {
      const GINA = 'gina' as AccountId
      const missing = (account: AccountId) => assert.rejects(w.store.open(account), code('STORE_NO_MAILBOX'))
      for (const outsider of [c.bob, c.ta2]) {
        await assert.rejects(w.sharing.accountShares(outsider, GINA), code('STORE_NO_MAILBOX'))
        await assert.rejects(
          w.sharing.setAccountShare(outsider, GINA, { grantee: BOB, rights: { mailbox: 'lr' }, send: null }),
          code('STORE_NO_MAILBOX'),
        )
        await missing(GINA)
      }
      assert.deepEqual((await w.sharing.accountShares(c.ops, GINA)).shares, [])
      await (await w.store.open(GINA)).close()
      await w.sharing.setAccountShare(c.ta, GINA, { grantee: BOB, rights: { mailbox: 'lr' }, send: 'as' })
      assert.deepEqual(
        (await w.sharing.accountShares(c.ta, GINA)).shares.map((s) => [s.grantee, s.send]),
        [[BOB, 'as']],
      )
      await w.sharing.setAccountShare(c.ta, GINA, { grantee: BOB, remove: true })
    })

    it('resolveGrantee: operators name principals of any tenant, tenant admins and users their own', async () => {
      assert.equal(await w.sharing.resolveGrantee(c.ops, 'dave'), CAST.dave.id)
      assert.equal(await w.sharing.resolveGrantee(c.ops, 'bob@t1.example'), BOB)
      assert.equal(await w.sharing.resolveGrantee(c.ops, '$outsiders'), CAST.outsiders.id)
      assert.equal(await w.sharing.resolveGrantee(c.ops, 'support'), null)
      assert.equal(await w.sharing.resolveGrantee(c.ta, 'bob'), BOB)
      assert.equal(await w.sharing.resolveGrantee(c.ta, 'dave'), null)
      assert.equal(await w.sharing.resolveGrantee(c.ta2, 'dave'), CAST.dave.id)
      assert.equal(await w.sharing.resolveGrantee(c.ta2, 'bob'), null)
      assert.equal(await w.sharing.resolveGrantee(c.alice, 'dave'), null)
    })

    it('11: admins set grants and settings but open no data', async () => {
      for (const admin of [c.ops, c.ta]) {
        await w.sharing.setAccountShare(admin, ALICE, { grantee: 'anyone', rights: { calendar: '' }, send: null })
        await w.sharing.setAccountShare(admin, ALICE, { grantee: BOB, rights: { mailbox: 'lr' }, send: 'on-behalf' })
        assert.ok((await w.sharing.accountShares(admin, ALICE)).shares.some((s) => s.grantee === 'anyone'))
        await assert.rejects(w.sharing.openMail(admin, ALICE), code('STORE_NO_MAILBOX'))
        await assert.rejects(w.sharing.openGroupware(admin, ALICE), code('GW_NO_COLLECTION'))
        await w.sharing.setAccountShare(admin, ALICE, { grantee: BOB, rights: { calendar: 'lr' }, send: null })
        await w.sharing.setAccountShare(admin, ALICE, { grantee: 'anyone', remove: true })
        await w.sharing.setAccountShare(admin, ALICE, { grantee: BOB, remove: true })
      }
      await assert.rejects(w.sharing.accountShares(c.ta2, ALICE), code('STORE_NO_PERMISSION'))
      await assert.rejects(w.sharing.accountShares(c.bob, ALICE), code('STORE_NO_PERMISSION'))
      await assert.rejects(w.sharing.setAccountSettings(c.bob, ALICE, { seen: 'shared' }), code('STORE_NO_PERMISSION'))
      await assert.rejects(w.sharing.accountShares(c.bob, 'nobody' as AccountId), code('STORE_NO_MAILBOX'))
      await assert.rejects(w.sharing.actor('p-nobody' as PrincipalId), code('STORE_NO_PERMISSION'))
      assert.deepEqual(c.ops.admin, 'operator')
      assert.deepEqual(c.ta.admin, 'tenant-admin')
    })

    it('SH15: verify finds index rows a crash left behind and repairs them from the ACLs', async () => {
      await w.sharing.setAccountShare(c.alice, ALICE, { grantee: BOB, rights: { calendar: 'lr' }, send: null })
      const clean = await w.sharing.verifyIndex([ALICE, 'erin' as AccountId], false)
      assert.deepEqual(clean.problems, [], JSON.stringify(clean.problems))
      const box = await owner.createMailbox('Crashed', {}, ORIGIN)
      // the ACL committed, the index write did not: as a process killed between the two
      const system = await w.store.open(ALICE)
      await system.setAcl(box.id, { identifier: BOB, rights: 'lr' })
      await system.close()
      await w.parts.index.replace(ALICE, 'mailbox', inbox, [
        { grantee: BOB, tenant: CAST.alice.tenant, rights: 'lrswipkxtea' },
      ])
      await w.parts.index.replace(ALICE, 'calendar', 'Cgone', [
        { grantee: BOB, tenant: CAST.alice.tenant, rights: 'lr' },
      ])
      const found = await w.sharing.verifyIndex([ALICE], true)
      assert.deepEqual(
        found.problems.map((p) => [p.kind, p.object, p.detail]).toSorted(),
        [
          ['calendar', 'Cgone', 'stale'],
          ['mailbox', box.id, 'missing'],
          ['mailbox', inbox, (await owner.getAcl(inbox)).length ? 'rights' : 'stale'],
        ].toSorted(),
      )
      assert.deepEqual((await w.sharing.verifyIndex([ALICE], false)).problems, [])
      const bob = await w.sharing.openMail(c.bob, ALICE)
      assert.ok((await w.sharing.accounts(c.bob)).some((a) => a.account === ALICE))
      assert.ok((await bob.mailboxes()).some((m) => m.id === box.id))
      await bob.close()
      await owner.setAcl(box.id, { identifier: BOB, rights: null })
      await w.sharing.setAccountShare(c.alice, ALICE, { grantee: BOB, remove: true })
    })

    it('12: leaving a group revokes access within membership_ttl, without an ACL change', async () => {
      const box = await owner.createMailbox('Team', {}, ORIGIN)
      await owner.setAcl(box.id, { identifier: CAST.staff.id, rights: 'lr' })
      const bob = await w.sharing.openMail(c.bob, ALICE)
      assert.ok((await bob.mailboxes()).some((m) => m.id === box.id))
      w.principals.set({ ...CAST.bob, memberOf: [] })
      try {
        assert.ok(
          (await bob.mailboxes()).some((m) => m.id === box.id),
          'still cached',
        )
        w.now += 61_000
        assert.ok(!(await bob.mailboxes()).some((m) => m.id === box.id))
      } finally {
        w.principals.set(CAST.bob)
        w.now += 61_000
      }
      await bob.close()
    })
    it('13: deleting a principal removes its account and its shares both ways; a legal hold refuses', async () => {
      let held = true
      const d = await openWorld(
        h,
        {},
        {
          held: async () => held,
          keepMessages: async () => {},
          keepObjects: async () => {},
          recordRemovals: async () => {},
        },
      )
      const CAROL = 'carol' as AccountId
      try {
        const [alice, carol] = [await d.actor('alice'), await d.actor('carol')]
        const aliceMail = await d.sharing.openMail(alice, ALICE)
        const carolMail = await d.sharing.openMail(carol, CAROL)
        const [aliceInbox, carolInbox] = [await boxId(aliceMail, 'INBOX'), await boxId(carolMail, 'INBOX')]
        await seed(aliceMail, aliceInbox, 901)
        await seed(carolMail, carolInbox, 902)
        await aliceMail.setAcl(aliceInbox, { identifier: CAST.carol.id, rights: 'lr' })
        await carolMail.setAcl(carolInbox, { identifier: CAST.alice.id, rights: 'lr' })
        await (await d.sharing.openGroupware(carol, CAROL)).createCollection({ kind: 'addressbook', name: 'c' }, GW)
        await d.sharing.setAccountShare(carol, CAROL, {
          grantee: CAST.alice.id,
          rights: { addressbook: 'lr' },
          send: null,
        })
        await aliceMail.close()
        await carolMail.close()
        const accounts = async () => (await d.sharing.accounts(alice)).map((a) => a.account)
        assert.ok((await accounts()).includes(CAROL))

        await assert.rejects(d.sharing.deletePrincipal(CAST.carol.id, CAROL), code('STORE_CANNOT'))
        assert.ok((await collect(d.parts.driver.accounts())).includes(CAROL))
        assert.ok((await d.parts.index.find([CAST.carol.id], null)).length > 0)
        assert.ok((await accounts()).includes(CAROL))

        held = false
        await d.sharing.deletePrincipal(CAST.carol.id, CAROL)
        assert.ok(!(await collect(d.parts.driver.accounts())).includes(CAROL))
        assert.ok(!(await collect(d.parts.groupware.accounts())).includes(CAROL))
        assert.deepEqual(await d.parts.index.entriesOf(CAROL), [])
        assert.deepEqual(await d.parts.index.find([CAST.carol.id], null), [])
        assert.ok(!(await accounts()).includes(CAROL))
        const mail = await d.store.open(ALICE)
        assert.deepEqual(await mail.getAcl(aliceInbox), [])
        await mail.close()
        // carol's message blob is referenced by nothing now; alice's stays
        assert.equal((await d.store.gc()).removed, 1)
        assert.equal((await collect(d.parts.blobs.list())).length, 1)
        // a principal without an account (a group) is only forgotten
        await d.sharing.deletePrincipal(CAST.team.id, null)
        // an account whose principal is already gone (an orphan) has nobody to forget
        await d.sharing.deletePrincipal(null, 'dave' as AccountId)
        assert.ok(!(await collect(d.parts.driver.accounts())).includes('dave' as AccountId))
        // a retry after a partial failure finds the account gone and finishes
        await d.sharing.deletePrincipal(CAST.carol.id, CAROL)
      } finally {
        await d.close()
      }
    })
  })
}
