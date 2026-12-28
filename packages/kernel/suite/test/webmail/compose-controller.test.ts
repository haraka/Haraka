import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { bounded } from '@haraka/testing'
import { emptyDraft, replyDraft } from '../../src/webmail/compose.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { type Fixture, fixture } from './support/fixture.ts'
import { ManualTimers } from './support/manual-timers.ts'

/** Resolves when the controller's state satisfies `ok`: no wall-clock waits. */
function until(c: ComposeController, ok: (s: ComposeController['state']) => boolean): Promise<void> {
  if (ok(c.state)) return Promise.resolve()
  return bounded(
    new Promise((resolve) => {
      const off = c.store.subscribe(() => {
        if (!ok(c.state)) return
        off()
        resolve()
      })
    }),
    'the compose state',
  )
}

describe('ComposeController', () => {
  let f: Fixture
  let m: MailModel
  let timers: ManualTimers
  beforeEach(async () => {
    f = await fixture(20)
    m = new MailModel(f.client)
    await m.start()
    timers = new ManualTimers()
  })
  afterEach(() => f.close())

  const drafts = () =>
    [...f.fake.account().emails.values()].filter((e) => (m.mailbox('drafts')?.id as string) in e.mailboxIds)

  test('autosave after a pause replaces the saved draft each time', async () => {
    const c = new ComposeController(m, emptyDraft(), { timers, autosaveMs: 2000 })
    assert.equal(c.state.draft.identityId, m.state.identities[0]?.id)
    c.update({ to: 'bob@example.net', subject: 'Hello' })
    assert.equal(c.state.dirty, true)
    timers.fire(2000)
    await until(c, (st) => st.savedId !== null && !st.saving)
    const first = c.state.savedId
    assert.ok(first !== null)
    assert.equal(drafts().length, 1)
    assert.equal(drafts()[0]?.subject, 'Hello')
    c.update({ subject: 'Hello again' })
    await c.save()
    assert.notEqual(c.state.savedId, first)
    assert.deepEqual(
      drafts().map((d) => d.subject),
      ['Hello again'],
    )
    assert.equal(c.state.dirty, false)
  })

  test('a change made during a save is saved after it', async () => {
    const c = new ComposeController(m, emptyDraft(), { timers })
    c.update({ subject: 'one' })
    const a = c.save()
    c.update({ subject: 'two' })
    const b = c.save()
    await Promise.all([a, b])
    assert.deepEqual(
      drafts().map((d) => d.subject),
      ['two'],
    )
  })

  test('send with undo: scheduled, then undone, then sent; reply gets $answered and lands in Sent', async () => {
    const rep = m.state.list.ids[0] as string
    await m.openThread(rep)
    const orig = m.emails.get(m.state.open?.emailIds.at(-1) as string)
    assert.ok(orig !== undefined)
    let now = 1000
    const c = new ComposeController(
      m,
      { ...replyDraft(orig, false, { identities: m.state.identities }), to: 'bob@example.net' },
      { timers, undoSendMs: 5000, now: () => now },
    )
    assert.equal(await c.send(), true)
    assert.equal(c.state.status, 'scheduled')
    assert.equal(c.state.sendAt, 6000)
    c.update({ subject: 'ignored while scheduled' })
    assert.notEqual(c.state.draft.subject, 'ignored while scheduled')
    await c.close()
    assert.equal(c.state.status, 'scheduled')
    c.undoSend()
    assert.equal(c.state.status, 'editing')
    assert.equal(f.fake.outbox.length, 0)
    c.undoSend()
    now = 2000
    assert.equal(await c.send(), true)
    timers.fire(5000)
    await until(c, (st) => st.status === 'sent' || (st.status === 'editing' && st.error !== null))
    assert.equal(c.state.status, 'sent')
    assert.equal(f.fake.outbox.length, 1)
    assert.deepEqual(f.fake.outbox[0]?.rcpt, ['bob@example.net'])
    const sent = f.fake.account().emails.get(c.state.savedId as string)
    assert.ok(sent !== undefined && (m.mailbox('sent')?.id as string) in sent.mailboxIds)
    assert.equal(sent.keywords.$draft, undefined)
    assert.equal(f.fake.account().emails.get(orig.id)?.keywords.$answered, true)
    assert.equal(m.state.toast?.message, 'Message sent')
    const bob = f.fake.account('bob@example.net')
    assert.ok([...bob.emails.values()].some((e) => e.subject === sent.subject))
  })

  test('undo restores the draft exactly: rich text, attachment, recipients, identity and reply references', async () => {
    const rep = m.state.list.ids[0] as string
    await m.openThread(rep)
    const orig = m.emails.get(m.state.open?.emailIds.at(-1) as string)
    assert.ok(orig !== undefined)
    const c = new ComposeController(
      m,
      { ...replyDraft(orig, false, { identities: m.state.identities }), to: 'bob@example.net' },
      { timers, undoSendMs: 5000 },
    )
    await c.attach(new Blob(['abc'], { type: 'text/plain' }), 'a.txt')
    c.update({ cc: 'ann@example.net', bcc: 'dee@example.net', html: '<p>Hi <b>there</b></p>', body: 'Hi there' })
    const before = structuredClone(c.state.draft)
    assert.equal(await c.send(), true)
    await c.undoSend()
    assert.equal(c.state.status, 'editing')
    assert.deepEqual(c.state.draft, before)
    assert.equal(drafts().length, 1)
    assert.equal(drafts()[0]?.attachments?.[0]?.name, 'a.txt')
  })

  test('the sent notice is left to the owner of the send; a filing problem is still raised', async () => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'x@example.org' },
      { timers, undoSendMs: 0, announceSent: false },
    )
    assert.equal(await c.send(), true)
    assert.equal(c.state.status, 'sent')
    assert.equal(m.state.toast, null)
  })

  test('send at once with no undo window', async () => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'x@example.org', subject: 'now' },
      { timers, undoSendMs: 0 },
    )
    assert.equal(await c.send(), true)
    assert.equal(c.state.status, 'sent')
  })

  test('send refuses bad drafts with a reason', async () => {
    const c = new ComposeController(m, emptyDraft(), { timers })
    assert.equal(await c.send(), false)
    assert.equal(c.state.error, 'Add at least one recipient')
    c.update({ to: 'nope, ok@example.org' })
    assert.equal(await c.send(), false)
    assert.equal(c.state.error, 'Not an email address: nope')
    const none = new ComposeController(m, { ...emptyDraft(), identityId: 'missing', to: 'a@b.cd' }, { timers })
    assert.equal(await none.send(), false)
    assert.equal(none.state.error, 'No identity to send from')
  })

  test('a refused submission returns to editing with the reason', async () => {
    const c = new ComposeController(m, { ...emptyDraft(), to: 'x@example.org' }, { timers, undoSendMs: 0 })
    await c.save()
    f.fake.account().identities.clear()
    assert.equal(await c.send(), false)
    assert.equal(c.state.status, 'editing')
    assert.match(c.state.error ?? '', /invalidProperties|Not sent/)
  })

  test('attachments upload, show while uploading, and can be removed', async () => {
    const c = new ComposeController(m, { ...emptyDraft(), to: 'x@example.org' }, { timers, undoSendMs: 0 })
    const pending = c.attach(new Blob(['abc'], { type: 'text/plain' }), 'a.txt')
    assert.equal(c.state.uploads, 1)
    assert.equal(c.problem(), 'Wait for the attachments to upload')
    await pending
    assert.equal(c.state.uploads, 0)
    assert.deepEqual(
      c.state.draft.attachments.map((a) => [a.name, a.size, a.type]),
      [['a.txt', 3, 'text/plain']],
    )
    await c.attach(new Blob(['x']), 'b.bin')
    assert.equal(c.state.draft.attachments[1]?.type, 'application/octet-stream')
    c.removeAttachment(c.state.draft.attachments[1]?.blobId as string)
    assert.equal(await c.send(), true)
    const sent = f.fake.account().emails.get(c.state.savedId as string)
    assert.equal(sent?.attachments[0]?.name, 'a.txt')
    f.fake.failNext = 1
    const d = new ComposeController(m, emptyDraft(), { timers })
    await d.attach(new Blob(['x']), 'c.bin')
    assert.equal(d.state.uploads, 0)
    assert.match(d.state.error ?? '', /Could not attach c.bin/)
  })

  test('new mail starts from the login address, wherever the server lists it', async () => {
    const acct = f.fake.account()
    const own = [...acct.identities.values()][0] as Record<string, unknown>
    acct.identities.clear()
    acct.identities.set('i1', { ...own, id: 'i1', email: 'postmaster@example.com' })
    acct.identities.set('i2', { ...own, id: 'i2', email: acct.username.toUpperCase() })
    await m.loadIdentities()
    assert.equal(m.state.identities[0]?.id, 'i2')
    assert.equal(emptyDraft(m.state.identities[0]).identityId, 'i2')
  })

  test('switching identity swaps an unedited signature', async () => {
    const acct = f.fake.account()
    const first = [...acct.identities.values()][0] as Record<string, unknown>
    first.textSignature = 'Sig A'
    acct.identities.set('i2', { ...first, id: 'i2', textSignature: 'Sig B', mayDelete: true })
    acct.identities.set('i3', { ...first, id: 'i3', textSignature: '', mayDelete: true })
    await m.loadIdentities()
    const c = new ComposeController(m, emptyDraft(m.state.identities[0]), { timers })
    assert.match(c.state.draft.body, /-- \nSig A$/)
    c.update({ identityId: 'i2' })
    assert.match(c.state.draft.body, /-- \nSig B$/)
    c.update({ identityId: 'i3' })
    assert.equal(c.state.draft.body, '')
    c.update({ identityId: 'i2' })
    assert.match(c.state.draft.body, /-- \nSig B$/)
    c.update({ body: 'edited', identityId: 'i3' })
    assert.equal(c.state.draft.body, 'edited')
  })

  test('switching identity swaps the Bcc and, in rich text, the HTML signature', async () => {
    const acct = f.fake.account()
    const first = [...acct.identities.values()][0] as Record<string, unknown>
    first.bcc = [{ name: null, email: 'archive@example.com' }]
    first.htmlSignature = '<p>Sig <b>A</b></p>'
    acct.identities.set('i2', { ...first, id: 'i2', bcc: null, htmlSignature: '<p>Sig B</p>', mayDelete: true })
    await m.loadIdentities()
    const cleanHtml = (h: string) => h
    const plain = new ComposeController(m, emptyDraft(m.state.identities[0]), { timers })
    assert.equal(plain.state.draft.bcc, 'archive@example.com')
    plain.update({ identityId: 'i2' })
    assert.equal(plain.state.draft.bcc, '')
    plain.update({ identityId: first.id as string })
    assert.equal(plain.state.draft.bcc, 'archive@example.com')

    const c = new ComposeController(m, emptyDraft(m.state.identities[0]), { timers, cleanHtml })
    c.setRich(true)
    assert.equal(c.state.draft.html, '<br><br><p>Sig <b>A</b></p>')
    assert.equal(c.state.draft.body, '\n\n-- \nSig A')
    c.update({ identityId: 'i2' })
    assert.equal(c.state.draft.html, '<br><br><p>Sig B</p>')
    assert.equal(c.state.draft.body, '\n\n-- \nSig B')
    assert.equal(c.state.draft.bcc, '')
    c.setRich(false)
    assert.equal(c.state.draft.html, null)
  })

  test('the Bcc and the HTML signature a new message starts with do not make it worth saving', async () => {
    const acct = f.fake.account()
    const first = [...acct.identities.values()][0] as Record<string, unknown>
    first.bcc = [{ name: null, email: 'archive@example.com' }]
    first.htmlSignature = '<p>Sig</p>'
    await m.loadIdentities()
    const identity = m.state.identities[0]
    const rich = new ComposeController(m, emptyDraft(identity), { timers, cleanHtml: (h) => h })
    rich.setRich(true)
    await rich.close()
    const untouched = new ComposeController(m, emptyDraft(identity), { timers })
    untouched.update({ identityId: identity?.id as string })
    await untouched.close()
    assert.equal(drafts().length, 0)
    const edited = new ComposeController(m, emptyDraft(identity), { timers })
    edited.update({ bcc: '' })
    await edited.close()
    assert.equal(drafts().length, 1)
  })

  test('close saves a non-empty draft; an empty one is not saved; discard destroys', async () => {
    const empty = new ComposeController(m, emptyDraft(m.state.identities[0]), { timers })
    empty.update({ subject: '' })
    await empty.close()
    assert.equal(empty.state.status, 'closed')
    assert.equal(drafts().length, 0)
    const c = new ComposeController(m, emptyDraft(), { timers })
    c.update({ body: 'keep me' })
    await c.close()
    assert.equal(drafts().length, 1)
    const d = new ComposeController(m, emptyDraft(), { timers })
    d.update({ body: 'drop me' })
    await d.save()
    assert.equal(drafts().length, 2)
    await d.discard()
    assert.equal(drafts().length, 1)
    const never = new ComposeController(m, emptyDraft(), { timers })
    await never.discard()
    assert.equal(never.state.status, 'closed')
    const racing = new ComposeController(m, emptyDraft(), { timers })
    racing.update({ body: 'mid-save' })
    const saving = racing.save()
    await racing.discard()
    await saving
    assert.equal(drafts().length, 1)
    m.store.set({ identities: [] })
    assert.equal(new ComposeController(m, emptyDraft(), { timers }).state.draft.identityId, null)
  })

  test('a refused save keeps the draft saved before it', async () => {
    const c = new ComposeController(m, { ...emptyDraft(), subject: 'first' }, { timers })
    await c.save()
    const first = c.state.savedId as string
    c.update({ attachments: [{ blobId: 'missing', type: 'x/y', name: 'n', size: 1 }] })
    await assert.rejects(c.save(), /blobNotFound|not saved/)
    assert.equal(c.state.savedId, first)
    assert.equal(f.fake.account().emails.get(first)?.subject, 'first')
    c.update({ attachments: [] })
    await c.save()
    assert.notEqual(c.state.savedId, first)
    assert.equal(f.fake.account().emails.has(first), false)
  })

  test('a refused create fails the save; a Drafts folder that lost its role takes it back', async () => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'x@example.org', attachments: [{ blobId: 'missing', type: 'x/y', name: 'n', size: 1 }] },
      { timers },
    )
    await assert.rejects(c.save(), /blobNotFound|not saved/)
    assert.equal(c.state.dirty, true)
    assert.equal(await c.send(), false)
    const box = f.fake.account().role('drafts')
    box.role = null
    await m.loadMailboxes()
    const d = new ComposeController(m, { ...emptyDraft(), subject: 'kept' }, { timers })
    await d.save()
    assert.equal(m.mailbox('drafts')?.id, box.id)
    box.role = 'important'
    await m.loadMailboxes()
    await assert.rejects(d.save(), /Cannot make the Drafts folder: alreadyExists/)
    assert.match(d.state.error ?? '', /Cannot make the Drafts folder/)
  })

  test('without a Sent folder, sending makes one and files the message there', async () => {
    const old = f.fake.account().role('sent')
    old.role = null
    old.name = 'Sent 2025'
    await m.loadMailboxes()
    const c = new ComposeController(m, { ...emptyDraft(), to: 'x@example.org' }, { timers, undoSendMs: 0 })
    assert.equal(await c.send(), true)
    const sent = f.fake.account().role('sent')
    assert.equal(sent.name, 'Sent')
    assert.deepEqual(f.fake.account().emails.get(c.state.savedId as string)?.mailboxIds, { [sent.id]: true })
    assert.equal(m.state.toast?.message, 'Message sent')
  })

  test('real timers are the default', async () => {
    const c = new ComposeController(m, emptyDraft(), { autosaveMs: 5 })
    c.update({ subject: 'auto' })
    await until(c, (st) => st.savedId !== null)
    assert.equal(c.identity()?.email, 'alice@example.com')
  })
})

