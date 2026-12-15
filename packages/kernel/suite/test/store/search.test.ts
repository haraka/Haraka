import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountDriver,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemorySearchIndex,
  createSearchIndexer,
  type MailStoreDriver,
  MAX_TERM_CANDIDATES,
  type SearchIndex,
  type SearchQuery,
  StoreError,
  uidSet,
  uidsOf,
} from '#store'
import { waitFor } from '@haraka/testing'
import { ALICE, boxId, input, message, ORIGIN, service } from '../../../../../conformance/store/kit.ts'

const subject = (value: string) => ({ key: 'text', field: 'subject', value }) as const

describe('background search indexing', () => {
  it('indexes after commit, and finds mail the index has not seen yet', async () => {
    const index = createMemorySearchIndex()
    const svc = service(
      { driver: createMemoryDriver(), blobs: createMemoryBlobStore() },
      { indexer: messageIndexer, search: index },
    )
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    const r = await store.append(inbox, [await input(store, message('hello'))], ORIGIN)
    // the search runs before the background step: found through the post-watermark scan
    assert.deepEqual([...uidsOf(await store.search(inbox, subject('HELLO')))], r.uids)
    await waitFor(async () => (await index.watermark(ALICE)) >= r.modseq, 'the index to catch up')
    for (let i = 0; i < 5; i++) await store.append(inbox, [await input(store, message(`more ${i}`))], ORIGIN)
    await waitFor(
      async () => (await index.watermark(ALICE)) === (await store.status(inbox)).highestModseq,
      'the index to catch up',
    )
    assert.deepEqual([...uidsOf(await store.search(inbox, subject('more')))], [2, 3, 4, 5, 6])
    await store.close()
    await svc.close()
  })

  it('reports a failed step and retries it on the next commit', async () => {
    const inner = createMemorySearchIndex()
    let fail = true
    const index: SearchIndex = {
      ...inner,
      apply: async (account, batch, signal) => {
        if (fail) throw new Error('index down')
        return inner.apply(account, batch, signal)
      },
    }
    const errors: unknown[] = []
    const svc = service(
      { driver: createMemoryDriver(), blobs: createMemoryBlobStore() },
      { indexer: messageIndexer, search: index, onSearchError: (_, err) => errors.push(err) },
    )
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    await store.append(inbox, [await input(store, message('one'))], ORIGIN)
    await waitFor(() => errors.length > 0, 'a failed step')
    assert.equal((errors[0] as Error).message, 'index down')
    assert.equal(await inner.watermark(ALICE), 0n)
    fail = false
    const r = await store.append(inbox, [await input(store, message('two'))], ORIGIN)
    await waitFor(async () => (await inner.watermark(ALICE)) >= r.modseq, 'the retried step')
    await store.close()
    await svc.close()
  })
})

