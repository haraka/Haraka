import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '@haraka/auth'
import { type AccountId, dnsServiceRef } from '@haraka/core'
import { type PendingMessage, recipientCheckRef } from '@haraka/queue'
import type { QueueItem } from '@haraka/queue'
import { metadataScriptStore } from '@haraka/sieve'
import { srsForward } from '@haraka/queue'
import { storeServiceRef } from '@haraka/store'
import { waitFor } from '@haraka/testing'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { memoryDirectory, quota } from '../../../services/deliver/test/support/directory.ts'
import { memoryQueue } from '../../../services/deliver/test/support/memory-queue.ts'
import { Client, type Started, start } from './support.ts'

const SRS_SECRET = 'backscatter-srs'

/**
 * Mail from a forged, unverified sender never makes this server
 * send mail to that sender after the 250. Senders: `forged.test` fails SPF for the client 1.1.1.10 (XCLIENT: SPF skips
 * the loopback peer and net-utils counts the TEST-NETs as private), `good.test` passes.
 */
function setup(
  dsn: Record<string, string> = {},
  vacation: Record<string, string> = {},
  config: Record<string, unknown> = {},
) {
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@local.test'] },
      { name: 'bob', emails: ['bob@local.test'] },
      { name: 'carol', emails: ['carol@local.test'], quota: quota(1) },
      { name: 'dave', emails: ['dave@local.test'], disabled: true },
      { name: 'full', emails: ['full@local.test'], quota: quota(null, 0) },
    ],
    forwards: { 'fwd@local.test': { targets: ['someone@far.test'], keepCopy: false } },
    domains: [{ name: 'local.test' }],
  })
  const dns = zoneResolver({
    'forged.test': { TXT: ['v=spf1 -all'], MX: [{ exchange: 'mx.forged.test', priority: 10 }] },
    'good.test': { TXT: ['v=spf1 ip4:1.1.1.10 -all'], MX: [{ exchange: 'mx.good.test', priority: 10 }] },
  })
  let s: Started
  const ctx = {
    queue,
    get s() {
      return s
    },
    async start() {
      s = await start(
        {
          services: ['store', 'smtp', 'deliver', 'outbound'],
          store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
          // held in the queue: the test reads the DSNs there
          outbound: { main: { enabled: false }, dsn },
          deliver: { srs: { secret: SRS_SECRET }, ...(Object.keys(vacation).length ? { vacation } : {}) },
          plugins: 'spf',
          smtp: { xclient: { hosts: '127.0.0.1' } },
          ...config,
        },
        {
          queue,
          services: [
            { ref: directoryServiceRef, impl: directory },
            { ref: dnsServiceRef, impl: dns },
          ],
        },
      )
    },
    async sieve(account: string, source: string) {
      const scripts = metadataScriptStore(s.server.services.get(storeServiceRef))
      await scripts.put(account as AccountId, 'main', source)
      const [script] = await scripts.list(account as AccountId)
      await scripts.activate(account as AccountId, (script as { id: string }).id)
    },
    /** One transaction; the replies to MAIL, each RCPT, and the end of data (or DATA when refused). */
    async send(from: string, rcpts: readonly string[], opts: { mail?: string; rcpt?: string } = {}) {
      const c = await Client.connect(s.port)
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
        c.write(
          `From: <${from || 'x@forged.test'}>\r\nTo: ${rcpts.join(', ')}\r\nSubject: test\r\n\r\nthe body\r\n.\r\n`,
        )
        out.push(await c.read())
        return out
      } finally {
        c.close()
      }
    },
    /** Waits for the delivery step to record the message to `rcpt`, then returns the DSNs queued since `seen`. */
    async reports(seen: number, rcpt: string): Promise<{ item: QueueItem; body: string }[]> {
      await waitFor(
        () => queue.log.slice(seen).some((r) => r.op === 'complete' && r.rcpts.some((x) => x.address.address === rcpt)),
        `the delivery step to record the message to ${rcpt}`,
      )
      const items = (await queue.list({}, { limit: 100 })).items.filter((i) => i.mailFrom.isNull())
      return Promise.all(
        items.map(async (item) => ({ item, body: await new Response(await queue.body(item.id)).text() })),
      )
    },
    async clearReports() {
      for (const i of (await queue.list({}, { limit: 100 })).items) await queue.remove(i.id)
    },
  }
  return ctx
}

