import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { bounded } from '@haraka/testing'
import { emptyDraft } from '../../src/webmail/compose.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { type PendingSend, PendingSends, shownSends } from '../../src/webmail/state/pending-sends.ts'
import { type Fixture, fixture } from './support/fixture.ts'
import { ManualTimers } from './support/manual-timers.ts'

const SENT_MS = 3000

/** Resolves when the pending sends satisfy `ok`: no wall-clock waits. */
function until(p: PendingSends, ok: (items: readonly PendingSend[]) => boolean): Promise<void> {
  if (ok(p.items)) return Promise.resolve()
  return bounded(
    new Promise((resolve) => {
      const off = p.store.subscribe(() => {
        if (!ok(p.items)) return
        off()
        resolve()
      })
    }),
    'the pending sends',
  )
}

describe('PendingSends', () => {
  let f: Fixture
  let m: MailModel
  let timers: ManualTimers
  let pending: PendingSends
  let reopened: ComposeController[]
  beforeEach(async () => {
    f = await fixture(5)
    m = new MailModel(f.client)
    await m.start()
    timers = new ManualTimers()
    reopened = []
    pending = new PendingSends({ reopen: (c) => reopened.push(c), timers, sentMs: SENT_MS })
  })
  afterEach(() => f.close())

  const compose = (subject: string, to = 'Bob <bob@example.net>') =>
    new ComposeController(m, { ...emptyDraft(), to, subject }, { timers, undoSendMs: 5000, announceSent: false })

  const phases = () => pending.items.map((i) => [i.c.state.draft.subject, i.phase])

  test('a send is listed at once, counts down while the undo window runs, then reads sent and goes', async () => {
    const c = compose('Budget', 'Ann <ann@example.net>, bob@example.net, carol@example.net')
    pending.start(c)
    assert.deepEqual(phases(), [['Budget', 'preparing']])
    assert.equal(pending.items[0]?.summary, 'To Ann, bob@example.net +1 · Budget')
    await until(pending, (items) => items[0]?.phase === 'scheduled')
    assert.equal(pending.items[0]?.sendAt, c.state.sendAt)
    assert.equal(f.fake.outbox.length, 0)

    timers.fire(5000)
    await until(pending, (items) => items[0]?.phase === 'sent')
    assert.equal(f.fake.outbox.length, 1)
    assert.equal(m.state.toast, null, 'the toast of the pending send says it, not a second one')

    timers.fire(SENT_MS)
    assert.deepEqual(pending.items, [])
    assert.ok(reopened.length === 0 && [].every((c, i) => reopened[i] === c))
  })

  test('an empty subject reads as no subject; with nobody in To the summary names Cc', async () => {
    pending.start(new ComposeController(m, { ...emptyDraft(), cc: 'Dee <dee@example.net>' }, { timers, undoSendMs: 0 }))
    assert.equal(pending.items[0]?.summary, 'To Dee · (no subject)')
  })

  test('with no undo window the send is only announced as sent', async () => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@example.net', subject: 'now' },
      { timers, undoSendMs: 0, announceSent: false },
    )
    pending.start(c)
    await until(pending, (items) => items[0]?.phase === 'sent')
    assert.equal(f.fake.outbox.length, 1)
    assert.equal(pending.items[0]?.sendAt, null)
  })

  test('undo before the window ends reopens the same controller with the draft untouched', async () => {
    const c = compose('Oops')
    await c.attach(new Blob(['abc'], { type: 'text/plain' }), 'a.txt')
    c.update({ cc: 'ann@example.net', bcc: 'dee@example.net', html: '<p><b>Hi</b></p>', body: 'Hi' })
    const before = structuredClone(c.state.draft)
    pending.start(c)
    await until(pending, (items) => items[0]?.phase === 'scheduled')
    const id = pending.items[0]?.id as number
    await pending.undo(id)
    assert.ok(reopened.length === 1 && [c].every((c, i) => reopened[i] === c))
    assert.deepEqual(c.state.draft, before)
    assert.equal(c.state.status, 'editing')
    assert.deepEqual(pending.items, [])
    assert.equal(f.fake.outbox.length, 0)
    timers.fire(5000)
    assert.equal(f.fake.outbox.length, 0, 'the window timer is gone')
  })

  test('undo after the window ended leaves the send standing', async () => {
    const c = compose('Late')
    pending.start(c)
    await until(pending, (items) => items[0]?.phase === 'scheduled')
    timers.fire(5000)
    await pending.undo(pending.items[0]?.id as number)
    await until(pending, (items) => items[0]?.phase === 'sent')
    assert.ok(reopened.length === 0 && [].every((c, i) => reopened[i] === c))
    assert.equal(f.fake.outbox.length, 1)
  })

  test('a send that fails shows why and stays until opened or dismissed', async () => {
    const c = compose('Broken')
    pending.start(c)
    await until(pending, (items) => items[0]?.phase === 'scheduled')
    f.fake.failNext = 1
    timers.fire(5000)
    await until(pending, (items) => items[0]?.phase === 'failed')
    assert.ok((pending.items[0]?.error ?? '') !== '')
    timers.fire(SENT_MS)
    assert.equal(pending.items.length, 1, 'a failure is not timed out')
    pending.openDraft(pending.items[0]?.id as number)
    assert.ok(reopened.length === 1 && [c].every((c, i) => reopened[i] === c))
    assert.deepEqual(pending.items, [])
    assert.equal(c.state.status, 'editing')
    assert.equal(f.fake.outbox.length, 0)
  })

  test('a draft that cannot be saved fails the same way, and can be dismissed', async () => {
    f.fake.failNext = 1
    pending.start(compose('Offline'))
    await until(pending, (items) => items[0]?.phase === 'failed')
    pending.dismiss(pending.items[0]?.id as number)
    assert.deepEqual(pending.items, [])
    assert.ok(reopened.length === 0 && [].every((c, i) => reopened[i] === c))
  })

  test('several sends run side by side, each on its own window; one failing leaves the others', async () => {
    const first = compose('One')
    const second = compose('Two')
    pending.start(first)
    await until(pending, (items) => items[0]?.phase === 'scheduled')
    pending.start(second)
    await until(pending, (items) => items.length === 2 && items.every((i) => i.phase === 'scheduled'))
    assert.deepEqual(phases(), [
      ['One', 'scheduled'],
      ['Two', 'scheduled'],
    ])
    await pending.undo(pending.items[0]?.id as number)
    assert.ok(reopened.length === 1 && [first].every((c, i) => reopened[i] === c))
    assert.deepEqual(phases(), [['Two', 'scheduled']])
    assert.equal(second.state.status, 'scheduled')
    timers.fire(5000)
    await until(pending, (items) => items[0]?.phase === 'sent')
    assert.deepEqual(
      f.fake.outbox.map((o) => o.subject),
      ['Two'],
    )
  })

  test('a click on a toast that has just gone does nothing', async () => {
    await pending.undo(99)
    pending.openDraft(99)
    pending.dismiss(99)
    assert.ok(reopened.length === 0 && [].every((c, i) => reopened[i] === c))
  })

  test('undoLatest takes the newest send still in its window, and says when there is none', async () => {
    assert.equal(await pending.undoLatest(), false)
    const first = compose('One')
    const second = compose('Two')
    const third = compose('Three')
    for (const c of [first, second, third]) {
      pending.start(c)
      await until(pending, (items) => items.every((i) => i.phase === 'scheduled'))
    }
    await until(pending, (items) => items.length === 3)
    // the newest has already gone out
    const gone = pending.items[2]
    assert.ok(gone !== undefined)
    gone.c.store.set({ status: 'sent' })
    assert.equal(await pending.undoLatest(), true)
    assert.ok(reopened.length === 1 && [second].every((c, i) => reopened[i] === c))
    assert.equal(await pending.undoLatest(), true)
    assert.ok(reopened.length === 2 && [second, first].every((c, i) => reopened[i] === c))
    assert.equal(await pending.undoLatest(), false)
  })
})

describe('shownSends', () => {
  const item = (id: number, phase: PendingSend['phase']) => ({ id, phase }) as PendingSend

  test('up to three show, oldest first; the rest are counted', () => {
    const items = [1, 2, 3, 4, 5].map((id) => item(id, 'scheduled'))
    const { shown, hidden } = shownSends(items)
    assert.deepEqual(
      shown.map((i) => i.id),
      [3, 4, 5],
    )
    assert.equal(hidden, 2)
    assert.deepEqual(shownSends(items.slice(0, 3)).hidden, 0)
  })

  test('a failure is never collapsed away', () => {
    const items = [
      item(1, 'failed'),
      item(2, 'scheduled'),
      item(3, 'scheduled'),
      item(4, 'scheduled'),
      item(5, 'scheduled'),
    ]
    const { shown, hidden } = shownSends(items)
    assert.deepEqual(
      shown.map((i) => i.id),
      [1, 4, 5],
    )
    assert.equal(hidden, 2)
  })
})