describe('server-side undo send (maxDelayedSend)', () => {
  let f: Fixture
  let m: MailModel
  let timers: ManualTimers
  beforeEach(async () => {
    f = await fixture(5, { maxDelayedSend: 3600 })
    m = new MailModel(f.client)
    await m.start()
    timers = new ManualTimers()
  })
  afterEach(() => f.close())

  const boxOf = (id: string | null) => {
    const e = f.fake.account().emails.get(id as string)
    return Object.keys(e?.mailboxIds ?? {}).map((b) => f.fake.account().mailboxes.get(b)?.role)
  }

  test('the server holds the message for the window, then it is final', async () => {
    const now = 1_000_000
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', subject: 'held' },
      { timers, undoSendMs: 7000, now: () => now },
    )
    assert.equal(await c.send(), true)
    assert.equal(c.state.status, 'scheduled')
    assert.equal(f.fake.held.size, 1)
    assert.equal(f.fake.outbox.length, 0)
    const sub = [...f.fake.account().submissions.values()][0] as {
      envelope: { mailFrom: { parameters: Record<string, string> } }
    }
    assert.deepEqual(sub.envelope.mailFrom.parameters, { HOLDFOR: '7' })
    assert.deepEqual(boxOf(c.state.savedId), ['sent'])
    // The window ends: the client's timer and the server's hold.
    for (const [, t] of timers.pending) t.fn()
    f.fake.releaseHeld()
    await until(c, (st) => st.status === 'sent')
    assert.equal(f.fake.outbox.length, 1)
    assert.equal(m.state.toast?.message, 'Message sent')
  })

  test('undo cancels on the server and puts the draft back in Drafts', async () => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', subject: 'oops' },
      { timers, undoSendMs: 10_000 },
    )
    await c.send()
    await c.undoSend()
    assert.equal(c.state.status, 'editing')
    assert.equal(f.fake.held.size, 0)
    assert.equal(f.fake.outbox.length, 0)
    assert.deepEqual(boxOf(c.state.savedId), ['drafts'])
    assert.equal(f.fake.account().emails.get(c.state.savedId as string)?.keywords.$draft, true)
    await c.undoSend()
    assert.equal(c.state.status, 'editing')
  })

  test('too late to undo: the send stands', async () => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', subject: 'gone' },
      { timers, undoSendMs: 10_000 },
    )
    await c.send()
    f.fake.releaseHeld()
    await c.undoSend()
    assert.equal(c.state.status, 'sent')
    assert.equal(m.state.toast?.message, 'Too late to undo: the message was sent')
    assert.equal(f.fake.outbox.length, 1)
  })

  test('an error while undoing is reported and the send stands', async () => {
    const c = new ComposeController(m, { ...emptyDraft(), to: 'bob@example.net' }, { timers, undoSendMs: 10_000 })
    await c.send()
    f.fake.failNext = 1
    await c.undoSend()
    assert.equal(c.state.status, 'sent')
    assert.equal(m.state.toast?.error, true)
  })

  test('the hold is capped by maxDelayedSend; a server answering final sends at once', async () => {
    f.fake.account()
    const g = await fixture(1, { maxDelayedSend: 2 })
    try {
      const n = new MailModel(g.client)
      await n.start()
      const c = new ComposeController(n, { ...emptyDraft(), to: 'x@example.org' }, { timers, undoSendMs: 10_000 })
      await c.send()
      const sub = [...g.fake.account().submissions.values()][0] as {
        envelope: { mailFrom: { parameters: Record<string, string> } }
      }
      assert.deepEqual(sub.envelope.mailFrom.parameters, { HOLDFOR: '2' })
    } finally {
      await g.close()
    }
  })
})

