import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AccountId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from 'haraka-suite/store'
import { AccountView } from '../src/view.ts'
import { harness, only, track, USING } from './support.ts'

/** Collects unhandled rejections while `body` runs, then waits two turns so late ones surface. */
async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = []
  const on = (reason: unknown) => seen.push(reason)
  process.on('unhandledRejection', on)
  try {
    await body()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
  } finally {
    process.off('unhandledRejection', on)
  }
  return seen
}

test('an aborted sync rejects to its caller only, and the next sync still runs', async () => {
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  const id = 'acc-abort' as AccountId
  await store.ensureAccount(id)
  const view = new AccountView(await store.open(id))
  const ac = new AbortController()
  ac.abort()
  const seen = await unhandledDuring(async () => {
    await assert.rejects(view.sync(ac.signal), { name: 'AbortError' })
  })
  assert.deepEqual(seen, [])
  await view.sync()
  assert.ok(view.mailboxes.size > 0)
})

test('a request aborted mid-sync leaves the server answering', async () => {
  const h = await harness()
  track(h.close)
  const [created] = await h.call([['Mailbox/get', { accountId: 'acc-alice', ids: null }, 'm']])
  const inbox = (only([created]).list as { id: string; role: string }[]).find((m) => m.role === 'inbox')?.id as string
  const seen = await unhandledDuring(async () => {
    const ac = new AbortController()
    const body = JSON.stringify({
      using: USING,
      methodCalls: [
        ['Email/set', { accountId: 'acc-alice', create: { a: { mailboxIds: { [inbox]: true }, subject: 'x' } } }, 's'],
      ],
    })
    const pending = h.jmap.handle(
      new Request(`${h.url}/jmap/api`, {
        method: 'POST',
        headers: { authorization: 'Bearer alice-token', 'content-type': 'application/json' },
        body,
      }),
      ac.signal,
    )
    ac.abort()
    await pending
  })
  assert.deepEqual(seen, [])
  const [after] = await h.call([['Core/echo', { ok: true }, 'e']])
  assert.deepEqual(after, ['Core/echo', { ok: true }, 'e'])
})
