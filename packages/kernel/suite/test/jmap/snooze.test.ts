import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { messageIndexer } from '@haraka/message-index'
import { backupAccount, restoreAccount, uidSet } from '#store'
import { JmapAccount } from '../../src/jmap/account.ts'
import { AccountView } from '../../src/jmap/view.ts'
import { returnTarget, snoozes } from '../../src/jmap/mail/snooze.ts'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId
const T0 = Date.parse('2026-12-01T10:00:00Z')
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
const SNOOZE = 'urn:ietf:params:jmap:mail:snooze'

describe('snooze', () => {
  let h: Harness
  let clock = T0
  const box: Record<string, string> = {}
  before(async () => {
    h = await harness({ now: () => clock })
    await boxes()
  })
  after(() => h.close())

  async function boxes() {
    const r = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'g']]))
    for (const m of r.list as Json[]) box[m.role ?? m.name] = m.id
  }

  const set = async (args: Json) => only(await h.call([['Email/set', { accountId: A, ...args }, 's']]))
  const get = async (id: string, properties = ['mailboxIds', 'keywords', 'snoozed', 'receivedAt']) =>
    only(await h.call([['Email/get', { accountId: A, ids: [id], properties }, 'g']]))
  const idOf = async (subject: string): Promise<string> =>
    only(await h.call([['Email/query', { accountId: A, filter: { text: subject } }, 'q']])).ids[0]
  async function deliver(subject: string, o: { mailbox?: string; flags?: string[] } = {}) {
    await h.deliver(message({ subject }), { date: clock, ...o })
    return idOf(subject)
  }
  const snooze = (id: string, until: number, extra: Json = {}) =>
    set({ update: { [id]: { snoozed: { until: iso(until), ...extra } } } })

  it('is a capability of the session and of the own account', async () => {
    const res = await h.fetch('/jmap/session')
    const session = (await res.json()) as Json
    assert.deepEqual(session.capabilities[SNOOZE], {})
    assert.equal(session.accounts[A].accountCapabilities[SNOOZE].maxSnoozeSeconds, 365 * 86_400)
    assert.equal(session.primaryAccounts[SNOOZE], A)
  })

  it('moves the message to a new subscribed Snoozed mailbox and reports the wake time', async () => {
    const id = await deliver('first snooze')
    const until = clock + 3 * HOUR
    const r = await snooze(id, until)
    assert.deepEqual(r.updated, { [id]: null })
    await boxes()
    assert.ok(box.snoozed, 'the role exists')
    const mailbox = only(await h.call([['Mailbox/get', { accountId: A, ids: [box.snoozed] }, 'g']])).list[0]
    assert.equal(mailbox.name, 'Snoozed')
    assert.equal(mailbox.isSubscribed, true)
    const email = (await get(id)).list[0]
    assert.deepEqual(email.mailboxIds, { [box.snoozed as string]: true })
    assert.deepEqual(email.snoozed, { until: iso(until), moveToMailboxId: box.inbox })
    assert.equal((await get(await deliver('not snoozed'))).list[0].snoozed, null)
  })

  it('snoozing a snoozed message changes the time and keeps the return mailbox', async () => {
    const id = await deliver('snooze twice', { mailbox: 'Archive' })
    await boxes()
    await snooze(id, clock + HOUR)
    const later = clock + 5 * HOUR
    await snooze(id, later)
    assert.deepEqual((await get(id)).list[0].snoozed, { until: iso(later), moveToMailboxId: box.archive })
    await snooze(id, later + HOUR, { moveToMailboxId: box.inbox })
    assert.deepEqual((await get(id)).list[0].snoozed, { until: iso(later + HOUR), moveToMailboxId: box.inbox })
  })

  it('refuses a time in the past, beyond a year, or malformed, and bad companions', async () => {
    const id = await deliver('bad snoozes')
    const cases: [Json, string][] = [
      [{ until: iso(clock) }, 'invalidProperties'],
      [{ until: iso(clock - HOUR) }, 'invalidProperties'],
      [{ until: iso(clock + 365 * 86_400_000 + 1000) }, 'invalidProperties'],
      [{ until: '2027-01-01 10:00' }, 'invalidProperties'],
      [{ until: iso(clock + HOUR), setKeywords: { a: true } }, 'invalidProperties'],
      [{ until: iso(clock + HOUR), moveToMailboxId: 'nope' }, 'invalidProperties'],
    ]
    for (const [snoozed, type] of cases) {
      const r = await set({ update: { [id]: { snoozed } } })
      assert.equal(r.notUpdated[id].type, type, JSON.stringify(snoozed))
    }
    const edge = await set({ update: { [id]: { snoozed: { until: iso(clock + 365 * 86_400_000) } } } })
    assert.deepEqual(edge.updated, { [id]: null }, 'exactly one year is allowed')
    const other = await deliver('snooze plus move')
    const both = await set({
      update: { [other]: { snoozed: { until: iso(clock + HOUR) }, [`mailboxIds/${box.archive}`]: true } },
    })
    assert.equal(both.notUpdated[other].type, 'invalidProperties')
    assert.deepEqual((await get(other)).list[0].mailboxIds, { [box.inbox as string]: true }, 'nothing moved')
  })

  it('takes a folder the user named Snoozed as the snoozed mailbox', async () => {
    const other = await harness({ now: () => clock })
    try {
      await other.call([['Mailbox/set', { accountId: A, create: { s: { name: 'Snoozed' } } }, 'm']])
      await other.deliver(message({ subject: 'adopt' }), { date: clock })
      const id = only(await other.call([['Email/query', { accountId: A }, 'q']])).ids[0]
      const r = only(
        await other.call([
          ['Email/set', { accountId: A, update: { [id]: { snoozed: { until: iso(clock + HOUR) } } } }, 's'],
        ]),
      )
      assert.deepEqual(r.updated, { [id]: null })
      const list = only(await other.call([['Mailbox/get', { accountId: A, ids: null }, 'g']])).list as Json[]
      const snoozed = list.filter((m) => m.name === 'Snoozed')
      assert.equal(snoozed.length, 1)
      assert.equal(snoozed[0].role, 'snoozed')
      assert.equal(snoozed[0].isSubscribed, true)
    } finally {
      await other.close()
    }
  })

  it('puts nothing into the Snoozed mailbox except through the property', async () => {
    const id = await deliver('sneak in')
    const viaSet = await set({ update: { [id]: { [`mailboxIds/${box.snoozed}`]: true } } })
    assert.equal(viaSet.notUpdated[id].type, 'invalidProperties')
    const created = await set({
      create: {
        c: {
          mailboxIds: { [box.snoozed as string]: true },
          from: [{ email: 'alice@example.com' }],
          subject: 'direct',
          bodyValues: { b: { value: 'hi' } },
          textBody: [{ partId: 'b' }],
        },
      },
    })
    assert.equal(created.notCreated.c.type, 'invalidProperties')
  })

  it('moves the message back on null, and a message that is not snoozed stays', async () => {
    const id = await deliver('unsnooze me', { mailbox: 'Archive' })
    await snooze(id, clock + HOUR)
    const r = await set({ update: { [id]: { snoozed: null } } })
    assert.deepEqual(r.updated, { [id]: null })
    const email = (await get(id)).list[0]
    assert.deepEqual(email.mailboxIds, { [box.archive as string]: true })
    assert.equal(email.snoozed, null)
    const again = await set({ update: { [id]: { snoozed: null } } })
    assert.deepEqual(again.updated, { [id]: null })
    assert.deepEqual((await get(id)).list[0].mailboxIds, { [box.archive as string]: true })
  })

  it('clears the snooze when the message is moved out by hand or destroyed', async () => {
    const moved = await deliver('moved by hand')
    await snooze(moved, clock + HOUR)
    await set({ update: { [moved]: { mailboxIds: { [box.trash as string]: true } } } })
    const destroyed = await deliver('destroyed')
    await snooze(destroyed, clock + HOUR)
    await set({ destroy: [destroyed] })
    clock += 2 * HOUR
    await h.jmap.wakeSnoozed()
    const email = (await get(moved)).list[0]
    assert.deepEqual(email.mailboxIds, { [box.trash as string]: true }, 'Trash keeps it; it did not wake')
    assert.equal(email.snoozed, null)
    assert.equal((await idOf('destroyed')) ?? undefined, undefined)
  })

  describe('waking', () => {
    const wakeAll = async () => {
      await h.jmap.resumeSnooze([ALICE])
    }

    it('returns the message to its folder, unread, dated now, and first in the list', async () => {
      const id = await deliver('wake me', { mailbox: 'Archive', flags: ['\\Seen', '\\Flagged'] })
      await boxes()
      await snooze(id, clock + 2 * HOUR)
      clock += HOUR
      await h.deliver(message({ subject: 'newer mail' }), { mailbox: 'Archive', date: clock })
      clock += 2 * HOUR
      await wakeAll()
      assert.deepEqual((await get(id)).notFound, [id], 'it is a new message now')
      const email = (await get(await idOf('wake me'))).list[0]
      assert.deepEqual(email.mailboxIds, { [box.archive as string]: true })
      assert.deepEqual(email.keywords, { $flagged: true }, 'unread, other keywords kept')
      assert.equal(email.receivedAt, iso(clock))
      const top = only(
        await h.call([
          [
            'Email/query',
            {
              accountId: A,
              filter: { inMailbox: box.archive },
              sort: [{ property: 'receivedAt', isAscending: false }],
              limit: 1,
            },
            'q',
          ],
        ]),
      )
      assert.equal(top.ids[0], await idOf('wake me'))
    })

    it('goes to the Inbox when its folder is gone, and notifies only there', async () => {
      const made = only(await h.call([['Mailbox/set', { accountId: A, create: { x: { name: 'Temp' } } }, 'm']]))
      const temp = made.created.x.id as string
      const id = await deliver('folder vanishes')
      await snooze(id, clock + HOUR, { moveToMailboxId: temp })
      await h.call([['Mailbox/set', { accountId: A, destroy: [temp] }, 'd']])
      const state = async () => only(await h.call([['Email/get', { accountId: A, ids: [] }, 'g']])).state
      const before = await state()
      clock += 2 * HOUR
      await h.jmap.wakeSnoozed()
      assert.notEqual(await state(), before)
      const email = (await get(await idOf('folder vanishes'))).list[0]
      assert.deepEqual(email.mailboxIds, { [box.inbox as string]: true })
    })

    it('moves EmailDelivery for a wake into the Inbox, and for none elsewhere', async () => {
      const view = new AccountView(await h.account())
      for (const [mailbox, moves] of [
        ['Archive', false],
        ['INBOX', true],
      ] as const) {
        const id = await deliver(`delivery ${mailbox}`, { mailbox })
        await snooze(id, clock + HOUR)
        await view.sync()
        const before = view.states.EmailDelivery
        clock += 2 * HOUR
        await h.jmap.wakeSnoozed()
        await view.sync()
        assert.equal(view.states.EmailDelivery !== before, moves, mailbox)
      }
    })

    it('wakes the mail of a server that was down, once', async () => {
      const id = await deliver('slept through')
      await snooze(id, clock + HOUR)
      await h.restart()
      clock += 30 * 86_400_000
      await h.jmap.resumeSnooze([ALICE])
      await h.jmap.resumeSnooze([ALICE])
      await h.jmap.wakeSnoozed()
      const found = only(await h.call([['Email/query', { accountId: A, filter: { text: 'slept through' } }, 'q']]))
      assert.equal(found.ids.length, 1)
      const email = (await get(found.ids[0])).list[0]
      assert.deepEqual(email.mailboxIds, { [box.inbox as string]: true })
    })

    it('does not double a message that two processes wake at once', async () => {
      const id = await deliver('raced')
      await snooze(id, clock + HOUR)
      clock += 2 * HOUR
      await Promise.all([h.jmap.resumeSnooze([ALICE]), h.jmap.wakeSnoozed()])
      const found = only(await h.call([['Email/query', { accountId: A, filter: { text: 'raced' } }, 'q']]))
      assert.equal(found.ids.length, 1)
    })

    it('drops the record of a message moved out by an IMAP client, and leaves the message alone', async () => {
      const id = await deliver('moved by imap')
      await snooze(id, clock + HOUR)
      await boxes()
      const store = await h.account()
      const view = new AccountView(store)
      await view.sync()
      const copy = view.emails.get(id as never)?.copies[0]
      assert.ok(copy)
      await store.copy(copy.mailbox, uidSet([copy.uid]), box.archive as never, true, {
        protocol: 'imap',
        session: null,
      })
      clock += 2 * HOUR
      await h.jmap.wakeSnoozed()
      const account = new JmapAccount(store, ALICE, () => clock)
      assert.equal((await snoozes(account)).has(id as never), false)
      const found = only(await h.call([['Email/query', { accountId: A, filter: { text: 'moved by imap' } }, 'q']]))
      assert.equal(found.ids.length, 1)
      assert.deepEqual((await get(found.ids[0])).list[0].mailboxIds, { [box.archive as string]: true })
    })

    it('leaves a message in the Snoozed mailbox until its time', async () => {
      const id = await deliver('not yet')
      await snooze(id, clock + 10 * HOUR)
      clock += HOUR
      await h.jmap.wakeSnoozed()
      assert.deepEqual((await get(id)).list[0].mailboxIds, { [box.snoozed as string]: true })
    })
  })

  it('keeps snoozed state through a backup and restore', async () => {
    const id = await deliver('backed up')
    const until = clock + 7 * HOUR
    await snooze(id, until, { moveToMailboxId: box.archive })
    const dump = await backupAccount(h.driver, A)
    assert.ok(dump.mailboxes.some((m) => m.specialUse.includes('\\Snoozed')))
    const restored = 'acc-restored' as typeof A
    await restoreAccount(h.driver, h.blobs, messageIndexer, dump, { account: restored })
    const store = await h.account(restored)
    const mailboxes = await store.mailboxes()
    const snoozedBox = mailboxes.find((m) => m.specialUse.includes('\\Snoozed'))
    assert.ok(snoozedBox)
    const account = new JmapAccount(store, { ...ALICE, accountId: restored }, () => clock)
    await account.view.sync()
    const record = (await snoozes(account)).get(id as never)
    assert.equal(record?.emailId, id)
    assert.equal(record?.until, until)
    assert.equal(returnTarget(account, record)?.name, 'Archive', 'restore numbers mailboxes afresh; the name leads')
    assert.ok(account.view.emails.get(id as never)?.copies.some((c) => c.mailbox === snoozedBox.id))
  })
})

describe('the waker timer', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('wakes a snoozed message by itself when its time comes', async () => {
    await h.deliver(message({ subject: 'by timer' }))
    const ids = only(await h.call([['Email/query', { accountId: A, filter: { text: 'by timer' } }, 'q']]))
      .ids as string[]
    const until = Date.now() + 300
    await h.call([
      ['Email/set', { accountId: A, update: { [ids[0] as string]: { snoozed: { until: iso(until) } } } }, 's'],
    ])
    const inbox = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'g']])).list.find(
      (m: Json) => m.role === 'inbox',
    ).id
    const deadline = Date.now() + 10_000
    for (;;) {
      const r = only(
        await h.call([['Email/query', { accountId: A, filter: { inMailbox: inbox, text: 'by timer' } }, 'q']]),
      )
      if (r.ids.length === 1) break
      assert.ok(Date.now() < deadline, 'the message never woke')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })
})
