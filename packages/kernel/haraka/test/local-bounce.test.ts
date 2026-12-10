import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '@haraka/auth'
import type { AccountId, Uid } from '@haraka/core'
import type { QueueItem } from '@haraka/queue'
import { type AccountStore, storeServiceRef, uidRange } from '@haraka/store'
import { waitFor } from '@haraka/testing'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { memoryQueue } from '../../../services/deliver/test/support/memory-queue.ts'
import { definePlugin } from '../src/define.ts'
import { Client, type Started, start } from './support.ts'

/**
 * A trusted (relaying) client: its senders count as verified, so the backscatter rule leaves the
 * RFC 3461 reports alone and nothing is refused before the 250. backscatter.test.ts covers unverified senders.
 */
const trusted = definePlugin({ name: 'trusted', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })

async function texts(acc: AccountStore, mailbox: Parameters<AccountStore['status']>[0]): Promise<string[]> {
  const out: string[] = []
  for await (const page of acc.fetchMeta(mailbox, uidRange(1 as Uid, 0xffffffff as Uid), ['blob', 'size'], {})) {
    for (const m of page) {
      const raw = await acc.openPart({ blob: m.blob as NonNullable<typeof m.blob>, start: 0, end: m.size as number })
      out.push(await new Response(raw).text())
    }
  }
  return out
}

/** RFC 5321 §6.1: mail accepted for a local mailbox that cannot take it is bounced to the return path. */
describe('local delivery failures bounce to the sender', () => {
  let s: Started
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@local.test'] },
      { name: 'bob', emails: ['bob@local.test'], quota: { storage: 1, messages: null, mailboxes: null } },
    ],
    domains: [{ name: 'local.test' }],
  })
  before(async () => {
    s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        outbound: { main: { poll: '50ms' } },
        plugins: 'trusted',
      },
      { queue, plugins: [trusted], services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => s.stop())

  async function send(from: string, rcpt: string, extra = '', subject = 'to bob'): Promise<void> {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    assert.match(await c.send(`MAIL FROM:<${from}>${extra}`), /^250 /)
    assert.match(await c.send(`RCPT TO:<${rcpt}>`), /^250 /)
    await c.send('DATA')
    c.write(`Subject: ${subject}\r\nMessage-ID: <${subject.replace(/ /g, '.')}@c.test>\r\n\r\nbody\r\n.\r\n`)
    assert.match(await c.read(), /^250 /)
    c.close()
  }

  /** The INBOX messages of `account`, as raw text, once there are `want` of them. */
  function inbox(account: string, want: number): Promise<string[]> {
    return waitFor(
      async () => {
        const acc = await s.server.services
          .get(storeServiceRef)
          .open(account as AccountId)
          .catch(() => null)
        if (acc === null) return undefined
        try {
          const box = (await acc.mailboxes()).find((m) => m.name === 'INBOX')
          if (box && (await acc.status(box.id)).messages >= want) return await texts(acc, box.id)
          return undefined
        } finally {
          await acc.close()
        }
      },
      `${want} message(s) in the INBOX of ${account}`,
      { intervalMs: 20 },
    )
  }

  it('a full mailbox (552 5.2.2) produces an RFC 3464 DSN in the local sender INBOX', async () => {
    await send('alice@local.test', 'bob@local.test', ' RET=HDRS ENVID=env-1')
    const [dsn] = await inbox('alice', 1)
    assert.ok(dsn, 'no bounce reached the sender')
    assert.match(dsn, /^To: <alice@local\.test>\r$/m)
    assert.match(dsn, /^Reporting-MTA: dns; mx\.test\r$/m)
    assert.match(dsn, /report-type=delivery-status/)
    assert.match(dsn, /^Original-Envelope-Id: env-1\r$/m)
    assert.match(dsn, /^Final-Recipient: rfc822; bob@local\.test\r$/m)
    assert.match(dsn, /^Action: failed\r$/m)
    assert.match(dsn, /^Status: 5\.2\.2\r$/m)
    assert.match(dsn, /^Diagnostic-Code: smtp; 552 5\.2\.2 Mailbox full\r$/m)
    assert.match(dsn, /^Content-Type: text\/rfc822-headers\r$/m)
    assert.doesNotMatch(dsn, /^body\r$/m)
  })
})

describe('DSN options of local delivery outcomes (RFC 3461), reports held in the queue', () => {
  let s: Started
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@local.test'] },
      { name: 'bob', emails: ['bob@local.test'], quota: { storage: 1, messages: null, mailboxes: null } },
    ],
    domains: [{ name: 'local.test' }],
  })
  before(async () => {
    s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        outbound: { main: { enabled: false } },
        plugins: 'trusted',
      },
      { queue, plugins: [trusted], services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => s.stop())

  /** Sends one message and resolves with the DSNs queued for it once the delivery step has recorded it. */
  async function reports(
    from: string,
    rcpt: string,
    params = '',
    mailParams = '',
  ): Promise<{ item: QueueItem; body: string }[]> {
    const seen = queue.log.length
    const before = new Set((await queue.list({ class: 'dsn' }, { limit: 100 })).items.map((i) => i.id))
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send(`MAIL FROM:<${from}>${mailParams}`)
    assert.match(await c.send(`RCPT TO:<${rcpt}>${params}`), /^250 /)
    await c.send('DATA')
    c.write('Subject: options\r\n\r\nthe body\r\n.\r\n')
    assert.match(await c.read(), /^250 /)
    c.close()
    await waitFor(
      () => queue.log.slice(seen).some((r) => r.op === 'complete' && r.rcpts[0]?.address.address === rcpt),
      `the delivery step to record the message to ${rcpt}`,
    )
    const items = (await queue.list({ class: 'dsn' }, { limit: 100 })).items.filter((i) => !before.has(i.id))
    return Promise.all(
      items.map(async (item) => ({ item, body: await new Response(await queue.body(item.id)).text() })),
    )
  }

  it('a remote sender gets a failed DSN with a null return path and the full message (RET=FULL)', async () => {
    const [dsn, more] = await reports('far@remote.test', 'bob@local.test', '', ' RET=FULL')
    assert.equal(more, undefined)
    assert.ok(dsn)
    assert.equal(dsn.item.mailFrom.isNull(), true)
    assert.deepEqual(
      dsn.item.rcpts.map((r) => r.address.address),
      ['far@remote.test'],
    )
    assert.match(dsn.body, /^Action: failed\r$/m)
    assert.match(dsn.body, /^Content-Type: message\/rfc822\r$/m)
    assert.match(dsn.body, /^the body\r$/m)
  })

  it('NOTIFY=NEVER and a null sender get no DSN', async () => {
    assert.deepEqual(await reports('far@remote.test', 'bob@local.test', ' NOTIFY=NEVER'), [])
    assert.deepEqual(await reports('', 'bob@local.test'), [])
  })

  it('NOTIFY=SUCCESS gets a delivered DSN with the ORCPT', async () => {
    const [dsn] = await reports('far@remote.test', 'alice@local.test', ' NOTIFY=SUCCESS ORCPT=rfc822;alice@local.test')
    assert.ok(dsn)
    assert.match(dsn.body, /^Action: delivered\r$/m)
    assert.match(dsn.body, /^Status: 2\.0\.0\r$/m)
    assert.match(dsn.body, /^Original-Recipient: rfc822; alice@local\.test\r$/m)
  })
})
