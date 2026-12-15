import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import { directoryServiceRef } from 'haraka-suite/auth'
import { type AccountId, dnsServiceRef, jsonSink, type Uid } from '#core'
import { directDeliverRef } from '#queue'
import { metadataScriptStore } from '../../suite/src/sieve/index.ts'
import { StoreError, storeServiceRef, uidRange } from 'haraka-suite/store'
import { waitFor } from '@haraka/testing'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { assertLogIds, LogCapture, marksFromChannels, writerSource } from '../../../../tools/log-ids/index.ts'
import { memoryDirectory, quota } from '../../suite/test/deliver/support/directory.ts'
import { memoryQueue } from '../../suite/test/deliver/support/memory-queue.ts'
import { definePlugin } from '../src/define.ts'
import { allLocalRecipients, defaultEnqueue, jsonNotes } from '../src/queue-default.ts'
import { Client, type Started, start } from './support.ts'

async function mailboxMessages(s: Started, account: string, mailboxName = 'INBOX'): Promise<string[]> {
  const store = s.server.services.get(storeServiceRef)
  let acc: Awaited<ReturnType<typeof store.open>>
  try {
    acc = await store.open(account as AccountId)
  } catch (err) {
    if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return []
    throw err
  }
  try {
    const box = (await acc.mailboxes()).find((m) => m.name === mailboxName)
    if (!box) return []
    const out: string[] = []
    for await (const page of acc.fetchMeta(box.id, uidRange(1 as Uid, 0xffffffff as Uid), ['blob', 'size'], {})) {
      for (const m of page) {
        const raw = await acc.openPart({
          blob: m.blob as NonNullable<typeof m.blob>,
          start: 0,
          end: m.size as number,
        })
        out.push(await new Response(raw).text())
      }
    }
    return out
  } finally {
    await acc.close()
  }
}

async function sendMail(
  port: number,
  from: string,
  rcpts: readonly string[],
  opts: { body?: string; mail?: string; rcpt?: string } = {},
): Promise<string[]> {
  const c = await Client.connect(port)
  try {
    await c.read()
    await c.send('EHLO client.test')
    await c.send('XCLIENT ADDR=1.1.1.10')
    await c.send('EHLO client.test')
    const out = [await c.send(`MAIL FROM:<${from}>${opts.mail ?? ''}`)]
    for (const r of rcpts) out.push(await c.send(`RCPT TO:<${r}>${opts.rcpt ?? ''}`))
    if (!out.slice(1).some((r) => r.startsWith('250'))) return out
    const data = await c.send('DATA')
    if (!data.startsWith('354')) return [...out, data]
    const payload =
      opts.body ?? `From: <${from}>\r\nTo: ${rcpts.join(', ')}\r\nSubject: direct test\r\n\r\nhello direct\r\n`
    c.write(`${payload}.\r\n`)
    out.push(await c.read())
    return out
  } finally {
    c.close()
  }
}

function makeDirectory() {
  return memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@local.test'] },
      { name: 'bob', emails: ['bob@local.test'] },
      { name: 'carol', emails: ['carol@local.test'], quota: quota(1) },
      { name: 'dave', emails: ['dave@local.test'], disabled: true },
    ],
    domains: [{ name: 'local.test' }, { name: 'relay.test', kind: 'relay' }],
  })
}

/** The client is 1.1.1.10 through XCLIENT: SPF skips the loopback peer, a private address (as are the TEST-NETs). */
const XCLIENT_PEER = { xclient: { hosts: '127.0.0.1' } }

const dns = zoneResolver({
  'forged.test': { TXT: ['v=spf1 -all'], MX: [{ exchange: 'mx.forged.test', priority: 10 }] },
  'good.test': { TXT: ['v=spf1 ip4:1.1.1.10 -all'], MX: [{ exchange: 'mx.good.test', priority: 10 }] },
})

async function setSieve(s: Started, account: string, source: string) {
  const scripts = metadataScriptStore(s.server.services.get(storeServiceRef))
  await scripts.put(account as AccountId, 'main', source)
  const [script] = await scripts.list(account as AccountId)
  await scripts.activate(account as AccountId, (script as { id: string }).id)
}

