import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { type Fixture, fixture } from './support/fixture.ts'
import type { FakeEmail } from './support/jmap-fake.ts'

const incoming = (subject: string, replyTo?: FakeEmail) => ({
  keywords: {},
  receivedAt: new Date().toISOString(),
  sentAt: new Date().toISOString(),
  messageId: [`${subject.replace(/\W/g, '')}@x`],
  inReplyTo: replyTo === undefined ? null : [...replyTo.messageId],
  references: replyTo === undefined ? null : [...replyTo.messageId],
  from: [{ name: 'Zed', email: 'zed@example.net' }],
  to: [{ name: null, email: 'alice@example.com' }],
  cc: [],
  bcc: [],
  replyTo: null,
  subject,
  text: `body of ${subject}`,
  html: null,
  attachments: [],
})

describe('mail that arrives in the open conversation', () => {
  let f: Fixture
  let m: MailModel
  let shown: boolean
  const seenOnServer = (e: FakeEmail): boolean => f.fake.account().emails.get(e.id)?.keywords.$seen === true
  const seenInModel = (e: FakeEmail): boolean => m.emails.get(e.id)?.keywords.$seen === true
  const inboxUnread = (): number => m.mailbox('inbox')?.unreadEmails ?? 0
  const deliver = (subject: string, replyTo?: FakeEmail): FakeEmail =>
    f.fake.deliver('alice@example.com', incoming(subject, replyTo))

  /** A new conversation of one unread message, open in the reading pane. */
  async function openNew(): Promise<FakeEmail> {
    const first = deliver('Open conversation')
    await m.resync()
    await m.openThread(first.id)
    return first
  }

  async function start(opts: { maySetSeen?: false } = {}): Promise<void> {
    f = await fixture(30)
    if (opts.maySetSeen === false) f.fake.account().role('inbox').maySetSeen = false
    shown = true
    m = new MailModel(f.client, { visible: () => shown })
    await m.start()
  }

  afterEach(() => f.close())

  describe('in a folder the user may mark read', () => {
    beforeEach(() => start())

    test('is marked read on the server and in the model, and the counts follow', async () => {
      const first = await openNew()
      await m.loadMailboxes()
      const before = inboxUnread()
      const reply = deliver('Re: Open conversation', first)
      await m.resync()
      assert.deepEqual(m.state.open?.emailIds, [first.id, reply.id])
      assert.equal(seenOnServer(reply), true)
      assert.equal(seenInModel(reply), true)
      assert.equal(m.row(0)?.unread, false)
      // the push of the Email/set that marked it
      await m.resync()
      assert.equal(inboxUnread(), before, 'the arrival is not counted unread once marked')
      assert.equal(m.state.toast, null, 'no undo toast')
    })

    test('two arrivals in a row are each marked', async () => {
      const first = await openNew()
      const second = deliver('Re: one', first)
      await m.resync()
      const third = deliver('Re: two', second)
      await m.resync()
      for (const e of [second, third]) assert.equal(seenOnServer(e), true)
      assert.equal(m.row(0)?.unread, false)
    })

    test('a hidden page leaves it unread until the page is visible', async () => {
      const first = await openNew()
      shown = false
      const reply = deliver('Re: while hidden', first)
      await m.resync()
      assert.equal(m.state.open?.emailIds.includes(reply.id), true)
      assert.equal(seenOnServer(reply), false)
      assert.equal(m.row(0)?.unread, true)
      await m.markOpenRead()
      assert.equal(seenOnServer(reply), false, 'still hidden')
      shown = true
      await m.markOpenRead()
      assert.equal(seenOnServer(reply), true)
      assert.equal(seenInModel(reply), true)
      assert.equal(m.row(0)?.unread, false)
    })

    test('a conversation opened while the page is hidden is marked when it is visible', async () => {
      shown = false
      const first = deliver('Opened hidden')
      await m.resync()
      await m.openThread(first.id)
      assert.equal(m.state.open?.loading, false)
      assert.equal(seenOnServer(first), false)
      shown = true
      await m.markOpenRead()
      assert.equal(seenOnServer(first), true)
      assert.equal(m.row(0)?.unread, false)
    })

    test('a message the user marked unread stays unread when mail arrives', async () => {
      const first = await openNew()
      assert.equal(seenOnServer(first), true)
      await m.setKeyword([first.id], '$seen', false, { undoable: false })
      assert.equal(seenOnServer(first), false)
      const reply = deliver('Re: after mark unread', first)
      await m.resync()
      assert.equal(seenOnServer(reply), true)
      assert.equal(seenOnServer(first), false, 'the explicit mark survives the arrival')
      await m.resync()
      await m.markOpenRead()
      assert.equal(seenOnServer(first), false, 'and every later resync')
    })

    test('after the thread is closed or another is opened, later arrivals are not marked', async () => {
      const first = await openNew()
      m.closeThread()
      const reply = deliver('Re: after close', first)
      await m.resync()
      await m.markOpenRead()
      assert.equal(seenOnServer(reply), false)
    })
  })

  describe('in a folder where the user may not set $seen', () => {
    beforeEach(() => start({ maySetSeen: false }))

    test('nothing is marked, at open or on arrival', async () => {
      const first = await openNew()
      assert.equal(seenOnServer(first), false)
      const reply = deliver('Re: read-only', first)
      await m.resync()
      await m.markOpenRead()
      assert.equal(seenOnServer(reply), false)
      assert.equal(seenOnServer(first), false)
    })
  })
})
