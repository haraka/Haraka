import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { bounded } from '@haraka/testing'
import { JmapError } from '../../src/webmail/jmap/client.ts'
import type { Email, StateChange } from '../../src/webmail/jmap/types.ts'
import {
  applyPatch,
  applyQueryChanges,
  errorText,
  inversePatch,
  MailModel,
  PAGE,
} from '../../src/webmail/state/mail.ts'
import { type Fixture, fixture } from './support/fixture.ts'
import type { FakeEmail } from './support/jmap-fake.ts'

const incoming = (subject: string, extra: Partial<FakeEmail> = {}) => ({
  keywords: {},
  receivedAt: new Date('2026-11-29T10:00:00Z').toISOString(),
  sentAt: new Date('2026-11-29T10:00:00Z').toISOString(),
  messageId: [`${subject.replace(/\W/g, '')}@x`],
  inReplyTo: null,
  references: null,
  from: [{ name: 'Zed', email: 'zed@example.net' }],
  to: [{ name: null, email: 'alice@example.com' }],
  cc: [],
  bcc: [],
  replyTo: null,
  subject,
  text: `body of ${subject}`,
  html: null,
  attachments: [],
  ...extra,
})

describe('MailModel', () => {
  let f: Fixture
  let m: MailModel
  beforeEach(async () => {
    f = await fixture(130)
    m = new MailModel(f.client, { now: () => new Date('2026-11-29T12:00:00Z') })
    await m.start()
  })
  afterEach(() => f.close())

  const box = (role: string) => m.mailbox(role)?.id as string

  test('start loads folders, identities and the first inbox page', () => {
    const s = m.state
    assert.equal(s.status, 'ready')
    assert.equal(s.tree[0]?.mailbox.role, 'inbox')
    assert.equal(s.identities[0]?.email, 'alice@example.com')
    assert.equal(s.view.mailboxId, box('inbox'))
    assert.ok(s.list.total > PAGE)
    assert.equal(s.list.ids.filter(Boolean).length, PAGE)
    const row = m.row(0)
    assert.ok(row !== undefined && row.count >= 1)
    assert.equal(m.row(PAGE + 1), undefined)
  })

  test('quota: storage used and limit, refreshed on a Quota push; none without the capability', async () => {
    assert.equal(m.state.quota?.limit, 2 ** 30)
    const before = m.state.quota?.used ?? 0
    f.fake.deliver('alice@example.com', incoming('Bigger mailbox'))
    await m.applyChange({ '@type': 'StateChange', changed: { [f.client.accountId]: { Quota: '1' } } })
    assert.ok((m.state.quota?.used ?? 0) > before)
    const g = await fixture(1, { quota: false })
    try {
      const n = new MailModel(g.client)
      await n.start()
      assert.equal(n.state.quota, null)
    } finally {
      await g.close()
    }
  })

  test('ensureRange loads later pages once, and nothing past the end', async () => {
    const total = m.state.list.total
    await Promise.all([m.ensureRange(PAGE, total + 10), m.ensureRange(PAGE, PAGE + 1)])
    assert.equal(m.state.list.ids.filter(Boolean).length, total)
    assert.ok(m.row(total - 1) !== undefined)
  })

  test('the inbox list collapses threads: rows are thread representatives', async () => {
    await m.ensureRange(0, m.state.list.total)
    const reps = m.state.list.ids as string[]
    const threads = new Set(reps.map((id) => m.emails.get(id)?.threadId))
    assert.equal(threads.size, reps.length)
    assert.ok(reps.some((_, i) => (m.row(i)?.count ?? 0) > 1))
  })

  test('cursor moves with j/k and opens the next thread when one is open', async () => {
    await m.moveCursor(1)
    const first = m.state.list.ids[0] as string
    assert.equal(m.state.cursor, first)
    await m.moveCursor(1)
    assert.equal(m.state.cursor, m.state.list.ids[1])
    await m.moveCursor(-5)
    assert.equal(m.state.cursor, first)
    await m.openThread(first)
    await m.moveCursor(1)
    const second = m.state.list.ids[1] as string
    assert.equal(m.state.open?.threadId, m.emails.get(second)?.threadId)
    // u right after j: the closed thread stays closed
    const moving = m.moveCursor(1)
    m.closeThread()
    await moving
    assert.equal(m.state.open, null)
    assert.equal(m.state.cursor, m.state.list.ids[2])
  })

  test('opening a thread loads bodies and marks it read on the server', async () => {
    await m.ensureRange(0, m.state.list.total)
    const i = m.state.list.ids.findIndex((_, n) => m.row(n)?.unread)
    const rep = m.state.list.ids[i] as string
    const opening = m.openThread(rep)
    assert.equal(m.state.open?.loading, true)
    const ready = await m.threadReady()
    await opening
    assert.equal(ready?.loading, false)
    assert.equal(await m.threadReady(), m.state.open)
    const open = m.state.open
    assert.ok(open !== null && !open.loading)
    const last = m.emails.get(open.emailIds.at(-1) as string) as Email
    assert.ok(last.bodyValues !== undefined)
    assert.equal(m.row(i)?.unread, false)
    for (const id of open.emailIds) assert.equal(f.fake.account().emails.get(id)?.keywords.$seen, true)
    assert.ok(open.unread.length > 0 && open.unread.every((id) => open.emailIds.includes(id)))
    m.closeThread()
    assert.equal(m.state.open, null)
  })

  test('bodies stay cached only for the open thread', async () => {
    const withBodies = () => [...m.emails.values()].filter((e) => e.bodyValues !== undefined).map((e) => e.threadId)
    const [a, b] = m.state.list.ids as string[]
    await m.openThread(a as string)
    const threadA = m.state.open?.threadId
    assert.ok(withBodies().length > 0 && withBodies().every((t) => t === threadA))
    await m.latestMessage(b as string)
    await m.openThread(b as string)
    const threadB = m.state.open?.threadId
    assert.notEqual(threadB, threadA)
    assert.ok(withBodies().length > 0 && withBodies().every((t) => t === threadB))
    assert.equal(m.emails.get(a as string)?.subject !== undefined, true, 'the list properties stay')
    m.closeThread()
    assert.deepEqual(withBodies(), [])
    await m.openThread(a as string)
    await m.destroy([a as string])
    await m.setView({ mailboxId: box('trash'), search: '' })
    assert.deepEqual(withBodies(), [])
  })

  test('list options: tabs, sort and grouping reload the list; actions follow the grouping', async () => {
    await m.setOptions({ tab: 'unread' })
    await m.ensureRange(0, m.state.list.total)
    assert.ok(m.state.list.total > 0)
    for (let i = 0; i < m.state.list.total; i++) assert.equal(m.row(i)?.unread, true)
    await m.setOptions({ tab: 'flagged' })
    const flagged = m.state.list.total
    await m.setOptions({ tab: 'all' })
    await m.toggleFlag([m.state.list.ids[0] as string])
    await m.setOptions({ tab: 'flagged' })
    assert.equal(m.state.list.total, flagged + 1)
    const sender = m.row(0)?.email.from?.[0]?.email as string
    await m.setOptions({ tab: 'vip', vips: [sender] })
    await m.ensureRange(0, m.state.list.total)
    for (let i = 0; i < m.state.list.total; i++) assert.equal(m.row(i)?.email.from?.[0]?.email, sender)
    await m.setOptions({ vips: [] })
    assert.equal(m.state.list.total, 0)

    await m.setOptions({ tab: 'all', sort: 'oldest' })
    const first = m.row(0)?.email.receivedAt as string
    await m.setOptions({ sort: 'newest' })
    assert.ok((m.row(0)?.email.receivedAt as string) > first)
    for (const sort of ['sender', 'subject', 'largest'] as const) {
      await m.setOptions({ sort })
      assert.ok(m.row(0) !== undefined)
    }
    await m.setOptions({ sort: 'newest' })

    const grouped = m.state.list.total
    await m.setOptions({ threads: false })
    assert.ok(m.state.list.total > grouped)
    await m.ensureRange(0, m.state.list.total)
    const i = m.state.list.ids.findIndex(
      (id) => (m.threads.get(m.emails.get(id as string)?.threadId ?? '')?.length ?? 0) > 1,
    )
    const rep = m.state.list.ids[i] as string
    assert.equal(m.row(i)?.count, 1)
    assert.deepEqual(m.threadEmails([rep]), [rep])
    await m.archive([rep])
    assert.equal(m.state.canUndo, true)
    assert.deepEqual(Object.keys(f.fake.account().emails.get(rep)?.mailboxIds ?? {}), [box('archive')])
    const sibling = (m.threads.get(m.emails.get(rep)?.threadId ?? '') ?? []).find((x) => x !== rep) as string
    assert.notDeepEqual(Object.keys(f.fake.account().emails.get(sibling)?.mailboxIds ?? {}), [box('archive')])
    await m.undo()
    assert.equal(m.state.canUndo, false)
  })

  test('recentWith: the newest conversations with an address, from or to it; none for no address', async () => {
    const found = await m.recentWith(['carol@example.org'], 3)
    assert.equal(found.length, 3)
    for (const e of found)
      assert.ok([...(e.from ?? []), ...(e.to ?? []), ...(e.cc ?? [])].some((a) => a.email === 'carol@example.org'))
    assert.ok((found[0]?.receivedAt ?? '') >= (found[2]?.receivedAt ?? ''))
    assert.deepEqual(await m.recentWith([]), [])
  })

  test('latestMessage: the newest non-draft of a thread with its bodies, without opening or marking it read', async () => {
    await m.ensureRange(0, m.state.list.total)
    const i = m.state.list.ids.findIndex((_, n) => (m.row(n)?.count ?? 0) > 1 && m.row(n)?.unread)
    const rep = m.state.list.ids[i] as string
    const last = await m.latestMessage(rep)
    assert.ok(last !== undefined && last.bodyValues !== undefined)
    assert.equal(last.threadId, m.emails.get(rep)?.threadId)
    assert.equal(m.state.open, null)
    assert.equal(m.row(i)?.unread, true)
    assert.equal(await m.latestMessage('nope'), undefined)
  })

  test('opening an uncached or vanished message', async () => {
    const e = f.fake.deliver('alice@example.com', incoming('Deep link'))
    await m.openThread(e.id)
    assert.equal(m.state.open?.threadId, e.threadId)
    await m.openThread('nope')
    assert.match(m.state.toast?.message ?? '', /no longer exists/)
  })

  test('selection: toggle, shift-range, all, clear; targets prefer the selection', () => {
    const ids = m.state.list.ids as string[]
    m.select('toggle', ids[2] as string)
    m.select('range', ids[5] as string)
    assert.deepEqual([...m.state.selected].sort(), ids.slice(2, 6).sort())
    m.select('toggle', ids[3] as string)
    assert.equal(m.state.selected.has(ids[3] as string), false)
    assert.deepEqual(m.targets().sort(), [ids[2], ids[4], ids[5]].sort())
    m.clearSelection()
    m.select('range', 'not-loaded')
    assert.deepEqual([...m.state.selected], ['not-loaded'])
    m.selectAll()
    assert.equal(m.state.selected.size, PAGE)
    m.clearSelection()
    m.setCursor(ids[0] as string)
    assert.deepEqual(m.targets(), [ids[0]])
    m.setCursor(null)
    assert.deepEqual(m.targets(), [])
  })

  test('Shift+Down/Up extends from the anchor, else from the cursor row; a click anchors anew', async () => {
    const ids = m.state.list.ids as string[]
    await m.extendSelection(1)
    assert.deepEqual([...m.state.selected], [ids[0]])
    m.select('click', ids[3] as string)
    await m.extendSelection(1)
    await m.extendSelection(1)
    assert.deepEqual([...m.state.selected].sort(), ids.slice(3, 6).sort())
    await m.extendSelection(-1)
    await m.extendSelection(-1)
    await m.extendSelection(-1)
    assert.deepEqual([...m.state.selected].sort(), ids.slice(2, 4).sort())
    assert.equal(m.state.cursor, ids[2])
    m.clearSelection()
    m.store.set({ anchor: null })
    await m.extendSelection(1)
    assert.deepEqual([...m.state.selected].sort(), ids.slice(2, 4).sort())
    m.clearSelection()
    m.store.set({ cursor: null, anchor: null })
    await m.extendSelection(-1)
    assert.deepEqual([...m.state.selected], [ids[0]])
  })

  test('flag toggles on the latest message, unflag clears the thread; undo restores', async () => {
    await m.ensureRange(0, m.state.list.total)
    const i = m.state.list.ids.findIndex((_, n) => (m.row(n)?.count ?? 0) > 1 && !m.row(n)?.flagged)
    const rep = m.state.list.ids[i] as string
    await m.toggleFlag([rep])
    assert.equal(m.row(i)?.flagged, true)
    const flagged = m.threadEmails([rep]).filter((id) => f.fake.account().emails.get(id)?.keywords.$flagged)
    assert.equal(flagged.length, 1)
    assert.match(m.state.toast?.message ?? '', /Flagged 1 conversation/)
    await m.toggleFlag([rep])
    assert.equal(m.row(i)?.flagged, false)
    await m.undo()
    assert.equal(m.row(i)?.flagged, true)
    assert.equal(m.state.toast?.message, 'Undone')
  })

  test('toggleRead and setKeyword on the cursor', async () => {
    m.setCursor(m.state.list.ids[0] as string)
    const before = m.row(0)?.unread
    await m.toggleRead()
    assert.equal(m.row(0)?.unread, !before)
    await m.setKeyword(m.targets(), '$custom', true)
    assert.match(m.state.toast?.message ?? '', /Updated/)
    await m.toggleFlag([])
  })

  test('archive moves the thread out of the view, advances the open thread, and undo brings it back', async () => {
    const ids = m.state.list.ids as string[]
    const total = m.state.list.total
    const rep = ids[0] as string
    await m.openThread(rep)
    await m.archive([rep])
    assert.equal(m.state.list.total, total - 1)
    assert.equal(m.state.list.ids.includes(rep), false)
    assert.equal(m.state.cursor, ids[1])
    for (const id of m.threadEmails([rep]))
      assert.ok(box('archive') in (f.fake.account().emails.get(id)?.mailboxIds ?? {}))
    await m.undo()
    assert.equal(m.state.list.ids.includes(rep), true)
    assert.equal(m.state.list.total, total)
  })

  test('delete moves to Trash; in Trash it destroys; spam moves to Junk', async () => {
    const rep = m.state.list.ids[0] as string
    const threadIds = m.threadEmails([rep], true)
    await m.remove([rep])
    for (const id of threadIds) assert.ok(box('trash') in (f.fake.account().emails.get(id)?.mailboxIds ?? {}))
    await m.setView({ mailboxId: box('trash'), search: '' })
    assert.ok(m.state.list.ids.includes(rep))
    m.setCursor(rep)
    await m.remove()
    for (const id of threadIds) assert.equal(f.fake.account().emails.has(id), false)
    assert.match(m.state.toast?.message ?? '', /for good/)
    await m.destroy([])
    await m.setView({ mailboxId: box('inbox'), search: '' })
    const next = m.state.list.ids[0] as string
    await m.markSpam([next])
    assert.ok(box('junk') in (f.fake.account().emails.get(next)?.mailboxIds ?? {}))
  })

  test('Delete means Delete forever in Trash and Junk only', async () => {
    assert.equal(m.removeDestroys(), false)
    await m.setView({ mailboxId: box('trash'), search: '' })
    assert.equal(m.removeDestroys(), true)
    await m.setView({ mailboxId: box('junk'), search: '' })
    assert.equal(m.removeDestroys(), true)
  })

  test('in a search, Delete follows the folders of the messages found, not the folder the search began in', async () => {
    const rep = m.state.list.ids[0] as string
    await m.remove([rep])
    await m.setView({ mailboxId: box('trash'), search: 'in:inbox' })
    const inInbox = m.state.list.ids[0] as string
    assert.equal(m.removeDestroys([inInbox]), false)
    await m.remove([inInbox])
    for (const id of m.threadEmails([inInbox]))
      assert.ok(box('trash') in (f.fake.account().emails.get(id)?.mailboxIds ?? {}))
    await m.setView({ mailboxId: box('inbox'), search: 'in:trash' })
    const trashed = m.state.list.ids[0] as string
    assert.equal(m.removeDestroys([trashed]), true)
    assert.equal(m.removeDestroys([trashed, inInbox]), true)
    await m.remove([trashed])
    assert.equal(f.fake.account().emails.has(trashed), false)
  })

  test('a push that removes a selected conversation drops it from the selection', async () => {
    const ids = m.state.list.ids as string[]
    m.select('toggle', ids[1] as string)
    m.select('toggle', ids[2] as string)
    m.select('toggle', ids[3] as string)
    for (const id of m.threadEmails([ids[2] as string], true)) f.fake.account().destroyEmail(id)
    await m.resync()
    assert.equal(m.state.list.ids.includes(ids[2]), false)
    assert.deepEqual([...m.state.selected].sort(), [ids[1], ids[3]].sort())
    assert.deepEqual([...m.state.rangeBase].sort(), [ids[1], ids[3]].sort())
  })

  test('moving the only/last row clears the cursor; moving to the same folder does nothing', async () => {
    await m.setView({ mailboxId: box('inbox'), search: 'subject:"Invoice"' })
    const reps = m.state.list.ids as string[]
    m.setCursor(reps[0] as string)
    await m.move(reps, box('archive'))
    assert.equal(m.state.cursor, null)
    assert.equal(m.state.list.total, 0)
    await m.setView({ mailboxId: box('inbox'), search: '' })
    const toast = m.state.toast
    await m.move([m.state.list.ids[0] as string], box('inbox'))
    assert.equal(m.state.toast, toast)
  })

  test('missing Archive/Junk folders and a refused update are reported, and the local change reverted', async () => {
    const a = f.fake.account()
    for (const role of ['archive', 'junk']) {
      const mb = a.role(role)
      mb.role = null
    }
    await m.loadMailboxes()
    await m.archive([m.state.list.ids[0] as string])
    assert.equal(m.state.toast?.message, 'There is no Archive folder')
    await m.markSpam([m.state.list.ids[0] as string])
    assert.equal(m.state.toast?.message, 'There is no Junk folder')
    const rep = m.state.list.ids[0] as string
    const before = m.row(0)?.unread
    f.fake.failNext = 1
    await m.toggleRead([rep])
    assert.equal(m.row(0)?.unread, before)
    assert.equal(m.state.toast?.error, true)
    const total = m.state.list.total
    f.fake.failNext = 1
    await m.move([rep], box('trash'))
    assert.equal(m.state.list.total, total)
  })

  test('a server notUpdated rejects the mutation', async () => {
    const rep = m.state.list.ids[0] as string
    f.fake.account().emails.delete(rep)
    await m.setKeyword([rep], '$seen', !m.emails.get(rep)?.keywords.$seen, { thread: false })
    assert.equal(m.state.toast?.error, true)
    assert.match(m.state.toast?.message ?? '', /not updated/)
  })

  test('a partly refused update keeps what the server applied and can undo it', async () => {
    const [gone, kept] = m.state.list.ids as string[]
    const flagged = (id: string) => m.emails.get(id)?.keywords.$flagged === true
    const [goneBefore, keptBefore] = [flagged(gone as string), flagged(kept as string)]
    f.fake.account().emails.delete(gone as string)
    await m.setKeyword([gone as string, kept as string], '$flagged', true, { thread: false })
    assert.deepEqual([flagged(gone as string), flagged(kept as string)], [goneBefore, true])
    assert.equal(f.fake.account().emails.get(kept as string)?.keywords.$flagged, true)
    assert.equal(m.state.toast?.error, true)
    assert.match(m.state.toast?.message ?? '', /1 not updated/)
    assert.equal(m.state.canUndo, true)
    await m.undo()
    assert.equal(flagged(kept as string), keptBefore)
    assert.equal(f.fake.account().emails.get(kept as string)?.keywords.$flagged === true, keptBefore)
    // an undo the server refuses says so
    await m.setKeyword([kept as string], '$flagged', !keptBefore, { thread: false })
    f.fake.account().emails.delete(kept as string)
    await m.undo()
    assert.deepEqual([m.state.toast?.message, m.state.toast?.error], ['1 not updated', true])
  })

  test('a partly refused move reloads the list from the server', async () => {
    const [gone, kept] = m.state.list.ids as string[]
    const total = m.state.list.total
    f.fake.account().emails.delete(gone as string)
    await m.move([gone as string, kept as string], box('trash'))
    assert.match(m.state.toast?.message ?? '', /1 not updated/)
    assert.equal(m.state.list.ids.includes(kept), false)
    assert.equal(m.state.list.total, total - 2)
  })

  test('undo that fails is reported', async () => {
    const rep = m.state.list.ids[0] as string
    await m.toggleFlag([rep])
    f.fake.failNext = 1
    await m.undo()
    assert.equal(m.state.toast?.error, true)
  })

  test('folders: create, rename, refuse duplicates, delete only when empty', async () => {
    const id = (await m.createMailbox('Projects')) as string
    assert.ok(m.state.mailboxes.some((x) => x.id === id && x.name === 'Projects'))
    assert.equal(await m.createMailbox('Projects'), undefined)
    assert.match(m.state.toast?.message ?? '', /alreadyExists/)
    assert.equal(await m.updateMailbox(id, { name: 'Work' }), true)
    assert.equal(m.state.mailboxes.find((x) => x.id === id)?.name, 'Work')
    assert.equal(await m.updateMailbox('nope', { name: 'x' }), false)
    await m.move([m.state.list.ids[0] as string], id)
    await m.setView({ mailboxId: id, search: '' })
    assert.equal(await m.destroyMailbox(id), false)
    assert.equal(m.state.toast?.message, 'The folder is not empty')
    assert.equal(await m.destroyMailbox(box('inbox')), false)
    await m.destroy(m.state.list.ids as string[])
    assert.equal(await m.destroyMailbox(id), true)
    assert.equal(m.state.view.mailboxId, box('inbox'))
    const other = (await m.createMailbox('Empty')) as string
    assert.equal(await m.destroyMailbox(other), true)
  })

  test('search views: free text, in:, and errors', async () => {
    await m.setView({ mailboxId: box('inbox'), search: 'report' })
    await bounded(
      new Promise<void>((resolve) => {
        if (m.row(0)?.snippet) return resolve()
        const off = m.store.subscribe(() => {
          if (m.row(0)?.snippet === undefined) return
          off()
          resolve()
        })
      }),
      'the first search snippet',
    )
    assert.match(`${m.row(0)?.snippet?.subject ?? ''} ${m.row(0)?.snippet?.preview ?? ''}`, /<mark>report<\/mark>/i)
    await m.setView({ mailboxId: box('inbox'), search: 'from:carol' })
    assert.ok(m.state.list.total > 0)
    for (let i = 0; i < Math.min(5, m.state.list.total); i++)
      assert.match(m.row(i)?.email.from?.[0]?.email ?? '', /carol/)
    assert.deepEqual(m.filterFor({ mailboxId: null, search: '' }), { filter: null, errors: [] })
    assert.deepEqual(m.filterFor({ mailboxId: 'x', search: 'in:nowhere' }).errors, ['no folder "nowhere"'])
    const scoped = m.filterFor({ mailboxId: 'x', search: 'in:archive' })
    assert.deepEqual(scoped.filter, { inMailbox: box('archive') })
    await m.setView({ mailboxId: box('inbox'), search: 'in:archive' })
    assert.ok(m.state.list.total > 0)
    await m.setView({ mailboxId: box('inbox'), search: 'in:nowhere' })
    await m.ensureRange(0, PAGE)
    assert.deepEqual([m.state.list.total, m.state.list.loaded, m.state.list.errors], [0, true, ['no folder "nowhere"']])
  })

  test('a push applies new mail, flag changes and folder counts', async () => {
    const changes: StateChange[] = []
    const ac = new AbortController()
    let opened!: () => void
    const open = new Promise<void>((r) => {
      opened = r
    })
    let gotTwo!: () => void
    const two = new Promise<void>((r) => {
      gotTwo = r
    })
    const pushing = f.client.push(
      (c) => {
        changes.push(c)
        if (changes.length === 2) gotTwo()
      },
      ac.signal,
      { onOpen: () => opened() },
    )
    await open
    const total = m.state.list.total
    const unread = m.mailbox('inbox')?.unreadThreads ?? 0
    const e = f.fake.deliver('alice@example.com', incoming('Brand new'))
    const first = m.state.list.ids[1] as string
    const fe = f.fake.account().emails.get(first) as FakeEmail
    fe.keywords = { ...fe.keywords, $flagged: true }
    f.fake.account().bump('Email', first, 'updated')
    f.fake.notify(f.fake.account(), { ...f.fake.account().state, Email: 0 })
    await two
    ac.abort()
    await pushing
    for (const c of changes) await m.applyChange(c)
    assert.equal(m.state.list.ids[0], e.id)
    assert.equal(m.state.list.total, total + 1)
    assert.equal(m.mailbox('inbox')?.unreadThreads, unread + 1)
    assert.equal(m.emails.get(first)?.keywords.$flagged, true)
    await m.applyChange({ '@type': 'StateChange', changed: { other: { Email: '1' } } })
    await m.applyChange({ '@type': 'StateChange', changed: { [f.client.accountId]: { Identity: '9' } } })
  })

  test('resync updates the open thread when a reply arrives', async () => {
    const rep = m.state.list.ids[0] as string
    await m.openThread(rep)
    const email = m.emails.get(rep) as Email
    const reply = f.fake.deliver(
      'alice@example.com',
      incoming('Re: x', { inReplyTo: [...(email.messageId ?? [])], references: [...(email.messageId ?? [])] }),
    )
    assert.equal(reply.threadId, email.threadId)
    await m.resync()
    assert.ok(m.state.open?.emailIds.includes(reply.id))
    assert.ok(m.emails.get(reply.id)?.bodyValues !== undefined)
    // The open thread vanished:
    for (const id of m.state.open?.emailIds ?? []) f.fake.account().destroyEmail(id)
    await m.resync()
    assert.equal(m.state.open, null)
  })

  test('resync falls back to a reload when the server cannot calculate changes', async () => {
    const acct = f.fake.account()
    acct.querySnapshots.clear()
    f.fake.deliver('alice@example.com', incoming('After snapshot loss'))
    await m.resync()
    assert.equal(m.row(0)?.email.subject, 'After snapshot loss')
    acct.state.Email = 0
    await m.resync()
    assert.ok(m.state.list.total > 0)
  })

  test('a reload after cannotCalculateChanges drops the conversations that are gone from the selection', async () => {
    const ids = m.state.list.ids as string[]
    m.select('toggle', ids[1] as string)
    m.select('toggle', ids[2] as string)
    for (const id of m.threadEmails([ids[2] as string], true)) f.fake.account().destroyEmail(id)
    f.fake.account().querySnapshots.clear()
    await m.resync()
    assert.equal(m.state.list.ids.includes(ids[2]), false)
    assert.deepEqual([...m.state.selected], [ids[1]])
    assert.deepEqual([...m.state.rangeBase], [ids[1]])
  })

  test('resync refreshes folder counts for mail delivered while no push arrived', async () => {
    const inbox = m.mailbox('inbox')?.unreadEmails ?? 0
    f.fake.deliver('alice@example.com', incoming('While offline'))
    f.fake.deliver('alice@example.com', incoming('Also while offline'))
    assert.equal(m.mailbox('inbox')?.unreadEmails, inbox)
    await m.resync()
    assert.equal(m.mailbox('inbox')?.unreadEmails, inbox + 2)
  })

  test('a push naming Mailbox and Email loads the folders once', async () => {
    const realCall = f.client.call.bind(f.client)
    let loads = 0
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'Mailbox/get') loads++
      return realCall(method, args)
    }) as typeof f.client.call
    f.fake.deliver('alice@example.com', incoming('Live push'))
    const changed = { Mailbox: '2', Email: '2', Thread: '2', EmailDelivery: '2' }
    await m.applyChange({ '@type': 'StateChange', changed: { [f.client.accountId]: changed } })
    f.client.call = realCall as typeof f.client.call
    assert.equal(loads, 1)
    assert.equal(m.row(0)?.email.subject, 'Live push')
  })

  test('applyChange reports errors in a toast', async () => {
    f.fake.failNext = 5
    await m.applyChange({ '@type': 'StateChange', changed: { [f.client.accountId]: { Mailbox: '99' } } })
    assert.equal(m.state.toast?.error, true)
  })

  test('a failed page load is reported and can be retried', async () => {
    f.fake.failNext = 1
    await m.setView({ mailboxId: box('archive'), search: '' })
    assert.equal(m.state.toast?.error, true)
    assert.equal(m.state.list.loaded, true)
    await m.ensureRange(0, PAGE)
    assert.ok(m.state.list.total > 0)
  })

  test('openThread failure clears the reading pane', async () => {
    const rep = m.state.list.ids[0] as string
    f.fake.failNext = 1
    await m.openThread(rep)
    assert.equal(m.state.open, null)
    assert.equal(m.state.toast?.error, true)
  })

  test('races and edge paths: a newer view or thread wins; empty lists; ids outside the list', async () => {
    const first = m.setView({ mailboxId: box('archive'), search: '' })
    await m.setView({ mailboxId: box('inbox'), search: '' })
    await first
    assert.equal(m.state.view.mailboxId, box('inbox'))
    assert.ok(m.state.list.ids.every((id) => id === undefined || box('inbox') in (m.emails.get(id)?.mailboxIds ?? {})))
    const [a, b] = m.state.list.ids as string[]
    const slow = m.openThread(a as string)
    await m.openThread(b as string)
    await slow
    assert.equal(m.state.open?.threadId, m.emails.get(b as string)?.threadId)
    assert.deepEqual(m.targets(), [b])
    // A thread opened from elsewhere (not in this list): j moves from the cursor.
    const elsewhere = f.fake.deliver('alice@example.com', { ...incoming('Elsewhere'), mailbox: 'archive' })
    m.setCursor(a as string)
    await m.openThread(elsewhere.id)
    m.setCursor(a as string)
    await m.moveCursor(1)
    assert.equal(m.state.cursor, b)
    m.store.set({ anchor: null })
    m.select('range', a as string)
    assert.deepEqual([...m.state.selected], [a])
    await m.toggleFlag(['not-in-list'])
    await m.setView({ mailboxId: box('trash'), search: '' })
    await m.moveCursor(1)
    assert.equal(m.state.cursor, null)
    m.closeThread()
    const wait = m.threadReady()
    assert.equal(await wait, null)
  })

  test('resync paths: no list yet, a server without queryChanges, an open thread closed meanwhile', async () => {
    m.store.set((s) => ({ list: { ...s.list, queryState: null } }))
    await m.resync()
    assert.ok(m.state.list.queryState !== null)
    const realCall = f.client.call.bind(f.client)
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'Email/queryChanges') throw new JmapError('unknownMethod', 'no')
      return realCall(method, args)
    }) as typeof f.client.call
    f.fake.deliver('alice@example.com', incoming('Without queryChanges'))
    await m.resync()
    assert.equal(m.row(0)?.email.subject, 'Without queryChanges')
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'Email/queryChanges') throw new JmapError('serverFail', 'boom')
      return realCall(method, args)
    }) as typeof f.client.call
    await assert.rejects(m.resync(), /boom/)
    f.client.call = realCall as typeof f.client.call
  })

  test('a search on a server without Trash or Junk has no default exclusions', async () => {
    const acct = f.fake.account()
    acct.role('trash').role = null
    acct.role('junk').role = null
    await m.loadMailboxes()
    assert.deepEqual(m.filterFor({ mailboxId: null, search: 'x' }).filter, { text: 'x' })
  })

  test('contact cards come from JMAP Contacts; none without the capability', async () => {
    const cards = await m.contactCards()
    assert.equal(cards[0]?.emails?.e1?.address, 'zoe@cards.example')
    const real = f.client.hasCapability.bind(f.client)
    f.client.hasCapability = (uri: string) => uri !== 'urn:ietf:params:jmap:contacts' && real(uri)
    assert.deepEqual(await m.contactCards(), [])
    f.client.hasCapability = real
  })

  test('toasts dismiss by id', () => {
    m.notify('one')
    const id = m.state.toast?.id as number
    m.dismissToast(id + 1)
    assert.equal(m.state.toast?.message, 'one')
    m.dismissToast(id)
    assert.equal(m.state.toast, null)
  })
})