describe('createSearchIndexer', () => {
  async function setup() {
    const driver = createMemoryDriver()
    const svc = service({ driver, blobs: createMemoryBlobStore() }, { indexer: messageIndexer })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    for (let i = 0; i < 7; i++) await store.append(inbox, [await input(store, message(i))], ORIGIN)
    return { driver, store, inbox }
  }

  it('catches up in batches and coalesces kicks during a run', async () => {
    const { driver, store } = await setup()
    const index = createMemorySearchIndex()
    let applied = 0
    const counting: SearchIndex = {
      ...index,
      apply: (a, b, s) => {
        applied++
        return index.apply(a, b, s)
      },
    }
    const indexer = createSearchIndexer({ driver, index: counting, batchSize: 2 })
    indexer.kick(ALICE)
    indexer.kick(ALICE)
    indexer.kick(ALICE)
    await indexer.idle()
    assert.equal(await index.watermark(ALICE), await driver.open(ALICE).then((d) => d.highestModseq()))
    const log = await (await driver.open(ALICE)).changesSince(0n, 1000)
    // pages of 2 entries, then one more run for the coalesced kicks, which finds nothing to apply
    assert.equal(applied, Math.ceil((log.status === 'ok' ? log.changes.length : 0) / 2))
    const steps = applied
    await indexer.close()
    indexer.kick(ALICE)
    await indexer.idle()
    assert.equal(applied, steps)
    await store.close()
  })

  it('stops a catch-up on a store failure and leaves the watermark', async () => {
    const { driver } = await setup()
    const failing: MailStoreDriver = {
      ...driver,
      async open(account: AccountId, signal) {
        const d = await driver.open(account, signal)
        return {
          ...d,
          // biome-ignore lint/correctness/useYield: fails before the first page, like a store process going away
          async *meta(): AsyncGenerator<never> {
            throw new StoreError('STORE_UNAVAILABLE', 'store process gone')
          },
        } satisfies AccountDriver
      },
    }
    const index = createMemorySearchIndex()
    const errors: unknown[] = []
    const indexer = createSearchIndexer({ driver: failing, index, onError: (_, e) => errors.push(e) })
    indexer.kick(ALICE)
    await indexer.idle()
    assert.equal((errors[0] as StoreError).code, 'STORE_UNAVAILABLE')
    assert.equal(await index.watermark(ALICE), 0n)
    await indexer.close()
  })

  it('rebuilds when the change log no longer reaches the watermark, and yields to a faster indexer', async () => {
    const { driver, store, inbox } = await setup()
    const d = await driver.open(ALICE)
    await d.trimTombstones((await d.highestModseq()) + 1n)
    const index = createMemorySearchIndex()
    const indexer = createSearchIndexer({ driver, index })
    assert.equal(await indexer.catchUp(ALICE), await d.highestModseq())
    assert.deepEqual([...uidsOf(await store.search(inbox, subject('message 3')))], [4])
    // another indexer moves the watermark while this one rebuilds: this one stops where the other got to
    const raced = createMemorySearchIndex()
    let first = true
    const racing: SearchIndex = {
      ...raced,
      async apply(account, batch, signal) {
        if (first) {
          first = false
          await raced.apply(account, { since: 0n, through: 3n, docs: [], placements: [] })
        }
        return raced.apply(account, batch, signal)
      },
    }
    assert.equal(await createSearchIndexer({ driver, index: racing }).catchUp(ALICE), 3n)
    await d.close()
    await store.close()
  })

  it('applies a commit larger than a batch in batches that move the watermark only at its end', async () => {
    const { driver, store, inbox } = await setup()
    const index = createMemorySearchIndex()
    const sizes: number[] = []
    const watermarks: bigint[] = []
    const recording: SearchIndex = {
      ...index,
      async apply(account, batch, signal) {
        sizes.push(batch.placements.length, batch.docs.length)
        const at = await index.apply(account, batch, signal)
        watermarks.push(at)
        return at
      },
    }
    const indexer = createSearchIndexer({ driver, index: recording, batchSize: 2 })
    const before = await indexer.catchUp(ALICE)
    sizes.length = 0
    watermarks.length = 0
    const inputs = []
    for (let i = 0; i < 5; i++) inputs.push(await input(store, message(`bulk ${i}`)))
    const r = await store.append(inbox, inputs, ORIGIN)
    assert.equal(await indexer.catchUp(ALICE), r.modseq)
    assert.ok(Math.max(...sizes) <= 2)
    assert.deepEqual(watermarks, [before, before, r.modseq])
    assert.deepEqual([...uidsOf(await store.search(inbox, subject('bulk')))], r.uids)
    const found = []
    for await (const page of index.candidates(ALICE, inbox, {
      op: 'and',
      terms: [{ field: 'subject', value: 'bulk' }],
    }))
      found.push(...page.map((l) => l.uid))
    assert.deepEqual(found, r.uids)
    // a step of flag changes alone places nothing and still moves the watermark
    const flagged = await store.store(inbox, uidSet(r.uids), { op: 'add', flags: ['\\Flagged'] }, null, ORIGIN)
    assert.deepEqual([...uidsOf(flagged.modified)], r.uids)
    assert.equal(await indexer.catchUp(ALICE), await store.status(inbox).then((s) => s.highestModseq))
    await store.close()
  })

  it('stops paging a large commit once another indexer moved the watermark', async () => {
    const { driver, store, inbox } = await setup()
    const index = createMemorySearchIndex()
    await createSearchIndexer({ driver, index }).catchUp(ALICE)
    const inputs = []
    for (let i = 0; i < 5; i++) inputs.push(await input(store, message(`raced ${i}`)))
    const r = await store.append(inbox, inputs, ORIGIN)
    let first = true
    const racing: SearchIndex = {
      ...index,
      async apply(account, batch, signal) {
        if (first) {
          first = false
          await index.apply(account, { since: batch.since, through: r.modseq, docs: [], placements: [] })
        }
        return index.apply(account, batch, signal)
      },
    }
    assert.equal(await createSearchIndexer({ driver, index: racing, batchSize: 2 }).catchUp(ALICE), r.modseq)
    const found = []
    for await (const page of index.candidates(ALICE, inbox, {
      op: 'and',
      terms: [{ field: 'subject', value: 'raced' }],
    }))
      found.push(...page)
    assert.deepEqual(found, [])
    await store.close()
  })
})

describe('a text term with more candidates than the planner keeps', () => {
  it('is evaluated by scanning: the planner stops reading its candidates past MAX_TERM_CANDIDATES', async () => {
    const driver = createMemoryDriver()
    const inner = createMemorySearchIndex()
    let closedEarly = false
    const index: SearchIndex = {
      ...inner,
      async *candidates(_account, mailbox) {
        let done = false
        try {
          const page = Array.from({ length: 1000 }, (_, i) => ({ mailbox: mailbox as MailboxId, uid: i + 1000 }))
          for (let n = 0; n <= MAX_TERM_CANDIDATES; n += page.length) yield page
          done = true
        } finally {
          closedEarly = !done
        }
      },
    }
    const svc = service({ driver, blobs: createMemoryBlobStore() }, { indexer: messageIndexer, search: index })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    const r = await store.append(
      inbox,
      [await input(store, message('wanted')), await input(store, message('other'))],
      ORIGIN,
    )
    await createSearchIndexer({ driver, index }).catchUp(ALICE)
    assert.deepEqual([...uidsOf(await store.search(inbox, subject('wanted')))], [r.uids[0]])
    assert.equal(closedEarly, true)
    await store.close()
    await svc.close()
  })
})

