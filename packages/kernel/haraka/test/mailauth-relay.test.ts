import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef, saslServiceRef } from '@haraka/auth'
import { dnsServiceRef } from '@haraka/core'
import { fixtureSasl } from '../../../protocols/imap/test/support/fixtures.ts'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { definePlugin } from '../src/define.ts'
import { Client, memoryQueue, type Started, start } from './support.ts'

const USER = 'bob@example.test'
const MESSAGE = `From: Bob <${USER}>\r\nTo: <friend@remote.test>\r\nSubject: from my phone\r\n\r\nHello\r\n`

/** The user's provider: SPF names its own servers only and quarantines the rest, so a phone at home fails both. */
const zone = {
  'example.test': { TXT: ['v=spf1 ip4:192.0.2.1 -all'] },
  '_dmarc.example.test': { TXT: ['v=DMARC1; p=quarantine'] },
}
const relayAcl = definePlugin({
  name: 'relay_acl',
  hooks: { connect: (ctx) => void ctx.session.setRelaying(true) },
})

/** One message over a real connection, as the iPhone would send it; the replies of each command. */
async function submit(s: Started, listener: string, lines: string[], headers = MESSAGE): Promise<string[]> {
  const port = s.server.listeners.find((l) => l.name === listener)?.port as number
  const c = await Client.connect(port)
  try {
    const replies = [await c.read()]
    for (const line of lines) replies.push(await c.send(line))
    replies.push(await c.send('DATA'))
    c.write(`${headers}.\r\n`)
    replies.push(await c.read())
    return replies
  } finally {
    c.close()
  }
}

describe('mail authentication on relaying sessions', () => {
  let s: Started
  const queue = memoryQueue()
  before(async () => {
    s = await start(
      {
        services: ['smtp'],
        smtp: {
          'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'required' },
          'listener:relay': { host: '127.0.0.1', port: 0, tls: 'none' },
          'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' },
          xclient: { hosts: '127.0.0.1' },
        },
        plugins: 'spf\ndkim\narc\ndmarc\nauth_results\njunk\n[listener:relay]\nrelay_acl',
      },
      {
        queue,
        plugins: [relayAcl],
        services: [
          {
            ref: directoryServiceRef,
            impl: memoryDirectory({
              principals: [{ name: 'bob', emails: [USER] }],
              domains: [{ name: 'example.test' }],
            }),
          },
          { ref: saslServiceRef, impl: fixtureSasl({ bob: 'pw' }, { plaintext: true }) },
          { ref: dnsServiceRef, impl: zoneResolver(zone) },
        ],
      },
    )
  })
  after(() => s.stop())

  const auth = `AUTH PLAIN ${Buffer.from('\0bob\0pw').toString('base64')}`
  const lastItem = () => [...queue.items.values()].at(-1)

  it('an authenticated submission from a home IP carries no SPF, DKIM or DMARC verdict and is not Junk', async () => {
    queue.items.clear()
    const r = await submit(s, 'submission', [
      'EHLO iphone.test',
      auth,
      `MAIL FROM:<${USER}>`,
      'RCPT TO:<friend@remote.test>',
    ])
    assert.match(r.at(-1) as string, /^250 /)
    const item = lastItem() as NonNullable<ReturnType<typeof lastItem>>
    assert.equal(item.item.destination.class, 'remote')
    assert.doesNotMatch(item.body.toString(), /^Authentication-Results:/im)
    assert.doesNotMatch(item.body.toString(), /^Received-SPF:/im)
    assert.equal(item.item.notes.junk, undefined)
  })

  it('a relay ACL session is not checked either', async () => {
    queue.items.clear()
    const r = await submit(s, 'relay', [
      'EHLO printer.example.test',
      `MAIL FROM:<${USER}>`,
      'RCPT TO:<friend@remote.test>',
    ])
    assert.match(r.at(-1) as string, /^250 /)
    const item = lastItem() as NonNullable<ReturnType<typeof lastItem>>
    assert.doesNotMatch(item.body.toString(), /^Authentication-Results:/im)
    assert.doesNotMatch(item.body.toString(), /^Received-SPF:/im)
    assert.equal(item.item.notes.junk, undefined)
  })

  it('unauthenticated inbound mail is still checked and stamped', async () => {
    queue.items.clear()
    // SPF skips the loopback peer (a private address); XCLIENT names a public client (net-utils counts the TEST-NETs as private)
    const r = await submit(s, 'mx', [
      'EHLO phone.example.test',
      'XCLIENT ADDR=1.1.1.10',
      'EHLO phone.example.test',
      `MAIL FROM:<${USER}>`,
      `RCPT TO:<${USER}>`,
    ])
    assert.match(r.at(-1) as string, /^250 /)
    const item = lastItem() as NonNullable<ReturnType<typeof lastItem>>
    const body = item.body.toString()
    assert.match(body, /^Authentication-Results: mx\.test;[\s\S]*spf=fail/m)
    assert.match(body, /dmarc=fail \(p=quarantine/im)
    assert.match(body, /^Received-SPF: fail/im)
    assert.deepEqual(item.item.notes.junk, { reasons: ['dmarc.disposition=quarantine'], mailbox: 'Junk' })
  })

  it('a submission with a forged Authentication-Results field gets none of ours (RFC 8601 §5)', async () => {
    queue.items.clear()
    const forged = `Authentication-Results: mx.test; spf=pass smtp.mailfrom=${USER}\r\n${MESSAGE}`
    const r = await submit(
      s,
      'submission',
      ['EHLO iphone.test', auth, `MAIL FROM:<${USER}>`, 'RCPT TO:<friend@remote.test>'],
      forged,
    )
    assert.match(r.at(-1) as string, /^250 /)
    const body = (lastItem() as NonNullable<ReturnType<typeof lastItem>>).body.toString()
    assert.doesNotMatch(body, /^Authentication-Results:/im)
    assert.match(body, /^Original-Authentication-Results: mx\.test; spf=pass/im)
  })
})
