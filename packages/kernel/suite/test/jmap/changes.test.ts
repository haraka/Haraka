import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { MailboxId, Modseq } from 'haraka/core'
import { createLogger, textSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type MailboxInfo,
} from '#store'
import { createJmapServer, tokenAuthenticator } from '../../src/jmap/index.ts'
import { MAX_CHANGE_WINDOW } from '../../src/jmap/view.ts'
import { ALICE, type Harness, harness, type Json, only, track, USING } from './support.ts'

const A = ALICE.accountId
const IMAP = { protocol: 'imap', session: null } as const
const ALL = { ranges: [[1, 0xffff_ffff]] } as const
type Call = (calls: unknown[][]) => Promise<Json[]>

let serial = 0
const raw = (o: { subject?: string; replyTo?: string; id?: string } = {}) =>
  [
    'From: Carol <carol@example.org>',
    'To: alice@example.com',
    `Subject: ${o.subject ?? `message ${++serial}`}`,
    `Message-ID: <${o.id ?? `c${++serial}`}@example.org>`,
    ...(o.replyTo ? [`In-Reply-To: <${o.replyTo}@example.org>`, `References: <${o.replyTo}@example.org>`] : []),
    '',
    'body',
    '',
  ].join('\r\n')

async function append(s: AccountStore, mailbox: MailboxId, messages: string[], flags: string[] = []) {
  const input = []
  for (const m of messages) {
    const w = s.blobWriter()
    await w.write(new Uint8Array(Buffer.from(m)))
    input.push({ blob: await w.commit(), flags, internalDate: Date.now() })
  }
  return s.append(mailbox, input, IMAP)
}

const mailboxNamed = async (s: AccountStore, name: string) =>
  ((await s.mailboxes()).find((m) => m.name === name) as MailboxInfo).id

const stateOf = async (call: Call, type: string) =>
  only(await call([[`${type}/get`, { accountId: A, ids: [] }, 'g']])).state as string

/**
 * Every page of `type/changes` from `since`, checking the RFC 8620 §5.2 paging contract on the way. A commit larger
 * than `maxChanges` cannot be split, so the page size grows to fit it.
 */
async function pages(call: Call, type: string, since: string, maxChanges?: number) {
  const out: Json[] = []
  for (let at = since; ; ) {
    const [[name, r]] = await call([[`${type}/changes`, { accountId: A, sinceState: at, maxChanges }, 'c']])
    if (name === 'error' && maxChanges && r.description === 'one commit changes more than maxChanges') {
      maxChanges *= 2
      continue
    }
    assert.equal(name, `${type}/changes`, JSON.stringify(r))
    assert.equal(r.oldState, at)
    if (maxChanges) assert.ok(new Set([...r.created, ...r.updated, ...r.destroyed]).size <= maxChanges)
    out.push(r)
    if (!r.hasMoreChanges) return out
    assert.notEqual(r.newState, at)
    at = r.newState
  }
}

const sorted = (xs: Iterable<string>) => [...xs].toSorted()

