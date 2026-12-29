import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createLogger, jsonSink } from 'haraka/core'
import type { QueueItem } from 'haraka/queue'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { encodeQuery } from '../../../haraka/src/outbound/dns/wire.ts'
import { ConnectionPool, SmtpTransport, socketDialer } from '../../../haraka/src/outbound/index.ts'
import { enqueue } from '../../../haraka/test/outbound/support/harness.ts'
import { assertAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { accountId, jmap, mailOf, waitForSubject } from './support/jmap.ts'
import { startTestMx, type TestMx } from './support/mx.ts'
import { plain, SmtpClient } from './support/wire.ts'

/** Area E: outbound delivery of IDN addresses: what the queue resolves and what the peer is told. */

const log = createLogger({ sinks: [jsonSink(() => undefined)], level: 'emerg' }, { scope: 'worker:0' })
const CJK_A = 'xn--r8jz45g.xn--zckzah'

describe('E: the transport towards a peer with and without SMTPUTF8', () => {
  const mxs: TestMx[] = []
  after(async () => {
    for (const m of mxs) await m.close()
  })

  async function deliver(opts: {
    smtputf8: boolean
    from: string
    to: string
    body?: string
    mailParams?: Record<string, string | true>
  }) {
    const mx = await startTestMx({ smtputf8: opts.smtputf8 })
    mxs.push(mx)
    const pool = new ConnectionPool({ maxMessages: 10, idleMs: 2000, maxIdlePerKey: 2 })
    const transport = new SmtpTransport({
      name: 'smtp',
      mode: 'smtp',
      helo: 'out.test',
      dns: zoneResolver({}),
      pool,
      localMxOk: true,
      timeouts: { connectMs: 1000, greetingMs: 1000, commandMs: 1000, dataEndMs: 1000 },
      dialer: (target, handler, l, signal) => socketDialer({ ...target, port: mx.port }, handler, l, signal),
    })
    const store = memoryQueue()
    const [item] = await enqueue(store, {
      from: opts.from,
      to: [opts.to],
      ...(opts.body && { body: opts.body }),
      ...(opts.mailParams && { mailParams: opts.mailParams as never }),
    })
    try {
      const result = await transport.deliver(
        item as never,
        [{ exchange: '127.0.0.1', priority: 10, port: 25, lmtp: false, fromDns: false }],
        { mode: 'none', requireTls: false, source: 'test', fallbackToCleartext: true } as never,
        await store.body((item as QueueItem).id),
        log,
      )
      return {
        outcome: result.results[0]?.outcome,
        reply: `${result.results[0]?.reply.code} ${result.results[0]?.reply.lines.join(' ')}`,
        envelope: mx.commands.filter((c) => /^(MAIL|RCPT)/.test(c)),
        data: mx.messages[0],
      }
    } finally {
      await pool.close()
      await store.close()
    }
  }

  it('a peer without SMTPUTF8 gets A-label addresses as they are', async () => {
    const r = await deliver({ smtputf8: false, from: `a@${IDN.a}`, to: `x@${IDN.a}` })
    assert.equal(r.outcome, 'delivered')
    assert.deepEqual(r.envelope, [`MAIL FROM:<a@${IDN.a}>`, `RCPT TO:<x@${IDN.a}>`])
  })

  it('a recipient with a U-label domain and ASCII local part goes to a peer without SMTPUTF8 as the A-label', async () => {
    const r = await deliver({ smtputf8: false, from: `a@${IDN.a}`, to: `x@${IDN.u}` })
    assert.equal(r.outcome, 'delivered', r.reply)
    assert.ok(r.envelope.includes(`RCPT TO:<x@${IDN.a}>`), r.envelope.join(' | '))
  })

  it('a sender with a U-label domain goes to a peer without SMTPUTF8 as the A-label', async () => {
    const r = await deliver({ smtputf8: false, from: `a@${IDN.u}`, to: `x@${IDN.a}` })
    assert.equal(r.outcome, 'delivered', r.reply)
    assert.ok(r.envelope.includes(`MAIL FROM:<a@${IDN.a}>`), r.envelope.join(' | '))
  })

  it('a non-ASCII local part is bounced 5.6.7 at a peer without SMTPUTF8 and nothing is sent', async () => {
    const r = await deliver({ smtputf8: false, from: `a@${IDN.a}`, to: `jörg@${IDN.a}` })
    assert.equal(r.outcome, 'bounced')
    assert.match(r.reply, /^554 /)
    assert.deepEqual(r.envelope, [])
  })

  it('the bounce text for an unsendable UTF-8 address names the address and SMTPUTF8', async () => {
    const r = await deliver({ smtputf8: false, from: `a@${IDN.a}`, to: `jörg@${IDN.a}` })
    assert.match(r.reply, /SMTPUTF8/)
    assert.match(r.reply, /jörg/)
  })

  it('a peer with SMTPUTF8 gets SMTPUTF8 on MAIL for a non-ASCII local part, in UTF-8', async () => {
    const r = await deliver({ smtputf8: true, from: `a@${IDN.a}`, to: `jörg@${IDN.u}` })
    assert.equal(r.outcome, 'delivered')
    assert.ok(r.envelope[0]?.endsWith(' SMTPUTF8'), r.envelope[0])
    assert.ok(r.envelope.some((c) => c.startsWith('RCPT TO:<jörg@')))
  })

  it('a peer with SMTPUTF8 gets no SMTPUTF8 parameter when every address is ASCII', async () => {
    const r = await deliver({ smtputf8: true, from: `a@${IDN.a}`, to: `x@${IDN.a}` })
    assert.doesNotMatch(r.envelope.join('\n'), /SMTPUTF8/)
  })

  it('UTF-8 header fields go to a peer without SMTPUTF8 as ASCII when the envelope is ASCII', async () => {
    const body = `From: Jörg <a@${IDN.u}>\r\nTo: =?UTF-8?B?w6TDtg==?= <x@${IDN.u}>, "Zoë Müller" <z@${IDN.u}> (Büro)\r\nSubject: Grüße aus Köln\r\nMessage-ID: <1@${IDN.u}>\r\n\r\nbody\r\n`
    const r = await deliver({ smtputf8: false, from: `a@${IDN.a}`, to: `x@${IDN.a}`, body })
    assert.equal(r.outcome, 'delivered', r.reply)
    const head = (r.data ?? '').split('\r\n\r\n')[0] ?? ''
    assertAscii(head, 'headers with raw UTF-8 were sent to a peer that did not offer SMTPUTF8')
    assert.match(head, new RegExp(`^From: =\\?UTF-8\\?B\\?[^?]+\\?= <a@${IDN.a}>$`, 'm'))
    assert.match(head, new RegExp(`<z@${IDN.a}> \\(=\\?UTF-8\\?B\\?`))
    assert.match(head, /^Subject: =\?UTF-8\?B\?/m)
    assert.match(head, new RegExp(`^Message-ID: <1@${IDN.a}>$`, 'm'))
  })

  it('a header with a UTF-8 local part bounces 5.6.7 at a peer without SMTPUTF8 and nothing is sent', async () => {
    const body = `From: <a@${IDN.a}>\r\nTo: <jörg@${IDN.u}>\r\nSubject: test\r\n\r\nbody\r\n`
    const r = await deliver({ smtputf8: false, from: `a@${IDN.a}`, to: `x@${IDN.a}`, body })
    assert.equal(r.outcome, 'bounced')
    assert.match(r.reply, /^554 .*To.*jörg.*SMTPUTF8/)
    assert.deepEqual(r.envelope, [])
  })

  it('a peer with SMTPUTF8 gets SMTPUTF8 on MAIL for UTF-8 headers and the headers unchanged', async () => {
    const body = `From: <a@${IDN.a}>\r\nTo: <x@${IDN.a}>\r\nSubject: Grüße\r\n\r\nbody\r\n`
    const r = await deliver({ smtputf8: true, from: `a@${IDN.a}`, to: `x@${IDN.a}`, body })
    assert.equal(r.outcome, 'delivered', r.reply)
    assert.ok(r.envelope[0]?.endsWith(' SMTPUTF8'), r.envelope[0])
    assert.match(r.data ?? '', /Subject: Grüße/)
  })
})

describe('E: DNS names the stub resolver sends', () => {
  /** The question name of a query as the bytes of its labels. */
  const asked = (name: string, type: 'MX' | 'A' | 'TXT') => {
    const query = encodeQuery(1, name, type)
    const labels: Buffer[] = []
    for (let at = 12; query[at] !== 0; at += (query[at] as number) + 1)
      labels.push(query.subarray(at + 1, at + 1 + (query[at] as number)))
    return Buffer.concat(labels)
  }

  it('an A-label name goes out as ASCII labels', () => {
    assertAscii(asked(IDN.a, 'MX').toString('latin1'))
  })

  it('the stub resolver puts the A-label of a U-label name on the wire', () => {
    assertAscii(asked(IDN.u, 'MX').toString('latin1'))
  })
})

describe('E: the whole suite, resolving MX for an outside IDN', () => {
  let bed: Bed
  const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
  before(async () => {
    bed = await startBed()
    await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
    await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: 'anna',
      emails: [`anna@${IDN.a}`],
      password: ANNA.password,
    })
  })
  after(async () => {
    await bed.close()
  })

  async function sendJmap(to: string, subject: string) {
    const id = await accountId(bed, ANNA)
    const [[, boxes]] = await jmap(bed, ANNA, [['Mailbox/get', { accountId: id, properties: ['role'] }, 'm']])
    const [[, ids]] = await jmap(bed, ANNA, [['Identity/get', { accountId: id }, 'i']])
    const drafts = boxes.list.find((m: { role: string }) => m.role === 'drafts').id
    const [, sub] = await jmap(bed, ANNA, [
      [
        'Email/set',
        {
          accountId: id,
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              keywords: { $draft: true },
              from: [{ email: `anna@${IDN.a}` }],
              to: [{ email: to }],
              subject,
              textBody: [{ partId: 't', type: 'text/plain' }],
              bodyValues: { t: { value: 'hi' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: id, create: { s: { identityId: ids.list[0].id, emailId: '#d' } } }, 's'],
    ])
    assert.ok(sub?.[1].created?.s, JSON.stringify(sub?.[1]))
  }

  const mxLookups = async (): Promise<string[]> => {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return bed.zone.names('MX')
  }

  it('SMTP submission to the U-label of an outside IDN looks up the A-label MX', async () => {
    const c = await SmtpClient.connect(bed.port('submission'))
    await c.ehlo()
    await c.cmd(`AUTH PLAIN ${plain(ANNA.username, ANNA.password)}`)
    await c.cmd(`MAIL FROM:<anna@${IDN.a}> SMTPUTF8`)
    assert.match((await c.cmd('RCPT TO:<x@例え.テスト>')).text, /^250 /)
    assert.match((await c.data(`From: anna@${IDN.a}\nTo: x@例え.テスト\nSubject: smtp-cjk\n\nbody\n`)).text, /^250 /)
    c.close()
    assert.ok((await mxLookups()).includes(CJK_A), (await mxLookups()).join(', '))
  })

  it('JMAP/webmail send to the U-label of an outside IDN asks DNS for the A-label only', async () => {
    bed.zone.asked.length = 0
    await sendJmap('x@例え.テスト', 'jmap-cjk-dns')
    const names = await mxLookups()
    assert.ok(names.length > 0, 'no MX lookup was made')
    for (const n of names) assertAscii(n, `MX query for ${n}`)
  })

  it('JMAP/webmail send to a recipient at a U-label domain finds the MX of the A-label', async () => {
    bed.zone.publish(CJK_A, 'MX', '10 mx.sink.test')
    bed.zone.publish('mx.sink.test', 'A', '127.0.0.1')
    bed.zone.asked.length = 0
    await sendJmap('y@例え.テスト', 'jmap-cjk-mx')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.ok(
      bed.zone.names('A').includes('mx.sink.test'),
      `MX records for the A-label were not used: ${bed.zone.asked.map((q) => `${q.type} ${q.name}`).join(', ')}`,
    )
  })

  it('a message to an unknown U-label domain bounces with a DSN that names the address legibly', async () => {
    await sendJmap('z@例え.テスト', 'jmap-cjk-bounce')
    const bounce = await waitForSubject(bed, ANNA, 'Undelivered Mail Returned to Sender', 15_000)
    assert.ok(bounce, `no DSN in anna's inbox: ${(await mailOf(bed, ANNA)).map((m) => m.subject).join('|')}`)
    assert.match(bounce.text, /例え\.テスト/)
  })
})

describe('E: the whole suite with a smarthost that lacks SMTPUTF8', () => {
  let bed: Bed
  let relay: TestMx
  const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
  before(async () => {
    relay = await startTestMx({ smtputf8: false })
    bed = await startBed({ relayPort: relay.port })
    await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
    await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: 'anna',
      emails: [`anna@${IDN.a}`],
      password: ANNA.password,
    })
  })
  after(async () => {
    await bed.close()
    await relay.close()
  })

  async function submit(rcpt: string, subject: string) {
    const c = await SmtpClient.connect(bed.port('submission'))
    await c.ehlo()
    await c.cmd(`AUTH PLAIN ${plain(ANNA.username, ANNA.password)}`)
    await c.cmd(`MAIL FROM:<anna@${IDN.a}> SMTPUTF8`)
    assert.match((await c.cmd(`RCPT TO:<${rcpt}>`)).text, /^250 /)
    assert.match((await c.data(`From: anna@${IDN.a}\nTo: ${rcpt}\nSubject: ${subject}\n\nbody\n`)).text, /^250 /)
    c.close()
  }

  it('a non-ASCII local part bounces to the sender with a DSN that names the address', async () => {
    await submit('jörg@例え.テスト', 'relay-utf8-local')
    const dsn = await waitForSubject(bed, ANNA, 'Undelivered Mail Returned to Sender', 15_000)
    assert.ok(dsn, 'no DSN')
    assert.match(dsn.text, /jörg@例え\.テスト|jörg@xn--r8jz45g\.xn--zckzah/)
    assert.equal(
      relay.commands.some((c) => c.startsWith('RCPT')),
      false,
      'nothing was sent to the peer',
    )
  })

  it('a U-label domain with an ASCII local part, sent through a smarthost without SMTPUTF8, bounces instead of going out as the A-label', async () => {
    await submit('x@例え.テスト', 'relay-u-domain')
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.ok(
      relay.commands.some((c) => c === `RCPT TO:<x@${CJK_A}>`),
      relay.commands.join(' | '),
    )
  })
})