test('start failure sets error status', async () => {
  const f = await fixture(1)
  try {
    const { JmapClient } = await import('../../src/webmail/jmap/client.ts')
    const m = new MailModel(new JmapClient({ sessionUrl: `${f.url}/.well-known/jmap` }))
    await m.start()
    assert.equal(m.state.status, 'error')
    assert.match(m.state.toast?.message ?? '', /session has ended/)
    assert.equal(typeof m.now().getTime(), 'number')
  } finally {
    await f.close()
  }
})

test('a server without folders or identities', async () => {
  const f = await fixture(0)
  try {
    const acct = f.fake.account()
    acct.mailboxes.clear()
    acct.identities.clear()
    const m = new MailModel(f.client)
    await m.start()
    assert.equal(m.state.status, 'ready')
    assert.equal(m.state.view.mailboxId, null)
    await m.remove(['x'])
  } finally {
    await f.close()
  }
})

test('bulk actions on a selection too large for an argument list: archive, flag and read in linear time', async () => {
  const n = 150_000
  const client = { accountId: 'a', ownAccountId: 'a', call: async () => ({}), hasCapability: () => false }
  const m = new MailModel(client as unknown as ConstructorParameters<typeof MailModel>[0])
  const ids = Array.from({ length: n }, (_, i) => `e${i}`)
  for (const id of ids) {
    m.emails.set(id, { id, threadId: `t${id}`, mailboxIds: { inbox: true }, keywords: {}, receivedAt: '' } as never)
    m.threads.set(`t${id}`, [id])
  }
  m.store.set({
    mailboxes: [
      { id: 'inbox', role: 'inbox', name: 'Inbox' },
      { id: 'archive', role: 'archive', name: 'Archive' },
    ] as never,
    view: { mailboxId: 'inbox', search: '' },
    list: { key: 1, filter: null, total: n + 1, ids: [...ids, undefined], queryState: 'q', loaded: true, errors: [] },
    cursor: 'e0',
  })
  m.selectAll()
  await m.toggleFlag()
  assert.equal(m.emails.get(`e${n - 1}`)?.keywords.$flagged, true)
  await m.toggleRead()
  assert.equal(m.emails.get('e0')?.keywords.$seen, true)
  await m.archive()
  assert.deepEqual([m.state.list.total, m.state.list.ids, m.state.cursor], [1, [undefined], null])
  assert.equal(m.emails.get('e0')?.mailboxIds.archive, true)
})