describe('Email, Thread and Mailbox changes from IMAP-style store writes', () => {
  let h: Harness
  let s: AccountStore
  let inbox: MailboxId
  let archive: MailboxId
  const call: Call = (calls) => h.call(calls)
  const emailIds = async () => only(await call([['Email/query', { accountId: A }, 'q']])).ids as string[]
  const changes = async (type: string, since: string, extra: Json = {}) =>
    only(await call([[`${type}/changes`, { accountId: A, sinceState: since, ...extra }, 'c']]))

  before(async () => {
    h = await harness()
    s = await h.account()
    inbox = await mailboxNamed(s, 'INBOX')
    archive = await mailboxNamed(s, 'Archive')
  })
  after(() => h.close())

  it('reports appended mail as created, in new threads', async () => {
    const [e0, t0, m0] = await Promise.all(['Email', 'Thread', 'Mailbox'].map((t) => stateOf(call, t)))
    await append(s, inbox, [raw({ id: 'root' }), raw()])
    const ids = await emailIds()
    const e = await changes('Email', e0 as string)
    assert.deepEqual(sorted(e.created), sorted(ids))
    assert.deepEqual([e.updated, e.destroyed, e.hasMoreChanges], [[], [], false])
    assert.equal(e.newState, await stateOf(call, 'Email'))
    const t = await changes('Thread', t0 as string)
    assert.equal(t.created.length, 2)
    const m = await changes('Mailbox', m0 as string)
    assert.deepEqual(m.updated, [inbox])
    assert.deepEqual(m.updatedProperties, ['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads'])
  })

  it('reports a reply as a created email in an updated thread', async () => {
    const [e0, t0] = await Promise.all(['Email', 'Thread'].map((t) => stateOf(call, t)))
    await append(s, inbox, [raw({ replyTo: 'root' })])
    const e = await changes('Email', e0 as string)
    assert.equal(e.created.length, 1)
    const t = await changes('Thread', t0 as string)
    assert.deepEqual([t.created, t.updated.length, t.destroyed], [[], 1, []])
    const thread = only(await call([['Thread/get', { accountId: A, ids: t.updated }, 'g']])).list[0]
    assert.equal(thread.emailIds.length, 2)
    assert.equal(thread.emailIds[1], e.created[0])
  })

  it('reports flag changes as updates, not as thread changes', async () => {
    const [e0, t0, m0] = await Promise.all(['Email', 'Thread', 'Mailbox'].map((t) => stateOf(call, t)))
    await s.store(inbox, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Seen'] }, null, IMAP)
    const e = await changes('Email', e0 as string)
    assert.deepEqual([e.created, e.updated.length, e.destroyed], [[], 1, []])
    const t = await changes('Thread', t0 as string)
    assert.deepEqual([t.created, t.updated, t.destroyed, t.newState], [[], [], [], t0])
    const m = await changes('Mailbox', m0 as string)
    assert.deepEqual(m.updated, [inbox])
    assert.equal(m.updatedProperties.length, 4)
  })

  it('keeps the email id across a copy and a move, reporting an update', async () => {
    const e0 = await stateOf(call, 'Email')
    const before = await emailIds()
    const copied = await s.copy(inbox, { ranges: [[1, 1]] }, archive, false, IMAP)
    assert.equal(copied.mapping.length, 1)
    await s.copy(inbox, { ranges: [[2, 2]] }, archive, true, IMAP)
    assert.deepEqual(sorted(await emailIds()), sorted(before))
    const e = await changes('Email', e0)
    assert.deepEqual([e.created, e.updated.length, e.destroyed], [[], 2, []])
    const got = only(await call([['Email/get', { accountId: A, ids: e.updated, properties: ['mailboxIds'] }, 'g']]))
    assert.deepEqual(got.list.map((x: Json) => Object.keys(x.mailboxIds).length).toSorted(), [1, 2])
  })

  it('reports an expunged copy as an update and the last copy as destroyed', async () => {
    const e0 = await stateOf(call, 'Email')
    const t0 = await stateOf(call, 'Thread')
    const all = await emailIds()
    await s.store(inbox, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, IMAP)
    await s.expunge(inbox, null, IMAP)
    const e = await changes('Email', e0)
    assert.deepEqual([e.created, e.updated.length, e.destroyed], [[], 1, []])
    const uids = [...(await s.emailIds(inbox, ALL)).keys()]
    await s.store(
      inbox,
      { ranges: [[uids[0] as number, uids[0] as number]] },
      { op: 'add', flags: ['\\Deleted'] },
      null,
      IMAP,
    )
    await s.expunge(inbox, null, IMAP)
    const after = await emailIds()
    assert.equal(after.length, all.length - 1)
    const e2 = await changes('Email', e0)
    assert.deepEqual(
      e2.destroyed,
      all.filter((id) => !after.includes(id)),
    )
    const t = await changes('Thread', t0)
    assert.equal(t.updated.length + t.destroyed.length, 1)
  })

  it('reports created, renamed and deleted mailboxes, and the mail lost with them', async () => {
    const [e0, m0] = await Promise.all(['Email', 'Mailbox'].map((t) => stateOf(call, t)))
    const box = await s.createMailbox('Projects', {}, IMAP)
    const m1 = await changes('Mailbox', m0 as string)
    assert.deepEqual([m1.created, m1.updated, m1.destroyed, m1.updatedProperties], [[box.id], [], [], null])
    const mid = await stateOf(call, 'Mailbox')
    await s.renameMailbox(box.id, 'Plans', IMAP)
    const m2 = await changes('Mailbox', mid)
    assert.deepEqual([m2.created, m2.updated, m2.updatedProperties], [[], [box.id], null])
    await append(s, box.id, [raw(), raw()])
    await s.copy(box.id, { ranges: [[1, 1]] }, inbox, false, IMAP)
    const mid2 = await stateOf(call, 'Email')
    const both = (await emailIds()).length
    await s.deleteMailbox(box.id, IMAP)
    assert.equal((await emailIds()).length, both - 1)
    const e = await changes('Email', mid2)
    assert.deepEqual([e.created.length, e.updated.length, e.destroyed.length], [0, 1, 1])
    const whole = await changes('Email', e0 as string)
    assert.deepEqual([whole.created.length, whole.destroyed.length], [1, 0])
    const m3 = await changes('Mailbox', m0 as string)
    assert.deepEqual([m3.created, m3.destroyed], [[], []])
    assert.ok(m3.updated.includes(inbox) && !m3.updated.includes(box.id))
    const m4 = await changes('Mailbox', mid)
    assert.deepEqual(m4.destroyed, [box.id])
  })

  it('reports metadata on a mailbox as a mailbox update', async () => {
    const m0 = await stateOf(call, 'Mailbox')
    await s.setMetadata(inbox, [{ name: '/private/comment', value: new Uint8Array(Buffer.from('hi')) }])
    const m = await changes('Mailbox', m0)
    assert.deepEqual([m.updated, m.updatedProperties], [[inbox], null])
  })

  it('counts a draft as read and reports other mailboxes whose counts a flag change moves', async () => {
    await append(s, inbox, [raw({ subject: 'draft' })], ['\\Draft'])
    const draft = only(await call([['Email/query', { accountId: A, filter: { subject: 'draft' } }, 'q']])).ids[0]
    const before = only(await call([['Mailbox/get', { accountId: A, ids: [inbox] }, 'm']])).list[0]
    await call([['Email/set', { accountId: A, update: { [draft]: { 'keywords/$draft': null } } }, 's']])
    const after = only(await call([['Mailbox/get', { accountId: A, ids: [inbox] }, 'm']])).list[0]
    assert.equal(after.unreadEmails, before.unreadEmails + 1)
    // one email in two mailboxes; IMAP marks only one copy seen, which changes both mailboxes' unread counts
    await call([['Email/set', { accountId: A, update: { [draft]: { [`mailboxIds/${archive}`]: true } } }, 's']])
    const m0 = await stateOf(call, 'Mailbox')
    const counts = async () =>
      only(await call([['Mailbox/get', { accountId: A, ids: [archive], properties: ['unreadEmails'] }, 'm']])).list[0]
        .unreadEmails
    const unread = await counts()
    const uid = [...(await s.emailIds(inbox, ALL))].find(([, id]) => id === draft)?.[0] as number
    await s.store(inbox, { ranges: [[uid, uid]] }, { op: 'add', flags: ['\\Seen'] }, null, IMAP)
    assert.equal(await counts(), unread - 1)
    const m = await changes('Mailbox', m0)
    assert.deepEqual(sorted(m.updated), sorted([inbox, archive]))
  })

  it('pages with maxChanges in whole commits and the pages add up to the unpaged changes', async () => {
    const e0 = await stateOf(call, 'Email')
    const t0 = await stateOf(call, 'Thread')
    await append(s, inbox, [raw({ id: 'paged' })])
    for (let i = 0; i < 4; i++) await append(s, inbox, [i % 2 ? raw() : raw({ replyTo: 'paged' })])
    for (const uid of [...(await s.emailIds(inbox, ALL)).keys()].slice(0, 3))
      await s.store(inbox, { ranges: [[uid, uid]] }, { op: 'add', flags: ['$label'] }, null, IMAP)
    for (const type of ['Email', 'Thread']) {
      const since = type === 'Email' ? e0 : t0
      const [whole] = await pages(call, type, since)
      const paged = await pages(call, type, since, 2)
      assert.ok(paged.length > 1)
      assert.equal(paged.at(-1).newState, whole.newState)
      const created = new Set(paged.flatMap((p: Json) => p.created))
      assert.deepEqual(sorted(created), sorted(whole.created))
      const updated = new Set(paged.flatMap((p: Json) => p.updated).filter((id: string) => !created.has(id)))
      assert.deepEqual(sorted(updated), sorted(whole.updated))
    }
    const e1 = await stateOf(call, 'Email')
    await append(s, inbox, [raw(), raw(), raw()])
    const tooSmall = await call([['Email/changes', { accountId: A, sinceState: e1, maxChanges: 2 }, 'c']])
    assert.equal(tooSmall[0][0], 'error')
    assert.equal(tooSmall[0][1].type, 'cannotCalculateChanges')
  })

  it('pages Mailbox/changes', async () => {
    const m0 = await stateOf(call, 'Mailbox')
    const made = []
    for (const name of ['P1', 'P2', 'P3']) made.push((await s.createMailbox(name, {}, IMAP)).id)
    const paged = await pages(call, 'Mailbox', m0, 1)
    assert.equal(paged.length, 3)
    assert.deepEqual(
      paged.flatMap((p: Json) => p.created),
      made,
    )
    const two = await pages(call, 'Mailbox', m0, 2)
    assert.equal(two.length, 2)
    const m1 = await stateOf(call, 'Mailbox')
    await s.copy(inbox, ALL, made[0] as MailboxId, true, IMAP)
    const one = await call([['Mailbox/changes', { accountId: A, sinceState: m1, maxChanges: 1 }, 'c']])
    assert.equal(one[0][1].type, 'cannotCalculateChanges')
  })

  it('replays a window longer than one page of the store log', async () => {
    const e0 = await stateOf(call, 'Email')
    await append(
      s,
      inbox,
      Array.from({ length: 1001 }, () => raw()),
    )
    await append(s, inbox, [raw()])
    const [r] = await pages(call, 'Email', e0)
    assert.equal(r.created.length, 1002)
  })

  it('cannot calculate changes from unknown or future states', async () => {
    for (const type of ['Email', 'Thread', 'Mailbox'])
      for (const since of ['x', '', '-1', '007', '999999999999']) {
        const [r] = await call([[`${type}/changes`, { accountId: A, sinceState: since }, 'c']])
        assert.deepEqual([r[0], r[1].type], ['error', 'cannotCalculateChanges'], `${type} ${since}`)
      }
    const [r] = await call([['Email/changes', { accountId: A, sinceState: '0', maxChanges: 0 }, 'c']])
    assert.equal(r[1].type, 'invalidArguments')
  })

  it('returns the same state when nothing changed', async () => {
    for (const type of ['Email', 'Thread', 'Mailbox']) {
      const state = await stateOf(call, type)
      const r = await changes(type, state)
      assert.deepEqual([r.newState, r.created, r.updated, r.destroyed, r.hasMoreChanges], [state, [], [], [], false])
    }
  })
})

describe('Thread/get', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('lists a thread oldest first, honours properties and reports unknown ids', async () => {
    await h.deliver(raw({ id: 'start' }), { date: Date.UTC(2026, 0, 2) })
    await h.deliver(raw({ replyTo: 'start' }), { date: Date.UTC(2026, 0, 1) })
    const g = only(
      await h.call([
        [
          'Email/get',
          {
            accountId: A,
            ids: (await h.call([['Email/query', { accountId: A }, 'q']]))[0][1].ids,
            properties: ['threadId', 'receivedAt'],
          },
          'g',
        ],
      ]),
    )
    const [a, b] = g.list as Json[]
    assert.equal(a.threadId, b.threadId)
    const t = only(await h.call([['Thread/get', { accountId: A, ids: [a.threadId, 'nope'] }, 't']]))
    const oldest = [a, b].toSorted((x, y) => x.receivedAt.localeCompare(y.receivedAt)).map((x) => x.id)
    assert.deepEqual(t.list, [{ id: a.threadId, emailIds: oldest }])
    assert.deepEqual(t.notFound, ['nope'])
    const idOnly = only(await h.call([['Thread/get', { accountId: A, ids: [a.threadId], properties: ['id'] }, 't']]))
    assert.deepEqual(idOnly.list, [{ id: a.threadId }])
    const [err] = await h.call([['Thread/get', { accountId: A, ids: null }, 't']])
    assert.equal(err[1].type, 'requestTooLarge')
    const [bad] = await h.call([['Thread/get', { accountId: A, ids: [], properties: ['subject'] }, 't']])
    assert.equal(bad[1].type, 'invalidArguments')
  })
})