describe('searchWithIndex through the store', () => {
  it('combines candidates across mailboxes as the store without an index does', async () => {
    const driver = createMemoryDriver()
    const blobs = createMemoryBlobStore()
    const index = createMemorySearchIndex()
    const svc = service({ driver, blobs }, { indexer: messageIndexer, search: index, indexInBackground: false })
    const plain = service({ driver, blobs }, { indexer: messageIndexer })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const oracle = await plain.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    const archive = await boxId(store, 'Archive')
    await store.append(inbox, [await input(store, message('alpha beta'))], ORIGIN)
    await store.append(inbox, [await input(store, message('alpha'), ['\\Flagged'])], ORIGIN)
    await store.append(archive, [await input(store, message('alpha gamma'))], ORIGIN)
    await createSearchIndexer({ driver, index }).catchUp(ALICE)
    const queries: SearchQuery[] = [
      { op: 'and', of: [subject('alpha'), subject('beta')] },
      { op: 'or', of: [subject('beta'), subject('gamma')] },
      { op: 'and', of: [subject('alpha'), { op: 'not', of: subject('beta') }] },
      { op: 'and', of: [subject('alpha'), { key: 'flag', flag: '\\Flagged', present: true }] },
      { op: 'or', of: [subject('beta'), { key: 'flag', flag: '\\Flagged', present: true }] },
      { key: 'header', name: 'Subject', value: 'GAMMA' },
      { key: 'flag', flag: '\\Flagged', present: true },
    ]
    for (const q of queries) {
      const got = (await store.searchAccount(null, q)).map((r) => [r.mailbox, [...uidsOf(r.uids)]])
      const want = (await oracle.searchAccount(null, q)).map((r) => [r.mailbox, [...uidsOf(r.uids)]])
      assert.deepEqual(got, want, JSON.stringify(q))
    }
    assert.deepEqual(
      (await store.searchAccount(null, { op: 'and', of: [subject('alpha'), subject('beta')] }))
        .map((r) => [r.mailbox, [...uidsOf(r.uids)]])
        .filter(([, u]) => (u as number[]).length),
      [[inbox, [1]]],
    )
  })
})

describe('expunge', () => {
  it('removes an expunged message the index already holds', async () => {
    const driver = createMemoryDriver()
    const svc = service({ driver, blobs: createMemoryBlobStore() }, { indexer: messageIndexer })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    await store.append(inbox, [await input(store, message('doomed'), ['\\Deleted'])], ORIGIN)
    const index = createMemorySearchIndex()
    const indexer = createSearchIndexer({ driver, index })
    const find = async () => {
      const out = []
      for await (const page of index.candidates(ALICE, null, {
        op: 'and',
        terms: [{ field: 'subject', value: 'doomed' }],
      }))
        out.push(...page)
      return out
    }
    await indexer.catchUp(ALICE)
    assert.deepEqual(await find(), [{ mailbox: inbox, uid: 1 }])
    await store.expunge(inbox, null, ORIGIN)
    await indexer.catchUp(ALICE)
    assert.deepEqual(await find(), [])
    await store.close()
  })
})

describe('mailbox deletion', () => {
  it('drops the mailbox from the index', async () => {
    const driver = createMemoryDriver()
    const svc = service({ driver, blobs: createMemoryBlobStore() }, { indexer: messageIndexer })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const tmp = await store.createMailbox('Tmp', {}, ORIGIN)
    await store.append(tmp.id, [await input(store, message('gone'))], ORIGIN)
    const index = createMemorySearchIndex()
    const indexer = createSearchIndexer({ driver, index })
    await indexer.catchUp(ALICE)
    const find = async () => {
      const out = []
      for await (const page of index.candidates(ALICE, null, {
        op: 'and',
        terms: [{ field: 'subject', value: 'gone' }],
      }))
        out.push(...page)
      return out
    }
    assert.deepEqual(await find(), [{ mailbox: tmp.id, uid: 1 }])
    await store.deleteMailbox(tmp.id, ORIGIN)
    await indexer.catchUp(ALICE)
    assert.deepEqual(await find(), [])
    await store.close()
  })
})

describe('deleteAccount', () => {
  it('resets the account in the search index', async () => {
    const index = createMemorySearchIndex()
    const driver = createMemoryDriver()
    const svc = service(
      { driver, blobs: createMemoryBlobStore() },
      { indexer: messageIndexer, search: index, indexInBackground: false },
    )
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    await store.append(await boxId(store, 'INBOX'), [await input(store, message('x'))], ORIGIN)
    await createSearchIndexer({ driver, index }).catchUp(ALICE)
    assert.ok((await index.watermark(ALICE)) > 0n)
    await svc.deleteAccount(ALICE)
    assert.equal(await index.watermark(ALICE), 0n)
  })
})