describe('mark all as read', () => {
  let f: Fixture
  let m: MailModel
  beforeEach(async () => {
    // pages and batches smaller than the folder's unread mail
    f = await fixture(60, { maxObjectsInGet: 7, maxObjectsInSet: 5 })
    const inboxEmails = [...f.fake.account().emails.values()].filter(
      (e) => f.fake.account().role('inbox').id in e.mailboxIds,
    )
    for (const [i, e] of inboxEmails.entries()) {
      if (i < 3) e.keywords.$seen = true
      else delete e.keywords.$seen
    }
    m = new MailModel(f.client)
    await m.start()
  })
  afterEach(() => f.close())

  const inbox = () => m.mailbox('inbox')?.id as string
  const unreadOnServer = (box: string) =>
    [...f.fake.account().emails.values()]
      .filter((e) => box in e.mailboxIds && !e.keywords.$seen)
      .map((e) => e.id)
      .sort()

  test('marks every unread message of the folder in pages and batches; the count drops at once; undo restores', async () => {
    const before = unreadOnServer(inbox())
    assert.ok(before.length > 7, 'more unread than one query page')
    const read = [...f.fake.account().emails.values()].filter((e) => inbox() in e.mailboxIds && e.keywords.$seen)
    assert.ok(read.length > 0)
    const marking = m.markAllRead(inbox())
    assert.deepEqual([m.mailbox('inbox')?.unreadThreads, m.mailbox('inbox')?.unreadEmails], [0, 0])
    await marking
    assert.deepEqual(unreadOnServer(inbox()), [])
    for (let i = 0; i < m.state.list.total; i++) assert.equal(m.row(i)?.unread ?? false, false)
    assert.equal(m.state.toast?.message, `Marked ${before.length} messages in Inbox read`)
    assert.equal(m.state.toast?.error, undefined)
    assert.ok(m.state.toast?.undo)
    await m.undo()
    assert.deepEqual(unreadOnServer(inbox()), before)
    for (const e of read) assert.equal(f.fake.account().emails.get(e.id)?.keywords.$seen, true, 'read before: kept')
    assert.equal(m.state.toast?.message, 'Undone')
  })

  test("a shared account's folder from the sidebar, before its model started: named in the toast, undone", async () => {
    const fresh = new MailModel(f.client)
    const id = f.fake.account().role('inbox').id
    const before = unreadOnServer(id)
    await fresh.markAllRead(id)
    assert.deepEqual(unreadOnServer(id), [])
    assert.equal(fresh.state.toast?.message, `Marked ${before.length} messages in Inbox read`)
    await fresh.undo()
    assert.deepEqual(unreadOnServer(id), before)
  })

  test('a refused part stays unread: on the server, in the list and in the count; undo unmarks only the rest', async () => {
    const before = unreadOnServer(inbox())
    const [locked] = before as [string]
    f.fake.account().locked.add(locked)
    await m.markAllRead(inbox())
    assert.deepEqual(unreadOnServer(inbox()), [locked])
    assert.equal(m.emails.get(locked)?.keywords.$seen, undefined)
    assert.equal(m.mailbox('inbox')?.unreadEmails, 1)
    assert.match(m.state.toast?.message ?? '', /1 not updated/)
    assert.equal(m.state.toast?.error, true)
    f.fake.account().locked.clear()
    await m.undo()
    assert.deepEqual(unreadOnServer(inbox()), before)
  })

  test('a failed request restores the count; nothing unread says so', async () => {
    const count = m.mailbox('inbox')?.unreadThreads
    f.fake.failNext = 1
    await m.markAllRead(inbox())
    assert.equal(m.mailbox('inbox')?.unreadThreads, count)
    assert.equal(m.state.toast?.error, true)
    const sent = m.mailbox('sent')?.id as string
    assert.deepEqual(unreadOnServer(sent), [])
    await m.markAllRead(sent)
    assert.equal(m.state.toast?.message, 'No unread messages in Sent')
  })
})