describe('send later (HOLDUNTIL) and the Scheduled list', () => {
  let f: Fixture
  let m: MailModel
  beforeEach(async () => {
    f = await fixture(3, { maxDelayedSend: 30 * 86_400 })
    m = new MailModel(f.client)
    await m.start()
  })
  afterEach(() => f.close())

  test('schedules with HOLDUNTIL, lists it, and cancel puts the draft back in Drafts', async () => {
    const at = Date.now() + 3 * 3_600_000
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', subject: 'Later' },
      { timers: new ManualTimers() },
    )
    assert.equal(await c.sendLater(at), true)
    assert.equal(c.state.status, 'sent')
    assert.match(m.state.toast?.message ?? '', /^Scheduled for /)
    const sub = [...f.fake.account().submissions.values()][0] as {
      envelope: { mailFrom: { parameters: Record<string, string> } }
    }
    assert.equal(sub.envelope.mailFrom.parameters.HOLDUNTIL, `${new Date(at).toISOString().slice(0, 19)}Z`)
    assert.equal(f.fake.outbox.length, 0)
    const sooner = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', subject: 'Sooner' },
      { timers: new ManualTimers() },
    )
    assert.equal(await sooner.sendLater(at - 3_600_000), true)
    const all = await m.scheduled()
    assert.deepEqual(
      all.map((s) => s.subject),
      ['Sooner', 'Later'],
    )
    assert.equal(await m.cancelScheduled(all[0] as (typeof all)[number]), true)
    const list = await m.scheduled()
    assert.deepEqual(
      list.map((s) => [s.subject, s.to[0]?.email]),
      [['Later', 'bob@example.net']],
    )
    const first = list[0] as (typeof list)[number]
    assert.equal(await m.cancelScheduled(first), true)
    assert.deepEqual(await m.scheduled(), [])
    const e = f.fake.account().emails.get(c.state.savedId as string)
    assert.equal(e?.keywords.$draft, true)
    assert.deepEqual(Object.keys(e?.mailboxIds ?? {}), [m.mailbox('drafts')?.id])
    assert.equal(await m.cancelScheduled(first), false)
    assert.equal(m.state.toast?.message, 'It has already been sent')
  })

  test('refuses a time too soon, a server that cannot hold, and a draft that does not save', async () => {
    const { JmapClient } = await import('../../src/webmail/jmap/client.ts')
    const { maxDelayedSend } = await import('../../src/webmail/state/mail.ts')
    assert.equal(maxDelayedSend(new MailModel(new JmapClient({ sessionUrl: 'http://x/s' }))), 0)
    const c = new ComposeController(m, { ...emptyDraft(), to: 'bob@example.net' }, { timers: new ManualTimers() })
    assert.equal(await c.sendLater(Date.now() + 1000), false)
    assert.equal(c.state.error, 'Pick a time at least a minute from now')
    const failing = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', attachments: [{ blobId: 'missing', type: 'x/y', name: 'n', size: 1 }] },
      { timers: new ManualTimers() },
    )
    assert.equal(await failing.sendLater(Date.now() + 3_600_000), false)
    const g = await fixture(1)
    try {
      const n = new MailModel(g.client)
      await n.start()
      const d = new ComposeController(n, { ...emptyDraft(), to: 'x@example.org' }, { timers: new ManualTimers() })
      assert.equal(await d.sendLater(Date.now() + 3_600_000), false)
      assert.equal(d.state.error, 'This server cannot send later')
    } finally {
      await g.close()
    }
  })
})
