import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId, MessageId, ThreadId, Uid } from 'haraka/core'
import {
  backupAccount,
  type BlobStore,
  createMemoryBlobStore,
  createInProcessNotifier,
  createMemoryDriver,
  type MailStoreDriver,
  MemoryTables,
  type Notifier,
  restoreAccount,
  StoreEngine,
  type StoreEvent,
  StoreError,
  uidRange,
  uidSet,
} from '#store'
import { buildFixtureIndex, fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import {
  ALICE,
  boxId,
  collect,
  input,
  message,
  ORIGIN,
  putBlob,
  service,
} from '../../../../../conformance/store/kit.ts'

const code = (c: string) => (err: unknown) => err instanceof StoreError && err.code === c

function engine() {
  const tables = new MemoryTables()
  const e = new StoreEngine('a' as AccountId, tables, { now: () => 5_000, newId: (k) => `${k}-${Math.random()}` })
  e.init([{ name: 'INBOX', specialUse: [] }])
  const inbox = (tables.mailboxByName('INBOX') as { id: MailboxId }).id
  const msg = (n: number) => {
    const bytes = Buffer.from(message(n))
    const blob = `${n}`.padStart(64, '0') as BlobId
    return { blob, index: buildFixtureIndex(bytes, blob, 1), flags: [], internalDate: 1 }
  }
  return { tables, e, inbox, msg }
}

describe('StoreEngine.verify', () => {
  it('passes a consistent store, across many pages of messages', () => {
    const { e, inbox, msg } = engine()
    e.append(
      inbox,
      Array.from({ length: 1001 }, (_, i) => msg(i)),
    )
    assert.deepEqual(e.verify(), { ok: true, problems: [] })
  })
  it('reports every broken invariant it can see', () => {
    const { tables, e, inbox, msg } = engine()
    e.append(inbox, [msg(1)])
    const mb = tables.mailbox(inbox) as NonNullable<ReturnType<typeof tables.mailbox>>
    const acc = tables.account()
    tables.putMailbox({ ...mb, id: 'x' as MailboxId, name: 'a/b', highestModseq: acc.modseq + 5n, uidNext: 1 })
    tables.insertMessage({
      mailbox: 'x' as MailboxId,
      uid: 3,
      emailId: 'e' as MessageId,
      threadId: 't' as ThreadId,
      blob: msg(2).blob,
      size: 1,
      internalDate: 1,
      saveDate: null,
      flags: [],
      modseq: acc.modseq + 9n,
      index: msg(2).index,
    })
    tables.setAccount({ ...acc, uidValidity: 0 })
    tables.addChange({ type: 'mailbox-delete', modseq: acc.modseq + 20n, mailbox: 'x' as MailboxId })
    tables.addChange({ type: 'mailbox-delete', modseq: 1n, mailbox: 'x' as MailboxId })
    const codes = e.verify().problems.map((p) => p.code)
    for (const c of [
      'uidvalidity-reused',
      'uidvalidity-counter',
      'modseq-above-account',
      'orphan',
      'uid-above-uidnext',
      'modseq-above-mailbox',
      'quota-counters',
      'changelog-order',
    ])
      assert.ok(codes.includes(c), `${c} in ${codes}`)
    const fresh = engine()
    fresh.tables.addChange({ type: 'mailbox-delete', modseq: 99n, mailbox: 'x' as MailboxId })
    assert.deepEqual(
      fresh.e.verify().problems.map((p) => p.code),
      ['changelog-above-account'],
    )
  })
  it('refuses to run out of UIDs or UIDVALIDITYs', () => {
    const { tables, e, inbox, msg } = engine()
    tables.putMailbox({
      ...(tables.mailbox(inbox) as NonNullable<ReturnType<typeof tables.mailbox>>),
      uidNext: 0xffff_ffff,
    })
    assert.throws(() => e.append(inbox, [msg(1), msg(2)]), code('STORE_LIMIT'))
    tables.setAccount({ ...tables.account(), uidValidity: 0xffff_ffff })
    assert.throws(() => e.createMailbox('more', {}), code('STORE_LIMIT'))
  })
})

describe('StoreEngine.vanished', () => {
  it('reports the UIDs below UIDNEXT that do not exist as ranges once tombstones are trimmed', () => {
    const { tables, e, inbox, msg } = engine()
    e.append(inbox, [msg(1), msg(2), msg(3), msg(4)])
    e.setFlags(inbox, uidSet([2]), { op: 'add', flags: ['\\Deleted'] }, null)
    e.expunge(inbox, null)
    tables.putMailbox({
      ...(tables.mailbox(inbox) as NonNullable<ReturnType<typeof tables.mailbox>>),
      uidNext: 20_000_000,
    })
    e.trimTombstones(e.highestModseq() + 1n)
    assert.deepEqual(e.vanished(inbox, 0n).ranges, [
      [2, 2],
      [5, 19_999_999],
    ])
    assert.deepEqual(
      e.vanished(inbox, 0n, {
        ranges: [
          [1, 3],
          [6, 6],
          [9, 12],
        ],
      }).ranges,
      [
        [2, 2],
        [6, 6],
        [9, 12],
      ],
    )
    tables.putMailbox({ ...(tables.mailbox(inbox) as NonNullable<ReturnType<typeof tables.mailbox>>), uidNext: 5 })
    assert.deepEqual(e.vanished(inbox, 0n).ranges, [[2, 2]])
  })
})

describe('MemoryTables.atomic', () => {
  it('undoes every write of a unit that throws, deleted rows back in UID order', () => {
    const { tables, e, inbox, msg } = engine()
    e.append(inbox, [msg(1), msg(2), msg(3)])
    const before = [...tables.uids(inbox)]
    assert.throws(() =>
      tables.atomic(() => {
        tables.deleteMessage(inbox, 2)
        tables.deleteMessage(inbox, 1)
        tables.setSubscribed('INBOX', false)
        tables.setSubscribed('new', true)
        tables.setAcl(inbox, 'bob', 'l')
        tables.trimChanges(1000n)
        tables.setAccount({ ...tables.account(), messages: 99 })
        tables.addChange({ type: 'mailbox-delete', modseq: 1n, mailbox: inbox })
        throw new Error('boom')
      }),
    )
    const mb = tables.mailbox(inbox) as NonNullable<ReturnType<typeof tables.mailbox>>
    assert.throws(() =>
      tables.atomic(() => {
        tables.putMailbox({ ...mb, name: 'renamed' })
        throw new Error('boom')
      }),
    )
    assert.equal(tables.mailbox(inbox)?.name, 'INBOX')
    assert.deepEqual([...tables.uids(inbox)], before)
    assert.deepEqual(tables.subscriptions(), ['INBOX'])
    assert.deepEqual(tables.acl(inbox), [])
    assert.ok(tables.changes(0n, 100n, 100).length > 0)
    assert.equal(tables.account().messages, 3)
  })

  it('lists METADATA entries in name order', () => {
    const { e, inbox } = engine()
    e.setMetadata(
      inbox,
      ['b', 'a', 'c'].map((n) => ({ name: `/private/${n}`, value: Buffer.from(n) })),
    )
    assert.deepEqual(
      e.getMetadata(inbox, ['/private'], { depth: 1 }).map((x) => x.name),
      ['/private/a', '/private/b', '/private/c'],
    )
  })
})

describe('createStoreService', () => {
  async function setup(driver: MailStoreDriver, extra = {}) {
    const blobs = createMemoryBlobStore()
    const svc = service({ driver, blobs }, extra)
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    return { blobs, svc, store, inbox: await boxId(store, 'INBOX') }
  }

  it('enforces the account quota on every write that adds messages (RFC 9208 §4.2)', async () => {
    const limits = { storage: null as number | null, messages: 2 as number | null }
    const { store, inbox } = await setup(createMemoryDriver(), { quota: async () => limits })
    const drafts = await boxId(store, 'Drafts')
    await store.append(inbox, [await input(store, message(1))], ORIGIN)
    const over = code('STORE_OVER_QUOTA')
    await assert.rejects(
      store.append(inbox, [await input(store, message(2)), await input(store, message(3))], ORIGIN),
      over,
    )
    await store.copy(inbox, uidSet([1]), drafts, false, ORIGIN)
    await assert.rejects(store.copy(inbox, uidSet([1]), drafts, false, ORIGIN), over)
    // a move and a replace of the same size add nothing
    await store.copy(drafts, uidSet([1]), inbox, true, ORIGIN)
    const size = (await store.quota())[0]?.resources.get('STORAGE')?.usage as number
    Object.assign(limits, { storage: size, messages: 1 })
    await store.replace(inbox, 1 as Uid, await input(store, message(1)), ORIGIN)
    await assert.rejects(store.replace(inbox, 2 as Uid, await input(store, message(10)), ORIGIN), over)
    await assert.rejects(store.append(inbox, [await input(store, message(4))], ORIGIN), over)
    Object.assign(limits, { storage: null, messages: null })
    await store.append(inbox, [await input(store, message(4))], ORIGIN)
  })

  it('evaluates keys the driver does not, and sorts when the driver cannot', async () => {
    const base = createMemoryDriver({ pageSize: 2 })
    const driver = { ...base, capabilities: { ...base.capabilities, queryKeys: ['all' as const], sortInDriver: false } }
    const { store, inbox } = await setup(driver)
    await store.append(
      inbox,
      await Promise.all([3, 1, 2].map((n) => input(store, message(n, { Subject: `s${n}` })))),
      ORIGIN,
    )
    assert.deepEqual(await store.search(inbox, { key: 'text', field: 'subject', value: 's2' }), uidSet([3]))
    assert.deepEqual(await store.search(inbox, { key: 'all' }), uidRange(1, 3))
    assert.deepEqual([...(await store.sort(inbox, [{ key: 'subject', reverse: false }], { key: 'all' }))], [2, 3, 1])
    assert.deepEqual(await base.open(ALICE).then((d) => d.query(inbox, { key: 'size', larger: 0 })), uidRange(1, 3))
  })

  it('evaluates keys without the message index when the query reads none', async () => {
    const base = createMemoryDriver()
    const driver: MailStoreDriver = {
      ...base,
      capabilities: { ...base.capabilities, queryKeys: ['all'] },
      async open(account, signal, o) {
        const d = await base.open(account, signal, o)
        return {
          ...d,
          meta: (mailbox, uids, fields, s) => {
            if (fields.includes('index')) throw new Error('index read')
            return d.meta(mailbox, uids, fields, s)
          },
        }
      },
    }
    const { store, inbox } = await setup(driver)
    await store.append(inbox, [await input(store, message(1), ['\\Flagged']), await input(store, message(2))], ORIGIN)
    assert.deepEqual(await store.search(inbox, { key: 'flag', flag: '\\Flagged', present: true }), uidSet([1]))
  })

  it('rebuilds an index for a blob written elsewhere, limits size, and forgets old pending writers', async () => {
    const { blobs, store, inbox } = await setup(createMemoryDriver(), { maxMessageSize: 400 })
    const w = blobs.writer()
    await w.write(Buffer.from(message('elsewhere')))
    const blob = await w.commit()
    const r = await store.append(inbox, [{ blob, flags: [], internalDate: 1 }], ORIGIN)
    const [m] = await collect(store.fetchMeta(inbox, uidSet(r.uids), ['envelope'], {}))
    assert.equal(m?.envelope?.subject, 'message elsewhere')
    const big = await input(store, message('big', {}, 'x'.repeat(500)))
    await assert.rejects(store.append(inbox, [big], ORIGIN), code('STORE_TOO_BIG'))
    for (let i = 0; i < 1030; i++) await putBlob(store, `${i}`)
    const aborted = store.blobWriter()
    await aborted.write(Buffer.from('never'))
    await aborted.abort()
  })

  it('forgets a pending index after a minute: the append then reads the stored bytes', async () => {
    let clock = 0
    let readable = true
    const memory = createMemoryBlobStore()
    const blobs: BlobStore = {
      ...memory,
      get: (id, range, signal) =>
        readable ? memory.get(id, range, signal) : Promise.reject(new StoreError('BLOB_IO', 'unreadable')),
    }
    const svc = service({ driver: createMemoryDriver(), blobs }, { now: () => clock })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    const late = await putBlob(store, message('late'))
    clock = 60_001
    const fresh = await putBlob(store, message('fresh'))
    readable = false
    await assert.rejects(store.append(inbox, [{ blob: late, flags: [], internalDate: 1 }], ORIGIN), code('BLOB_IO'))
    await store.append(inbox, [{ blob: fresh, flags: [], internalDate: 1 }], ORIGIN)
  })

  it('a committed change resolves though its signal aborts before its observe hooks fire', async () => {
    const ac = new AbortController()
    const inner = createInProcessNotifier()
    const notifier: Notifier = {
      ...inner,
      async publish(beacon) {
        ac.abort()
        await inner.publish(beacon)
      },
    }
    const hooks: string[] = []
    const { store, inbox } = await setup(createMemoryDriver(), {
      notifier,
      onEvent: (e: StoreEvent) => hooks.push(e.hook),
    })
    const r = await store.append(inbox, [await input(store, message(1))], ORIGIN, ac.signal)
    assert.deepEqual(r.uids, [1])
    assert.deepEqual(hooks, ['message_appended'])
  })

  it('a committed change resolves though its beacon fails to publish, and reports the failure', async () => {
    const failures: [AccountId, string][] = []
    const notifier: Notifier = {
      ...createInProcessNotifier(),
      publish: async () => {
        throw new Error('bus down')
      },
    }
    const hooks: string[] = []
    const { store, inbox } = await setup(createMemoryDriver(), {
      notifier,
      onEvent: (e: StoreEvent) => hooks.push(e.hook),
      onPublishError: (account: AccountId, err: unknown) => failures.push([account, (err as Error).message]),
    })
    const r = await store.append(inbox, [await input(store, message(1))], ORIGIN)
    assert.deepEqual(r.uids, [1])
    assert.deepEqual(failures, [[ALICE, 'bus down']])
    assert.deepEqual(hooks, ['message_appended'])
  })

  it('pages queries, CHANGEDSINCE and decoding without a known encoding', async () => {
    const driver = createMemoryDriver({ pageSize: 2 })
    const { store, inbox } = await setup(driver)
    const r = await store.append(inbox, await Promise.all([1, 2, 3, 4, 5].map((n) => input(store, message(n)))), ORIGIN)
    const d = await driver.open(ALICE)
    assert.equal(((await d.query(null, { key: 'all' })) as readonly string[]).length, 5)
    assert.deepEqual((await collect(d.changedUids(inbox, 0n))).length, 5)
    const [m] = await collect(store.fetchMeta(inbox, uidSet([r.uids[0] as number]), ['blob'], {}))
    const raw = await store.openPart({ blob: m?.blob as BlobId, start: 0, end: 4, decode: true })
    assert.equal(Buffer.from(await new Response(raw).arrayBuffer()).toString(), 'From')
  })

  it('backup and restore with default paging', async () => {
    const driver = createMemoryDriver()
    const { blobs, store, inbox } = await setup(driver)
    await store.append(inbox, [await input(store, message(1))], ORIGIN)
    const dump = await backupAccount(driver, ALICE)
    await restoreAccount(driver, blobs, fixtureIndexer(), dump, { account: 'copy' as AccountId })
    assert.equal(
      (await backupAccount(driver, 'copy' as AccountId)).mailboxes.find((x) => x.name === 'INBOX')?.messages.length,
      1,
    )
    await driver.close()
  })

  it('ensureAccount passes on errors other than an existing account', async () => {
    const svc = service(
      { driver: createMemoryDriver(), blobs: createMemoryBlobStore() },
      { defaultMailboxes: [{ name: 'a//b', specialUse: [] }] },
    )
    await assert.rejects(svc.ensureAccount(ALICE), code('STORE_CANNOT'))
  })

  it('verify reports a referenced blob that is gone', async () => {
    const { blobs, svc, store, inbox } = await setup(createMemoryDriver())
    const r = await store.append(inbox, [await input(store, message(1))], ORIGIN)
    const [m] = await collect(store.fetchMeta(inbox, uidSet(r.uids), ['blob'], {}))
    await blobs.delete(m?.blob as BlobId)
    assert.deepEqual(
      (await svc.verify(null)).problems.map((p) => p.code),
      ['blob-missing'],
    )
  })
})
