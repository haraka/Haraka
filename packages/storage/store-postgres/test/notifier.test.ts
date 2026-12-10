import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId } from '@haraka/core'
import { type ChangeBeacon, isResyncBeacon } from '@haraka/store'
import { createPostgresNotifier } from '@haraka/store-postgres'
import { waitFor } from '@haraka/testing'
import pg from 'pg'
import { notifierConformance } from '../../../../conformance/store/notifier-kit.ts'
import { lazyPostgres } from '../../../../conformance/store/postgres.ts'

const exec = promisify(execFile)
const PUBLISHER = path.join(import.meta.dirname, 'support', 'publisher.ts')
const ALICE = 'alice' as AccountId
const BOB = 'bob' as AccountId
const server = lazyPostgres()
let url: string

before(async () => {
  url = await server.url()
})
after(() => server.stop())

const isResync = (b: ChangeBeacon) => isResyncBeacon(b) && b.mailbox === null && b.modseq === 0n

describe('store-postgres LISTEN/NOTIFY notifier', () => {
  it('delivers beacons from another process, filtered by account and mailbox set, after a resync', async () => {
    const channel = 'odd "channel"'
    const n = createPostgresNotifier({ connectionString: url, channel })
    const got = { selected: [] as ChangeBeacon[], account: [] as ChangeBeacon[], bob: [] as ChangeBeacon[] }
    n.subscribe(ALICE, { type: 'selected', mailbox: '1' as MailboxId }, (b) => got.selected.push(b))
    n.subscribe(ALICE, { type: 'account' }, (b) => got.account.push(b))
    n.subscribe(BOB, { type: 'mailboxes', mailboxes: ['2' as MailboxId] }, (b) => got.bob.push(b))
    await waitFor(() => got.bob.length === 1, 'the resync beacons')
    assert.ok([got.selected, got.account, got.bob].every((list) => list.length === 1 && isResync(list[0] as never)))
    const big = `${2n ** 62n + 1n}`
    const beacons = [
      { account: ALICE, mailbox: '1', modseq: '5', types: ['append'] },
      { account: ALICE, mailbox: '2', modseq: '6', types: ['flags', 'expunge'] },
      { account: ALICE, mailbox: null, modseq: '7', types: ['mailbox-update'] },
      { account: BOB, mailbox: '2', modseq: big, types: ['append'] },
      { account: BOB, mailbox: '3', modseq: '1', types: ['append'] },
    ]
    await exec(process.execPath, [PUBLISHER, url, channel, JSON.stringify(beacons)])
    await waitFor(() => got.bob.length === 2 && got.account.length === 4, 'the published beacons')
    const modseqs = (list: ChangeBeacon[]) => list.slice(1).map((b) => b.modseq)
    assert.deepEqual(modseqs(got.selected), [5n, 7n])
    assert.deepEqual(modseqs(got.account), [5n, 6n, 7n])
    assert.deepEqual(got.bob[1], { account: BOB, mailbox: '2', modseq: BigInt(big), types: ['append'] })
    assert.deepEqual(got.account[2]?.types, ['flags', 'expunge'])
    await n.close()
  })

  it('reconnects and resyncs when its LISTEN connection is killed', async () => {
    const n = createPostgresNotifier({ connectionString: url, reconnectMs: 20 })
    const got: ChangeBeacon[] = []
    n.subscribe(ALICE, { type: 'account' }, (b) => got.push(b))
    await waitFor(() => got.length === 1, 'the first resync')
    await n.publish({ account: BOB, mailbox: null, modseq: 1n, types: [] })
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    // the LISTEN connection and the idle publishing connection
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`,
    )
    await admin.end()
    await waitFor(() => got.length === 2, 'the resync after the reconnect')
    await n.publish({ account: ALICE, mailbox: null, modseq: 9n, types: ['metadata'] })
    await waitFor(() => got.length === 3, 'a beacon after the reconnect')
    assert.ok(isResync(got[1] as ChangeBeacon))
    assert.equal(got[2]?.modseq, 9n)
    await n.close()
  })

  it('unsubscribes by the returned function and by signal; an aborted signal subscribes nothing', async () => {
    const n = createPostgresNotifier({ connectionString: url, channel: 'unsub' })
    const kept: ChangeBeacon[] = []
    const dropped: ChangeBeacon[] = []
    const ac = new AbortController()
    n.subscribe(ALICE, { type: 'account' }, (b) => kept.push(b))
    const off = n.subscribe(ALICE, { type: 'account' }, (b) => dropped.push(b))
    n.subscribe(ALICE, { type: 'account' }, (b) => dropped.push(b), ac.signal)
    const aborted = new AbortController()
    aborted.abort()
    n.subscribe(ALICE, { type: 'account' }, (b) => dropped.push(b), aborted.signal)()
    await waitFor(() => kept.length === 1, 'the resync')
    off()
    ac.abort()
    dropped.length = 0
    await n.publish({ account: ALICE, mailbox: null, modseq: 3n, types: [] })
    await waitFor(() => kept.length === 2, 'the beacon')
    assert.deepEqual(dropped, [])
    await n.close()
  })

  it('keeps retrying an unreachable server and stops on close, also mid-connect', async () => {
    let attempts = 0
    const refusing = net.createServer((socket) => {
      attempts++
      socket.destroy()
    })
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve))
    const nowhere = `postgres://x:y@127.0.0.1:${(refusing.address() as net.AddressInfo).port}/none`
    try {
      const away = createPostgresNotifier({ connectionString: nowhere, reconnectMs: 5 })
      away.subscribe(ALICE, { type: 'account' }, () => {})
      await waitFor(() => attempts >= 3, 'two reconnects')
      await away.close()
      const closing = createPostgresNotifier({ connectionString: nowhere })
      closing.subscribe(ALICE, { type: 'account' }, () => {})
      await closing.close()
    } finally {
      await new Promise((resolve) => refusing.close(resolve))
    }
    const quick = createPostgresNotifier({ client: { connectionString: url } })
    const got: ChangeBeacon[] = []
    quick.subscribe(ALICE, { type: 'account' }, (b) => got.push(b))
    await quick.close()
    assert.deepEqual(got, [])
  })
})

notifierConformance('postgres LISTEN/NOTIFY, two clients', async () => {
  const connectionString = await server.url()
  const publisher = createPostgresNotifier({ connectionString, channel: 'kit' })
  const subscriber = createPostgresNotifier({ connectionString, channel: 'kit' })
  return {
    publisher,
    subscriber,
    async destroy() {
      await publisher.close()
      await subscriber.close()
    },
  }
})
