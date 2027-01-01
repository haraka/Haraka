import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { bounded } from '@haraka/testing'
import { emptyDraft } from '../../src/webmail/compose.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { type ComposeWindow, ComposeWindows, dockCapacity } from '../../src/webmail/state/compose-windows.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { type Fixture, fixture } from './support/fixture.ts'
import { ManualTimers } from './support/manual-timers.ts'

describe('dockCapacity', () => {
  test('three windows need a wide screen; a narrow one still gets one', () => {
    assert.equal(dockCapacity(1400), 2)
    assert.equal(dockCapacity(1680), 2)
    assert.equal(dockCapacity(1900), 3)
    assert.equal(dockCapacity(1024), 1)
    assert.equal(dockCapacity(701), 1)
  })
})

describe('ComposeWindows', () => {
  let f: Fixture
  let m: MailModel
  let timers: ManualTimers
  let windows: ComposeWindows
  beforeEach(async () => {
    f = await fixture(5)
    m = new MailModel(f.client)
    await m.start()
    timers = new ManualTimers()
    windows = new ComposeWindows()
  })
  afterEach(() => f.close())

  const make = (subject: string, savedId: string | null = null) =>
    new ComposeController(m, { ...emptyDraft(), subject }, { timers, savedId })
  const open = (subject: string, layout: 'docked' | 'full' = 'docked') => {
    const res = windows.open(make(subject), layout)
    assert.equal(res.kind, 'opened')
    return res.window as ComposeWindow
  }
  const modes = () => windows.items.map((w) => `${w.c.state.draft.subject}:${w.mode}`)
  const focusedSubject = () => windows.focused?.c.state.draft.subject
  const drafts = () =>
    [...f.fake.account().emails.values()]
      .filter((e) => (m.mailbox('drafts')?.id as string) in e.mailboxIds)
      .map((e) => e.subject)

  test('windows open side by side in the order they were opened, the newest has the focus', () => {
    windows.setViewport({ narrow: false, capacity: 3 })
    open('A')
    open('B')
    assert.deepEqual(modes(), ['A:docked', 'B:docked'])
    assert.equal(focusedSubject(), 'B')
  })

  test('a window beyond the capacity folds the least recently used one', () => {
    windows.setViewport({ narrow: false, capacity: 2 })
    const a = open('A')
    open('B')
    windows.follow(a.id)
    open('C')
    assert.deepEqual(modes(), ['A:docked', 'B:minimized', 'C:docked'])
    assert.equal(focusedSubject(), 'C')
  })

  test('focusing a folded window opens it and folds the least recently used one', () => {
    windows.setViewport({ narrow: false, capacity: 2 })
    const a = open('A')
    open('B')
    open('C')
    assert.deepEqual(modes(), ['A:minimized', 'B:docked', 'C:docked'])
    const request = windows.store.get().request
    windows.focus(a.id)
    assert.deepEqual(modes(), ['A:docked', 'B:minimized', 'C:docked'])
    assert.equal(focusedSubject(), 'A')
    assert.equal(windows.store.get().request, request + 1, 'the window is asked to take the keyboard focus')
  })

  test('minimizing keeps the window and passes the focus to the most recently used open one', () => {
    windows.setViewport({ narrow: false, capacity: 3 })
    const a = open('A')
    const b = open('B')
    windows.minimize(b.id)
    assert.deepEqual(modes(), ['A:docked', 'B:minimized'])
    assert.equal(focusedSubject(), 'A')
    windows.minimize(a.id)
    assert.equal(windows.focused, undefined)
  })

  test('following the keyboard changes the focused window and nothing on screen', () => {
    const a = open('A')
    open('B')
    const before = windows.store.get().request
    windows.follow(a.id)
    assert.equal(focusedSubject(), 'A')
    assert.equal(windows.store.get().request, before)
    assert.deepEqual(modes(), ['A:docked', 'B:docked'])
  })

  test('at most six windows: a seventh opens nothing and brings the oldest folded one forward', () => {
    windows.setViewport({ narrow: false, capacity: 2 })
    for (const s of ['A', 'B', 'C', 'D', 'E', 'F']) open(s)
    assert.deepEqual(modes(), ['A:minimized', 'B:minimized', 'C:minimized', 'D:minimized', 'E:docked', 'F:docked'])
    const res = windows.open(make('G'), 'docked')
    assert.equal(res.kind, 'full')
    assert.equal(windows.items.length, 6)
    assert.equal(focusedSubject(), 'A')
    assert.deepEqual(modes(), ['A:docked', 'B:minimized', 'C:minimized', 'D:minimized', 'E:minimized', 'F:docked'])
  })

  test('the full pane holds one window: opening another closes the first and saves its draft', async () => {
    const a = make('kept')
    a.update({ to: 'bob@example.net' })
    windows.open(a, 'full')
    windows.open(make('next'), 'full')
    assert.deepEqual(modes(), ['next:full'])
    await until(a, (s) => s.status === 'closed')
    assert.deepEqual(drafts(), ['kept'])
  })

  test('a full pane leaves docked windows alone', () => {
    open('A')
    open('B', 'full')
    open('C', 'full')
    assert.deepEqual(modes(), ['A:docked', 'C:full'])
  })

  test('a phone-sized viewport always opens the full pane, one window at a time', async () => {
    windows.setViewport({ narrow: true, capacity: 1 })
    const a = make('first')
    a.update({ subject: 'first draft' })
    windows.open(a, 'docked')
    windows.open(make('second'), 'docked')
    assert.deepEqual(modes(), ['second:full'])
    await until(a, (s) => s.status === 'closed')
    assert.deepEqual(drafts(), ['first draft'])
  })

  test('narrowing the viewport keeps the focused window as the full pane and closes the rest, saving them', async () => {
    windows.setViewport({ narrow: false, capacity: 3 })
    const a = make('A')
    a.update({ subject: 'A saved' })
    windows.open(a, 'docked')
    open('B')
    const c = open('C')
    windows.minimize(c.id)
    windows.setViewport({ narrow: true, capacity: 1 })
    assert.deepEqual(modes(), ['B:full'])
    await until(a, (s) => s.status === 'closed')
    assert.deepEqual(drafts(), ['A saved'])
  })

  test('expand moves a window to the full pane and sends the window that held it back to the dock', () => {
    const a = open('A')
    const b = open('B')
    windows.expand(a.id)
    assert.deepEqual(modes(), ['A:full', 'B:docked'])
    windows.expand(b.id)
    assert.deepEqual(modes(), ['A:docked', 'B:full'])
    assert.equal(focusedSubject(), 'B')
    assert.equal(windows.window(b.id)?.c, b.c, 'the same compose: the draft is not touched')
  })

  test('a window goes when its compose is closed or sent, and the others stay', async () => {
    const a = open('A')
    const b = open('B')
    await a.c.discard()
    assert.deepEqual(modes(), ['B:docked'])
    assert.equal(windows.focused, windows.window(b.id))
  })

  test('remove takes a window off the screen without closing its compose', () => {
    const a = open('A')
    windows.remove(a.c)
    assert.deepEqual(modes(), [])
    assert.equal(a.c.state.status, 'editing')
    assert.equal(windows.focused, undefined)
  })

  test('a draft that is already in a window is focused, not opened twice', async () => {
    const a = make('from list', 'draft-1')
    windows.open(a, 'docked', 'draft-1')
    open('other')
    const again = windows.open(make('from list', 'draft-1'), 'docked', 'draft-1')
    assert.equal(again.kind, 'existing')
    assert.equal(windows.items.length, 2)
    assert.equal(focusedSubject(), 'from list')
    // each autosave replaces the saved Email: the list then names the new id, the window was opened from the old one
    a.update({ to: 'bob@example.net' })
    await a.save()
    const saved = a.state.savedId as string
    assert.notEqual(saved, 'draft-1')
    assert.equal(windows.open(make('from list', saved), 'docked', saved).kind, 'existing')
    assert.equal(windows.open(make('from list', 'draft-1'), 'docked', 'draft-1').kind, 'existing')
  })

  test('reopening the compose of an undone send focuses the window it still has', () => {
    const a = open('A')
    open('B')
    assert.equal(windows.open(a.c, 'docked').kind, 'existing')
    assert.equal(windows.items.length, 2)
    assert.equal(focusedSubject(), 'A')
  })

  test('saveAll saves every edited window and only those', async () => {
    const a = open('A')
    const b = open('B')
    a.c.update({ to: 'bob@example.net' })
    windows.saveAll()
    await until(a.c, (s) => s.savedId !== null && !s.saving)
    assert.equal(b.c.state.savedId, null)
    assert.deepEqual(drafts(), ['A'])
  })

  test('uploading is true while any window has an upload running', () => {
    const a = open('A')
    assert.equal(windows.uploading, false)
    a.c.store.set({ uploads: 1 })
    assert.equal(windows.uploading, true)
  })
})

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