describe('Lever 4: deliver.ini [main] direct_local', () => {
  it('delivers local mail straight to the store without touching the queue, preserving headers and log IDs', async () => {
    const queue = memoryQueue()
    let enqueues = 0
    const origEnqueue = queue.enqueue.bind(queue)
    queue.enqueue = async (req, sig) => {
      enqueues++
      return origEnqueue(req, sig)
    }
    const queueOkReceipts: string[] = []
    const observeQueueOk = definePlugin({
      name: 'observe-qok',
      hooks: {
        mail: (ctx) => {
          ;(ctx.session as unknown as { connection: { auth_results(s: string): void } }).connection.auth_results(
            'spf=pass',
          )
        },
        queue_ok: (_ctx, receipt) => {
          queueOkReceipts.push(receipt.id)
        },
      },
    })
    const source = writerSource()
    const capture = new LogCapture([source])
    const seenSessions = new Set<string>()
    const stopDeliveryMarks = marksFromChannels(capture, {
      sessionStart: 'haraka:noop:session:start',
      sessionEnd: 'haraka:noop:session:end',
      txnStart: 'haraka:noop:txn:start',
      txnEnd: 'haraka:noop:txn:end',
      deliveryStart: 'haraka:delivery:start',
      deliveryEnd: 'haraka:delivery:end',
    })
    const onTxnStart = (m: unknown) => {
      const { session, txn } = m as { session: string; txn: string }
      capture.txnStart(session, Number(txn.split('.').at(-1)))
    }
    const onTxnEnd = (m: unknown) => {
      const { txn } = m as { txn: string }
      const dot = txn.lastIndexOf('.')
      capture.txnEnd(txn.slice(0, dot), Number(txn.slice(dot + 1)))
    }
    diagnostics_channel.subscribe('haraka:transaction:start', onTxnStart)
    diagnostics_channel.subscribe('haraka:transaction:end', onTxnEnd)
    const stopMarks = () => {
      diagnostics_channel.unsubscribe('haraka:transaction:start', onTxnStart)
      diagnostics_channel.unsubscribe('haraka:transaction:end', onTxnEnd)
      stopDeliveryMarks()
    }
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        outbound: { main: { enabled: false } },
        deliver: { main: { direct_local: true } },
        plugins: 'spf\nobserve-qok',
        smtp: XCLIENT_PEER,
      },
      {
        queue,
        plugins: [observeQueueOk],
        log: {
          sinks: [
            jsonSink((l) => {
              const rec = JSON.parse(l) as { conn_id?: string }
              if (rec.conn_id && !seenSessions.has(rec.conn_id)) {
                seenSessions.add(rec.conn_id)
                capture.sessionStart(rec.conn_id)
              }
              source.write(`${l}\n`)
            }),
          ],
          level: 'debug',
        },
        services: [
          { ref: directoryServiceRef, impl: makeDirectory() },
          { ref: dnsServiceRef, impl: dns },
        ],
      },
    )
    const events: { type: string; recipients: { address: string; mailbox: string | null }[] }[] = []
    const onLocal = (m: unknown) => void events.push(m as (typeof events)[number])
    diagnostics_channel.subscribe('haraka:delivery:local', onLocal)
    try {
      const out = await sendMail(s.port, 'sender@good.test', ['alice@local.test'])
      assert.match(out.at(-1) ?? '', /^250 2\.0\.0 Delivered \(/)
      assert.deepEqual(
        events.map((e) => [e.type, e.recipients.map((r) => [r.address, r.mailbox])]),
        [['delivered', [['alice@local.test', 'INBOX']]]],
      )
      assert.equal(enqueues, 0, 'queue.enqueue must not be called on direct_local happy path')
      assert.equal(queueOkReceipts.length, 1, 'queue_ok still fires')
      const msgs = await mailboxMessages(s, 'alice')
      assert.equal(msgs.length, 1)
      assert.match(msgs[0] ?? '', /^Received: from client\.test/m)
      assert.match(msgs[0] ?? '', /^Authentication-Results:/m)
      assert.match(msgs[0] ?? '', /hello direct/)

      // Multi-recipient local-only also succeeds directly with zero queue writes
      const multi = await sendMail(s.port, 'sender@good.test', ['alice@local.test', 'bob@local.test'])
      assert.match(multi.at(-1) ?? '', /^250 2\.0\.0 Delivered \(/)
      assert.equal(enqueues, 0)
      assert.equal((await mailboxMessages(s, 'alice')).length, 2)
      assert.equal((await mailboxMessages(s, 'bob')).length, 1)

      capture.stop()
      assertLogIds(capture)
    } finally {
      diagnostics_channel.unsubscribe('haraka:delivery:local', onLocal)
      stopMarks()
      await s.stop()
    }
  })

  it('enforces Sieve fileinto, Sieve reject, Sieve vacation, and over-quota synchronously', async () => {
    const queue = memoryQueue()
    let enqueues = 0
    const origEnqueue = queue.enqueue.bind(queue)
    queue.enqueue = async (req, sig) => {
      enqueues++
      return origEnqueue(req, sig)
    }
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        outbound: { main: { enabled: false } },
        deliver: { main: { direct_local: true } },
        plugins: 'spf',
        smtp: XCLIENT_PEER,
      },
      {
        queue,
        services: [
          { ref: directoryServiceRef, impl: makeDirectory() },
          { ref: dnsServiceRef, impl: dns },
        ],
      },
    )
    try {
      await setSieve(
        s,
        'alice',
        'require ["fileinto", "mailbox", "vacation"];\r\nfileinto :create "Work";\r\nvacation "Away";',
      )
      await setSieve(s, 'bob', 'require "reject";\r\nreject "No spam please";')

      // Sieve fileinto + vacation (verified sender gets vacation queued, message filed into Work)
      const filed = await sendMail(s.port, 'sender@good.test', ['alice@local.test'])
      assert.match(filed.at(-1) ?? '', /^250 2\.0\.0 Delivered \(/)
      assert.equal((await mailboxMessages(s, 'alice', 'Work')).length, 1)
      assert.equal((await mailboxMessages(s, 'alice', 'INBOX')).length, 0)
      const vacItems = (await queue.list({}, { limit: 20 })).items
      assert.equal(vacItems.length, 1)
      assert.equal(vacItems[0]?.rcpts[0]?.address.address, 'sender@good.test')

      // Unverified sender gets NO vacation reply (backscatter policy preserved)
      const beforeVac = enqueues
      const forged = await sendMail(s.port, 'victim@forged.test', ['alice@local.test'])
      assert.match(forged.at(-1) ?? '', /^250 2\.0\.0 Delivered \(/)
      assert.equal(enqueues, beforeVac)

      // Sieve reject refuses synchronously at end of DATA with 550 5.7.1, nothing queued
      const rej = await sendMail(s.port, 'victim@forged.test', ['bob@local.test'])
      assert.equal(rej.at(-1), '550 5.7.1 No spam please')
      assert.equal(enqueues, beforeVac)

      // Non-ASCII Sieve reject reason sanitizes to printable ASCII per RFC 5429 §2.1.1
      await setSieve(s, 'bob', 'require "reject";\r\nreject "Bin nicht da – später";')
      const rejUtf8 = await sendMail(s.port, 'victim@forged.test', ['bob@local.test'])
      assert.equal(rejUtf8.at(-1), '550 5.7.1 Rejected by the recipient')

      // Over-quota refuses synchronously at end of DATA with 552 5.2.2, nothing queued
      const oq = await sendMail(s.port, 'sender@good.test', ['carol@local.test'])
      assert.equal(oq.at(-1), '552 5.2.2 Mailbox full')
      assert.equal(enqueues, beforeVac)
    } finally {
      await s.stop()
    }
  })

  it('falls back cleanly to the queue on transient store error, deliver throw, mixed local+relay, NOTIFY=SUCCESS, or multi-rcpt partial failure', async () => {
    const queue = memoryQueue()
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        outbound: { main: { enabled: false } },
        deliver: { main: { direct_local: true } },
        plugins: 'spf',
        smtp: XCLIENT_PEER,
      },
      {
        queue,
        services: [
          { ref: directoryServiceRef, impl: makeDirectory() },
          { ref: dnsServiceRef, impl: dns },
        ],
      },
    )
    try {
      const handle = s.server.services.get(directDeliverRef)
      const realDeliver = handle.deliver.deliver.bind(handle.deliver)
      let mode: 'defer' | 'throw' | 'normal' = 'defer'
      ;(handle.deliver as { deliver: typeof realDeliver }).deliver = async (item, body, signal) => {
        if (mode === 'defer') {
          mode = 'normal'
          return new Map([
            [
              'alice@local.test',
              { outcome: 'deferred', reply: { code: 451, enhanced: '4.3.0', lines: ['Transient store lock'] } },
            ],
          ])
        }
        if (mode === 'throw') {
          mode = 'normal'
          throw new StoreError('STORE_UNAVAILABLE', 'simulated transient store crash', { temporary: true })
        }
        return realDeliver(item, body, signal)
      }

      // 1. Transient deferral -> falls back to queue, returns 250 Message Queued, worker delivers
      const r1 = await sendMail(s.port, 'sender@good.test', ['alice@local.test'])
      assert.match(r1.at(-1) ?? '', /^250 2\.0\.0 Message Queued \(/)
      await waitFor(async () => (await mailboxMessages(s, 'alice')).length >= 1, 'the worker to deliver to alice')
      assert.equal((await mailboxMessages(s, 'alice')).length, 1)

      // 2. Deliver throws -> falls back to queue, returns 250 Message Queued, worker delivers
      mode = 'throw'
      const r2 = await sendMail(s.port, 'sender@good.test', ['alice@local.test'])
      assert.match(r2.at(-1) ?? '', /^250 2\.0\.0 Message Queued \(/)
      await waitFor(async () => (await mailboxMessages(s, 'alice')).length >= 2, 'the worker to deliver to alice')
      assert.equal((await mailboxMessages(s, 'alice')).length, 2)

      // 3. Mixed local + relay -> goes to queue (no partial direct deliver)
      const r3 = await sendMail(s.port, 'sender@good.test', ['alice@local.test', 'ext@relay.test'])
      assert.match(r3.at(-1) ?? '', /^250 2\.0\.0 Message Queued \(/)
      const queuedRelay = (await queue.list({}, { limit: 20 })).items.filter(
        (i) => i.destination.domain === 'relay.test',
      )
      assert.equal(queuedRelay.length, 1)

      // 4. Verified sender with NOTIFY=SUCCESS -> goes through queue so SUCCESS DSN is generated without double-delivery
      const aliceBeforeSuccess = (await mailboxMessages(s, 'alice')).length
      const seenSuccess = queue.log.length
      const rSuccess = await sendMail(s.port, 'sender@good.test', ['alice@local.test'], { rcpt: ' NOTIFY=SUCCESS' })
      assert.match(rSuccess.at(-1) ?? '', /^250 2\.0\.0 Message Queued \(/)
      await waitFor(
        () => queue.log.slice(seenSuccess).some((e) => e.op === 'complete'),
        'the queue to complete the item',
      )
      assert.equal((await mailboxMessages(s, 'alice')).length, aliceBeforeSuccess + 1)

      // 5. Multi-rcpt where alice succeeds and bob rejects -> alice is delivered once (NOT double-delivered),
      //    only bob falls back to the queue for DSN handling
      await setSieve(s, 'bob', 'require "reject"; reject "Rejected";')
      const aliceBefore = (await mailboxMessages(s, 'alice')).length
      const seen = queue.log.length
      const r4 = await sendMail(s.port, 'sender@good.test', ['alice@local.test', 'bob@local.test'])
      assert.match(r4.at(-1) ?? '', /^250 2\.0\.0 Message Queued \(/)
      await waitFor(() => queue.log.slice(seen).some((e) => e.op === 'complete'), 'the queue to complete the item')
      assert.equal((await mailboxMessages(s, 'alice')).length, aliceBefore + 1)
      const dsns = (await queue.list({}, { limit: 20 })).items.filter((i) => i.mailFrom.isNull())
      assert.ok(dsns.length >= 1, 'failure DSN queued for rejected multi-rcpt recipient')

      // 6. All recipients reject in multi-rcpt -> synchronous 550, nothing queued
      await setSieve(s, 'alice', 'require "reject"; reject "No thanks";')
      const r5 = await sendMail(s.port, 'sender@good.test', ['alice@local.test', 'bob@local.test'])
      assert.equal(r5.at(-1), '550 5.7.1 No thanks')
    } finally {
      await s.stop()
    }
  })

  it('fast-paths empty jsonNotes and strips prototype-polluting keys', () => {
    assert.deepEqual(jsonNotes({}), {})
    const dirty = JSON.parse(
      '{"__proto__":{"p":1},"constructor":{"p":2},"prototype":{"p":3},"ok":{"__proto__":{"p":4},"keep":true}}',
    ) as Record<string, unknown>
    const clean = jsonNotes(dirty) as Record<string, unknown>
    assert.equal(Object.hasOwn(clean, '__proto__'), false)
    assert.equal(Object.hasOwn(clean, 'constructor'), false)
    assert.equal(Object.hasOwn(clean, 'prototype'), false)
    assert.deepEqual(clean.ok, { keep: true })
    assert.equal(Object.hasOwn(clean.ok as object, '__proto__'), false)
  })

  it('looks up each recipient domain once, and the lookups run together', async () => {
    const asked: string[] = []
    let inFlight = 0
    let most = 0
    const rules = {
      localDelivery: true,
      domain: async (domain: string) => {
        asked.push(domain)
        most = Math.max(most, ++inFlight)
        await new Promise((r) => setImmediate(r))
        inFlight--
        return domain === 'local.test' ? ('local' as const) : null
      },
    }
    const rcpt = (host: string) => ({ address: { host, address: `u@${host}` }, params: {} })
    const rcpts = [rcpt('local.test'), rcpt('Local.test'), rcpt('far.test'), rcpt('local.test'), rcpt('far.test')]
    const signal = new AbortController().signal
    assert.equal(await allLocalRecipients(rcpts as never, rules, signal), false)
    assert.deepEqual(asked.toSorted(), ['far.test', 'local.test'])
    assert.equal(most, 2)
    asked.length = 0
    let enqueued: { rcpts: { destination: { class: string; domain: string } }[] } | undefined
    const queue = {
      enqueue: async (req: typeof enqueued) => {
        enqueued = req
        return [{ id: 'q1' }]
      },
    }
    const txn = { rcpts, mailParams: {}, notes: { legacy: {} }, body: { stream: () => null } }
    const session = { id: 's1', remote: { ip: '192.0.2.1' }, auth: null }
    await defaultEnqueue(queue as never, rules)(session as never, txn as never, signal)
    assert.deepEqual(asked.toSorted(), ['far.test', 'local.test'])
    assert.deepEqual(
      enqueued?.rcpts.map((r) => r.destination.class),
      ['local', 'local', 'remote', 'local', 'remote'],
    )
  })

  it('jsonNotes keeps an object two keys share and drops only a cycle', () => {
    const shared = { domain: 'example.com' }
    const loop: Record<string, unknown> = { name: 'loop' }
    loop.self = loop
    assert.deepEqual(jsonNotes({ a: shared, b: shared, list: [shared, shared], loop }), {
      a: shared,
      b: shared,
      list: [shared, shared],
      loop: { name: 'loop' },
    })
  })

  it('prevents backscatter on partial multi-rcpt failure from an unverified sender and handles duplicate rcpts without double delivery', async () => {
    const queue = memoryQueue()
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        outbound: { main: { enabled: false } },
        deliver: { main: { direct_local: true } },
        plugins: 'spf',
        smtp: XCLIENT_PEER,
      },
      {
        queue,
        services: [
          { ref: directoryServiceRef, impl: makeDirectory() },
          { ref: dnsServiceRef, impl: dns },
        ],
      },
    )
    try {
      await setSieve(s, 'bob', 'require "reject"; reject "No thanks";')
      // 1. Unverified sender to [alice, bob]: alice delivers once, bob rejects -> queue fallback runs DSN check
      //    and drops backscatter because sender is unverified.
      const seen = queue.log.length
      const res = await sendMail(s.port, 'victim@forged.test', ['alice@local.test', 'bob@local.test'])
      assert.match(res.at(-1) ?? '', /^250 2\.0\.0 Message Queued \(/)
      await waitFor(() => queue.log.slice(seen).some((e) => e.op === 'complete'), 'the queue to complete the item')
      assert.equal((await mailboxMessages(s, 'alice')).length, 1, 'alice must receive exactly one copy')
      const dsns = (await queue.list({}, { limit: 20 })).items.filter((i) => i.mailFrom.isNull())
      assert.equal(dsns.length, 0, 'unverified sender must never receive a backscatter DSN on partial rejection')

      // 2. Duplicate recipients in one transaction (alice + ALICE) deliver once without fallback
      const beforeDup = queue.log.length
      const dup = await sendMail(s.port, 'sender@good.test', ['alice@local.test', 'ALICE@local.test'])
      assert.match(dup.at(-1) ?? '', /^250 2\.0\.0 Delivered \(/)
      assert.equal((await mailboxMessages(s, 'alice')).length, 2, 'duplicate rcpt must not double-deliver')
      assert.equal(queue.log.length, beforeDup, 'duplicate settled rcpt must not fall back to queue')
    } finally {
      await s.stop()
    }
  })

  it('bench/mailbox writeMailboxInstance emits direct_local=true when directLocal is set', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { writeMailboxInstance } = await import('../../../../bench/mailbox/run.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-local-bench-'))
    try {
      writeMailboxInstance(dir, {
        accounts: 1,
        port: 1,
        nodes: 0,
        storeProcesses: 0,
        directLocal: true,
        deliverConcurrency: 8,
      })
      const ini = fs.readFileSync(path.join(dir, 'config', 'deliver.ini'), 'utf8')
      assert.match(ini, /concurrency=8/)
      assert.match(ini, /direct_local=true/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
