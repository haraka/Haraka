import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '@haraka/auth'
import type { AccountId } from '@haraka/core'
import { storeServiceRef } from '@haraka/store'
import { waitFor } from '@haraka/testing'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { memoryQueue } from '../../../services/deliver/test/support/memory-queue.ts'
import { Client, type Started, start } from './support.ts'

/** The message count of alice's INBOX once delivery has put anything there. */
const inboxCount = (s: Started) =>
  waitFor(async () => {
    const acc = await s.server.services
      .get(storeServiceRef)
      .open('alice' as AccountId)
      .catch(() => null)
    if (acc === null) return undefined
    try {
      const inbox = (await acc.mailboxes()).find((m) => m.name === 'INBOX')
      return (inbox && (await acc.status(inbox.id)).messages) || undefined
    } finally {
      await acc.close()
    }
  }, "a message in alice's INBOX")

describe('inbound to the mailbox: smtp → queue (local) → deliver → store', () => {
  let s: Started
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@local.test'] }],
    aliases: { 'team@local.test': ['alice@local.test', 'far@remote.test'] },
    domains: [{ name: 'local.test' }],
  })
  before(async () => {
    s = await start(
      {
        services: ['store', 'smtp', 'deliver'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        deliver: { 'listener:lmtp': { host: '127.0.0.1', port: 0, protocol: 'lmtp' } },
      },
      { queue, services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => s.stop())

  it('delivers to INBOX, forwards the remote alias target, LMTP-in delivers straight to the store', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.equal(await c.send('RCPT TO:<alice@local.test>'), '250 2.1.5 <alice@local.test> OK')
    assert.equal(await c.send('RCPT TO:<team@local.test>'), '250 2.1.5 <team@local.test> OK')
    assert.equal(await c.send('RCPT TO:<nobody@local.test>'), '550 5.1.1 <nobody@local.test> No such user here')
    await c.send('DATA')
    c.write('Subject: hello alice\r\n\r\nbody\r\n.\r\n')
    assert.match(await c.read(), /^250 /)
    c.close()
    assert.equal(await inboxCount(s), 1)
    const remote = [...(await queue.list({ class: 'remote' }, { limit: 10 })).items]
    assert.deepEqual(
      remote.map((i) => i.rcpts.map((r) => r.address.address)),
      [['far@remote.test']],
    )
    const lmtp = await Client.connect(s.server.listeners.find((l) => l.name === 'lmtp')?.port as number)
    await lmtp.read()
    await lmtp.send('LHLO c.test')
    await lmtp.send('MAIL FROM:<a@b.test>')
    await lmtp.send('RCPT TO:<alice@local.test>')
    await lmtp.send('DATA')
    lmtp.write('Subject: via lmtp\r\n\r\nb\r\n.\r\n')
    assert.match(await lmtp.read(), /^250 /)
    lmtp.close()
  })
})

describe('deliver.ini [main] max_expansion', () => {
  it('refuses a recipient that expands to more addresses than the cap', async () => {
    const directory = memoryDirectory({
      principals: [{ name: 'alice', emails: ['alice@local.test'] }],
      aliases: { 'team@local.test': ['alice@local.test', 'far@remote.test'] },
      domains: [{ name: 'local.test' }],
    })
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        deliver: { main: { max_expansion: 2 } },
      },
      { queue: memoryQueue(), services: [{ ref: directoryServiceRef, impl: directory }] },
    )
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<a@b.test>')
      assert.match(await c.send('RCPT TO:<alice@local.test>'), /^250 /)
      assert.match(await c.send('RCPT TO:<team@local.test>'), /^550 5\.4\.6 /)
      c.close()
    } finally {
      await s.stop()
    }
  })
})

describe('a bounce to a local sender is delivered to its mailbox', () => {
  it('relayed mail to a Null MX domain bounces; the DSN goes to the local class and into INBOX', async () => {
    const { definePlugin } = await import('haraka')
    const { dnsServiceRef } = await import('@haraka/core')
    const { zoneResolver } = await import('../../../../conformance/outbound/fake-dns.ts')
    const queue = memoryQueue()
    const directory = memoryDirectory({
      principals: [{ name: 'alice', emails: ['alice@local.test'] }],
      domains: [{ name: 'local.test' }],
    })
    const relay = definePlugin({ name: 'relay_all', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver', 'outbound'],
        store: {
          main: { driver: 'memory', blob: 'memory', search: 'fts5-inline' },
          search: { dir: `.work/suite-search-${process.pid}` },
        },
        outbound: { main: { poll: '50ms' } },
        plugins: 'relay_all',
      },
      {
        queue,
        plugins: [relay],
        services: [
          { ref: directoryServiceRef, impl: directory },
          { ref: dnsServiceRef, impl: zoneResolver({ 'nullmx.test': { MX: [{ exchange: '', priority: 0 }] } }) },
        ],
      },
    )
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<alice@local.test>')
    await c.send('RCPT TO:<x@nullmx.test>')
    await c.send('DATA')
    c.write('Subject: to null mx\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 /)
    c.close()
    try {
      assert.equal(await inboxCount(s), 1)
    } finally {
      await s.stop()
      fs.rmSync(`.work/suite-search-${process.pid}`, { recursive: true, force: true })
    }
  })
})