describe('backscatter: refused before the 250 when the outcome is known', () => {
  const t = setup()
  before(() => t.start())
  after(() => t.s.stop())

  it('RCPT: a disabled mailbox and a full mailbox are refused', async () => {
    const out = await t.send('x@forged.test', ['dave@local.test', 'full@local.test'])
    assert.equal(out[1], '550 5.2.1 <dave@local.test>: mailbox disabled')
    assert.equal(out[2], '552 5.2.2 Mailbox full')
  })

  it("end of DATA: the only recipient's Sieve reject is the SMTP reply (RFC 5429), nothing queued", async () => {
    await t.sieve('bob', 'require "reject";\r\nreject "Not wanted here.";')
    const before = (await t.queue.list({}, { limit: 100 })).items.length
    const out = await t.send('x@forged.test', ['bob@local.test'])
    assert.equal(out.at(-1), '550 5.7.1 Not wanted here.')
    assert.equal((await t.queue.list({}, { limit: 100 })).items.length, before)
  })

  it('end of DATA: a message larger than the room left is refused as mailbox full', async () => {
    const out = await t.send('x@good.test', ['carol@local.test'])
    assert.equal(out[1], '250 2.1.5 <carol@local.test> OK')
    assert.equal(out.at(-1), '552 5.2.2 Mailbox full')
  })
})