/** A store with its driver at hand (to trim the change log) and JMAP servers that can come and go over it. */
async function stack() {
  const driver = createMemoryDriver()
  const store = createStoreService({
    driver,
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  await store.ensureAccount(A)
  const s = await store.open(A)
  const servers: { close(): Promise<void> }[] = []
  const server = () => {
    const jmap = createJmapServer({
      store,
      authenticate: tokenAuthenticator(new Map([['t', ALICE]])),
      log: createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' }),
    })
    servers.push(jmap)
    const call: Call = async (calls) => {
      const res = await jmap.handle(
        new Request('http://jmap.test/jmap/api', {
          method: 'POST',
          headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
          body: JSON.stringify({ using: USING, methodCalls: calls }),
        }),
      )
      return ((await res.json()) as Json).methodResponses
    }
    return call
  }
  const trim = async (before: Modseq) => (await driver.open(A)).trimTombstones(before)
  const close = track(async () => {
    for (const j of servers) await j.close()
    await s.close()
    await store.close()
  })
  return { s, server, trim, close }
}

describe('changes across a trimmed log and a restarted server', () => {
  it('rebuilds the view when the log it follows was trimmed, and cannot calculate changes from before', async () => {
    const st = await stack()
    try {
      const inbox = await mailboxNamed(st.s, 'INBOX')
      await append(st.s, inbox, [raw()])
      const call = st.server()
      const e0 = await stateOf(call, 'Email')
      const { modseq } = await append(st.s, inbox, [raw(), raw()])
      await st.s.store(inbox, ALL, { op: 'add', flags: ['\\Seen'] }, null, IMAP)
      await st.trim(modseq + 2n)
      const now = only(await call([['Email/query', { accountId: A, filter: { hasKeyword: '$seen' } }, 'q']]))
      assert.equal(now.ids.length, 3)
      const [r] = await call([['Email/changes', { accountId: A, sinceState: e0 }, 'c']])
      assert.deepEqual([r[0], r[1].type], ['error', 'cannotCalculateChanges'])
      const fresh = await stateOf(call, 'Email')
      await append(st.s, inbox, [raw()])
      assert.equal((await pages(call, 'Email', fresh))[0].created.length, 1)
    } finally {
      await st.close()
    }
  })

  it('names the mail of a mailbox deleted before the server loaded the account (tombstone EMAILIDs)', async () => {
    const st = await stack()
    try {
      const box = await st.s.createMailbox('Gone', {}, IMAP)
      await append(st.s, box.id, [raw()])
      const first = st.server()
      const e0 = await stateOf(first, 'Email')
      await st.s.deleteMailbox(box.id, IMAP)
      // a later change to a remaining mailbox puts the new server's starting position past the deletion
      await append(st.s, await mailboxNamed(st.s, 'INBOX'), [raw()])
      const second = st.server()
      const later = only(await second([['Email/changes', { accountId: A, sinceState: e0 }, 'c']]))
      const ok = only(await first([['Email/changes', { accountId: A, sinceState: e0 }, 'c']]))
      assert.deepEqual([ok.created.length, ok.destroyed.length], [1, 1])
      assert.deepEqual([later.created, later.destroyed], [ok.created, ok.destroyed])
      // its thread is unknown to the second server, which says so rather than guessing
      const [t] = await second([['Thread/changes', { accountId: A, sinceState: e0 }, 'c']])
      assert.deepEqual([t[0], t[1].type], ['error', 'cannotCalculateChanges'])
    } finally {
      await st.close()
    }
  })
})

describe('change replay against snapshots (property)', () => {
  /** Deterministic PRNG (mulberry32), so a failure replays. */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  interface Snapshot {
    readonly states: Record<string, string>
    readonly emails: Map<string, string>
    readonly threads: Map<string, string>
    readonly mailboxes: Map<string, string>
  }

  const snapshot = async (call: Call): Promise<Snapshot> => {
    const [q, e, m] = await call([
      ['Email/query', { accountId: A }, 'q'],
      [
        'Email/get',
        {
          accountId: A,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: ['mailboxIds', 'keywords', 'threadId'],
        },
        'e',
      ],
      ['Mailbox/get', { accountId: A, ids: null }, 'm'],
    ])
    const emails = new Map<string, string>()
    const threadIds = new Set<string>()
    for (const x of e[1].list) {
      emails.set(x.id, JSON.stringify([Object.keys(x.mailboxIds).sort(), Object.keys(x.keywords).sort()]))
      threadIds.add(x.threadId)
    }
    const t = only(await call([['Thread/get', { accountId: A, ids: [...threadIds] }, 't']]))
    const threads = new Map<string, string>(t.list.map((x: Json) => [x.id, JSON.stringify(x.emailIds.toSorted())]))
    const mailboxes = new Map<string, string>(m[1].list.map((x: Json) => [x.id, JSON.stringify(x)]))
    assert.ok(q[1].ids.length < 1000)
    return { states: { Email: e[1].state, Thread: t.state, Mailbox: m[1].state }, emails, threads, mailboxes }
  }

  const truth = (from: ReadonlyMap<string, string>, to: ReadonlyMap<string, string>) => ({
    created: sorted([...to.keys()].filter((id) => !from.has(id))),
    destroyed: sorted([...from.keys()].filter((id) => !to.has(id))),
    updated: sorted([...to.keys()].filter((id) => from.has(id) && from.get(id) !== to.get(id))),
  })

  it('reports exactly the created and destroyed objects, and every update, from every past state', async () => {
    const st = await stack()
    try {
      const call = st.server()
      const random = rng(8621)
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)] as T
      const user: MailboxId[] = []
      const roots: string[] = []
      const copies = async () => {
        const out: [MailboxId, number][] = []
        for (const mb of await st.s.mailboxes())
          for (const uid of (await st.s.emailIds(mb.id, ALL)).keys()) out.push([mb.id, uid])
        return out
      }
      const boxes = async () => (await st.s.mailboxes()).map((m) => m.id)
      const ops: (() => Promise<unknown>)[] = [
        async () => {
          const id = `p${++serial}`
          const reply = roots.length && random() < 0.5 ? pick(roots) : undefined
          roots.push(id)
          return append(
            st.s,
            pick(await boxes()),
            [raw({ id, ...(reply ? { replyTo: reply } : {}) })],
            random() < 0.3 ? ['\\Seen'] : [],
          )
        },
        async () => {
          const all = await copies()
          if (!all.length) return
          const [mb, uid] = pick(all)
          const op = pick(['add', 'remove'] as const)
          return st.s.store(
            mb,
            { ranges: [[uid, uid]] },
            { op, flags: [pick(['\\Seen', '\\Flagged', '$label'])] },
            null,
            IMAP,
          )
        },
        async () => {
          const all = await copies()
          if (!all.length) return
          const [mb, uid] = pick(all)
          const to = pick((await boxes()).filter((b) => b !== mb))
          return st.s.copy(mb, { ranges: [[uid, uid]] }, to, random() < 0.5, IMAP)
        },
        async () => {
          const all = await copies()
          if (!all.length) return
          const [mb, uid] = pick(all)
          await st.s.store(mb, { ranges: [[uid, uid]] }, { op: 'add', flags: ['\\Deleted'] }, null, IMAP)
          return st.s.expunge(mb, { ranges: [[uid, uid]] }, IMAP)
        },
        async () => user.push((await st.s.createMailbox(`Box${++serial}`, {}, IMAP)).id),
        async () => {
          if (user.length) await st.s.renameMailbox(pick(user), `Renamed${++serial}`, IMAP)
        },
        async () => {
          if (!user.length) return
          const mb = user.splice(Math.floor(random() * user.length), 1)[0] as MailboxId
          await st.s.deleteMailbox(mb, IMAP)
        },
        async () => {
          const ids = only(await call([['Email/query', { accountId: A }, 'q']])).ids as string[]
          if (!ids.length) return
          const id = pick(ids)
          const patch =
            random() < 0.8 ? { update: { [id]: { 'keywords/$seen': random() < 0.5 || null } } } : { destroy: [id] }
          return call([['Email/set', { accountId: A, ...patch }, 's']])
        },
      ]
      const weights = [5, 4, 3, 2, 1, 1, 1, 2]
      const weighted = ops.flatMap((op, i) => Array.from({ length: weights[i] as number }, () => op))
      const snaps = [await snapshot(call)]
      for (let i = 0; i < 60; i++) {
        await pick(weighted)()
        snaps.push(await snapshot(call))
      }
      const end = snaps.at(-1) as Snapshot
      const kinds = [
        ['Email', 'emails'],
        ['Thread', 'threads'],
        ['Mailbox', 'mailboxes'],
      ] as const
      for (const [i, snap] of snaps.entries())
        for (const [type, field] of kinds) {
          const want = truth(snap[field], end[field])
          const label = `${type} from snapshot ${i}`
          const [whole] = await pages(call, type, snap.states[type] as string)
          assert.equal(whole.newState, end.states[type], label)
          assert.deepEqual(sorted(whole.created), want.created, label)
          assert.deepEqual(sorted(whole.destroyed), want.destroyed, label)
          for (const id of want.updated) assert.ok(whole.updated.includes(id), `${label}: ${id} updated`)
          for (const id of whole.updated) assert.ok(snap[field].has(id) && end[field].has(id), `${label}: ${id}`)
          if (whole.updatedProperties) {
            const fixed = (json: string) => {
              const { totalEmails, unreadEmails, totalThreads, unreadThreads, ...rest } = JSON.parse(json)
              return rest
            }
            for (const id of whole.updated)
              assert.deepEqual(fixed(snap[field].get(id) as string), fixed(end[field].get(id) as string), label)
          }
          // a client following the pages ends with the same objects
          const known = new Set(snap[field].keys())
          const seen = new Set<string>()
          for (const page of await pages(call, type, snap.states[type] as string, 3)) {
            for (const id of page.created) {
              assert.ok(!known.has(id), `${label}: ${id} created twice`)
              known.add(id)
              seen.add(id)
            }
            for (const id of page.updated) {
              assert.ok(known.has(id), `${label}: unknown ${id} updated`)
              seen.add(id)
            }
            for (const id of page.destroyed) known.delete(id)
          }
          assert.deepEqual(sorted(known), sorted(end[field].keys()), label)
          for (const id of [...want.created, ...want.updated]) assert.ok(seen.has(id), `${label}: ${id} paged`)
        }
    } finally {
      await st.close()
    }
  })
})

describe('changes from a state too far behind', () => {
  it('answers cannotCalculateChanges instead of replaying more than MAX_CHANGE_WINDOW changes', async () => {
    const h = await harness()
    try {
      const s = await h.account()
      const inbox = await mailboxNamed(s, 'INBOX')
      const call: Call = (calls) => h.call(calls)
      const [e0, m0] = await Promise.all(['Email', 'Mailbox'].map((t) => stateOf(call, t)))
      for (let i = 0; i <= MAX_CHANGE_WINDOW; i += 500)
        await append(
          s,
          inbox,
          Array.from({ length: 500 }, () => raw()),
        )
      for (const [type, since] of [
        ['Email', e0],
        ['Mailbox', m0],
      ]) {
        const [[name, r]] = await call([
          [`${type}/changes`, { accountId: A, sinceState: since, maxChanges: 1000 }, 'c'],
        ])
        assert.deepEqual([name, r.type], ['error', 'cannotCalculateChanges'], type)
      }
    } finally {
      await h.close()
    }
  })
})