test('applyQueryChanges', () => {
  const base = { accountId: 'a', oldQueryState: '1', newQueryState: '2' }
  assert.deepEqual(
    applyQueryChanges(['a', 'b', 'c', undefined], {
      ...base,
      total: 4,
      removed: ['b'],
      added: [{ id: 'd', index: 0 }],
    }),
    ['d', 'a', 'c', undefined],
  )
  assert.deepEqual(applyQueryChanges(['a'], { ...base, removed: [], added: [{ id: 'z', index: 1 }] }), ['a', 'z'])
  assert.equal(applyQueryChanges(['a'], { ...base, removed: [], added: [{ id: 'z', index: 5 }] }), undefined)
  assert.equal(applyQueryChanges(['a', undefined], { ...base, total: 1, removed: ['x'], added: [] }), undefined)
})

test('applyPatch and inversePatch', () => {
  const e = { keywords: { $seen: true }, mailboxIds: { A: true } } as unknown as Email
  const p = { 'keywords/$seen': null, 'keywords/$flagged': true, 'mailboxIds/A': null, 'mailboxIds/B': true }
  const after = applyPatch(e, p)
  assert.deepEqual(after.keywords, { $flagged: true })
  assert.deepEqual(after.mailboxIds, { B: true })
  const inv = inversePatch(e, p)
  assert.deepEqual(inv, { 'keywords/$seen': true, 'keywords/$flagged': null, mailboxIds: { A: true } })
  assert.deepEqual(applyPatch(after, inv), { keywords: { $seen: true }, mailboxIds: { A: true } })
  const whole = { keywords: { x: true }, mailboxIds: { C: true }, other: 1 }
  assert.deepEqual(inversePatch(e, whole), { keywords: { $seen: true }, mailboxIds: { A: true } })
  assert.deepEqual(applyPatch(e, whole), { keywords: { x: true }, mailboxIds: { C: true } })
})

test('errorText', () => {
  assert.equal(errorText(new JmapError('network', 'x')), 'Cannot reach the server')
  assert.equal(errorText(new JmapError('unauthenticated', 'x')), 'Your session has ended. Sign in again.')
  assert.equal(errorText(new JmapError('forbidden', 'nope')), 'You are not allowed to do that.')
  assert.equal(errorText(new JmapError('serverFail', 'boom')), 'boom')
  assert.equal(errorText(new Error('plain')), 'plain')
  assert.equal(errorText('str'), 'str')
})