describe('backscatter: no DSN to an unverified sender after the 250', () => {
  const t = setup()
  before(async () => {
    await t.start()
    await t.sieve('bob', 'require "reject"; reject "Not wanted here.";')
  })
  after(() => t.s.stop())

  it('a Sieve reject of one of several recipients: no DSN to a forged sender', async () => {
    const seen = t.queue.log.length
    const out = await t.send('victim@forged.test', ['alice@local.test', 'bob@local.test'], { mail: ' RET=FULL' })
    assert.match(out.at(-1) ?? '', /^250 /)
    assert.deepEqual(await t.reports(seen, 'bob@local.test'), [])
    assert.match(
      t.s.log.text(),
      /failed DSN for bob@local\.test to <victim@forged\.test> not sent: sender not verified \(unauthenticated, spf=fail/,
    )
  })

  it('a store refusal after acceptance (quota by size): no DSN to a forged sender', async () => {
    const seen = t.queue.log.length
    await t.send('victim@forged.test', ['alice@local.test', 'carol@local.test'])
    assert.deepEqual(await t.reports(seen, 'carol@local.test'), [])
  })

  it('NOTIFY=SUCCESS and RET=FULL from a forged sender are dropped from the envelope', async () => {
    const seen = t.queue.log.length
    await t.send('victim@forged.test', ['alice@local.test'], { mail: ' RET=FULL', rcpt: ' NOTIFY=SUCCESS,FAILURE' })
    assert.deepEqual(await t.reports(seen, 'alice@local.test'), [])
    const item = t.queue.log.slice(seen).find((r) => r.op === 'complete')
    assert.equal(item?.rcpts[0]?.params.NOTIFY, 'FAILURE')
  })

  it('a verified sender (SPF pass) still gets the RFC 3461 reports, in full', async () => {
    await t.clearReports()
    const seen = t.queue.log.length
    await t.send('sender@good.test', ['alice@local.test', 'bob@local.test'], {
      mail: ' RET=FULL',
      rcpt: ' NOTIFY=SUCCESS,FAILURE',
    })
    const dsns = await t.reports(seen, 'bob@local.test')
    const bodies = dsns.map((d) => d.body).join('\n')
    assert.match(bodies, /^Action: failed\r$/m)
    assert.match(bodies, /^Action: delivered\r$/m)
    assert.match(bodies, /^Content-Type: message\/rfc822\r$/m)
    assert.ok(dsns.every((d) => d.item.rcpts[0]?.address.address === 'sender@good.test'))
  })
})

describe('backscatter: forwards and SRS bounces', () => {
  const t = setup()
  before(() => t.start())
  after(() => t.s.stop())

  it('a forward of forged mail gets an SRS sender whose bounces are refused at RCPT', async () => {
    const seen = t.queue.log.length
    await t.send('victim@forged.test', ['fwd@local.test'])
    await t.reports(seen, 'fwd@local.test')
    const fwd = (await t.queue.list({}, { limit: 100 })).items.find((i) => i.destination.domain === 'far.test')
    const srs = fwd?.mailFrom.address ?? ''
    assert.match(srs, /^SRS0=/)
    const out = await t.send('', [srs])
    assert.equal(out[1], `550 5.7.1 <${srs}> Bounces to this address are not relayed`)
    // a bounce for a verified sender's forward goes back to that sender
    const verified = srsForward('sender@good.test', { secret: SRS_SECRET, domain: 'mx.test' })
    assert.equal((await t.send('', [verified]))[1], `250 2.1.5 <${verified}> OK`)
  })
})

describe('backscatter: [dsn] unverified = send', () => {
  const t = setup({ unverified: 'send' })
  before(async () => {
    await t.start()
    await t.sieve('bob', 'require "reject"; reject "Not wanted here.";')
  })
  after(() => t.s.stop())

  it('failure DSNs go to an unverified sender with headers only; SRS bounces are relayed', async () => {
    const seen = t.queue.log.length
    await t.send('victim@forged.test', ['alice@local.test', 'bob@local.test'], { mail: ' RET=FULL' })
    const [dsn, more] = await t.reports(seen, 'bob@local.test')
    assert.equal(more, undefined)
    assert.match(dsn?.body ?? '', /^Content-Type: text\/rfc822-headers\r$/m)
    const unverified = srsForward('victim@forged.test', { secret: SRS_SECRET, domain: 'mx.test' }, false)
    assert.equal((await t.send('', [unverified]))[1], `250 2.1.5 <${unverified}> OK`)
  })
})

describe('backscatter: deliver.ini [vacation] unverified', () => {
  it('send allows vacation replies to unverified senders while keeping failure DSNs dropped', async () => {
    const t = setup({}, { unverified: 'send' })
    await t.start()
    try {
      await t.sieve('alice', 'require "vacation"; vacation "Out of office.";')
      await t.sieve('bob', 'require "reject"; reject "Not wanted here.";')
      const seen = t.queue.log.length
      await t.send('victim@forged.test', ['alice@local.test', 'bob@local.test'])
      const replies = await t.reports(seen, 'bob@local.test')
      assert.equal(replies.length, 1)
      assert.match(replies[0]?.body ?? '', /Out of office\./)
      assert.equal(replies[0]?.item.rcpts[0]?.address.address, 'victim@forged.test')
    } finally {
      await t.s.stop()
    }
  })

  it('drop suppresses vacation replies to unverified senders even when [dsn] unverified = send', async () => {
    const t = setup({ unverified: 'send' }, { unverified: 'drop' })
    await t.start()
    try {
      await t.sieve('alice', 'require "vacation"; vacation "Out of office.";')
      await t.sieve('bob', 'require "reject"; reject "Not wanted here.";')
      const seen = t.queue.log.length
      await t.send('victim@forged.test', ['alice@local.test', 'bob@local.test'])
      const replies = await t.reports(seen, 'bob@local.test')
      assert.equal(replies.length, 1)
      assert.match(replies[0]?.body ?? '', /^Action: failed\r$/m)
      assert.doesNotMatch(replies[0]?.body ?? '', /Out of office\./)
    } finally {
      await t.s.stop()
    }
  })
})

describe('end of DATA: the refusal check reads the body through its stream', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-refusal-stream-'))
  after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const body = `${'a'.repeat(98)}\r\n`.repeat(3000)
  const sent = `Subject: s\r\n\r\n${body}`
  const text = async (s: ReadableStream<Uint8Array>) => Buffer.from(await new Response(s).arrayBuffer()).toString()

  it("a spooled message's Sieve reject is the SMTP reply, with its reason, as for one in memory", async () => {
    const t = setup({}, {}, { connection: { main: { spool_after: 0, spool_dir: tmp } } })
    await t.start()
    try {
      await t.sieve('bob', 'require "reject";\r\nreject "Not wanted here.";')
      const out = await t.send('x@forged.test', ['bob@local.test'])
      assert.equal(out.at(-1), '550 5.7.1 Not wanted here.')
    } finally {
      await t.s.stop()
    }
  })

  for (const [name, connection] of [
    ['in memory', {}],
    ['spooled', { main: { spool_after: 0, spool_dir: tmp } }],
  ] as const) {
    it(`a body held ${name} reaches the check as open(): whole, on every call, with the size`, async () => {
      const seen: { reopen: boolean; chunks: unknown; size: number | undefined; passes: string[] }[] = []
      const check = {
        async refusal(req: { readonly message: PendingMessage | (() => Promise<PendingMessage>) | null }) {
          if (req.message === null) return null
          const m = typeof req.message === 'function' ? await req.message() : req.message
          const reopen = 'open' in m
          const entry = {
            reopen,
            chunks: reopen ? undefined : m.chunks,
            size: reopen ? m.size : undefined,
            passes: [] as string[],
          }
          seen.push(entry)
          // the body is read during the check, before the session ends and disposes of it
          if ('open' in m) for (let i = 0; i < 2; i++) entry.passes.push(await text(await m.open()))
          return { code: 550, enhanced: '5.7.1', lines: ['checked by the test'] }
        },
      }
      const s = await start({ services: ['smtp'], connection }, { services: [{ ref: recipientCheckRef, impl: check }] })
      try {
        const c = await Client.connect(s.port)
        await c.read()
        await c.send('EHLO c.test')
        await c.send('MAIL FROM:<x@forged.test>')
        assert.match(await c.send('RCPT TO:<alice@example.com>'), /^250/)
        await c.send('DATA')
        c.write(`${sent}.\r\n`)
        assert.equal(await c.read(), '550 5.7.1 checked by the test')
        c.close()
      } finally {
        await s.stop()
      }
      const m = seen[0] as (typeof seen)[number]
      assert.equal(m.reopen, true, 'the check gets a body it re-opens, not a buffered copy')
      assert.equal(m.chunks, undefined)
      assert.equal(m.size, sent.length, 'the size as received')
      assert.equal(m.passes.length, 2)
      for (const pass of m.passes) {
        // the session's trace headers precede the message as sent
        assert.match(pass, /^Received: /)
        assert.ok(pass.endsWith(sent))
      }
    })
  }
})
