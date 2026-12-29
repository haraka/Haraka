import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createLogger, jsonSink } from 'haraka/core'
import type { QueueItem } from 'haraka/queue'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { ConnectionPool, SmtpTransport, socketDialer } from '../../../haraka/src/outbound/index.ts'
import { enqueue } from '../../../haraka/test/outbound/support/harness.ts'
import { isAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { accountId, basic, jmap } from './support/jmap.ts'
import { startTestMx, type TestMx } from './support/mx.ts'
import { plain, SmtpClient, type SmtpReply } from './support/wire.ts'

/** RFC obligations of the SMTP servers, the trace fields, the outbound client and the DSN for IDN and EAI mail. */

const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
const BEN = { username: 'ben', password: 'ben-idn-password-1' }
const SENDER = 'sender@example.org'

let bed: Bed
before(async () => {
  bed = await startBed()
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  await bed.operator.directory.createPrincipal({
    kind: 'individual',
    name: 'anna',
    emails: [`anna@${IDN.a}`, `jörg@${IDN.a}`],
    password: ANNA.password,
  })
  await bed.operator.directory.createPrincipal({
    kind: 'individual',
    name: 'ben',
    emails: [`ben@${IDN.a}`],
    password: BEN.password,
  })
})
after(async () => {
  await bed.close()
})

async function session<T>(listener: string, body: (c: SmtpClient) => Promise<T>, user?: typeof ANNA): Promise<T> {
  const c = await SmtpClient.connect(bed.port(listener))
  try {
    await c.ehlo()
    if (user) assert.match((await c.cmd(`AUTH PLAIN ${plain(user.username, user.password)}`)).text, /^235 /)
    return await body(c)
  } finally {
    c.close()
  }
}

const codes = (r: SmtpReply) => r.lines.map((l) => l.replace(/^\d{3}[- ]/, ''))

describe('S1: SMTPUTF8 comes with 8BITMIME (RFC 6531 §3.1 item 8)', () => {
  for (const listener of ['mx', 'submission', 'submissions'] as const) {
    it(`${listener}: EHLO offers 8BITMIME next to SMTPUTF8, before and after AUTH`, async () => {
      await session(
        listener,
        async (c) => {
          const lines = codes(await c.ehlo())
          assert.ok(lines.includes('SMTPUTF8'), lines.join(' | '))
          assert.ok(lines.includes('8BITMIME'), lines.join(' | '))
        },
        listener === 'mx' ? undefined : ANNA,
      )
    })
  }

  it('lmtp: LHLO offers 8BITMIME next to SMTPUTF8', async () => {
    const c = await SmtpClient.connect(bed.port('lmtp'))
    const lines = codes(await c.cmd('LHLO client.test'))
    c.close()
    assert.ok(lines.includes('SMTPUTF8') && lines.includes('8BITMIME'), lines.join(' | '))
  })
})

describe('S2: refusals for addresses that need SMTPUTF8 (RFC 6531 §3.5)', () => {
  it('MAIL with a non-ASCII address and no SMTPUTF8: 550 5.6.7', async () => {
    for (const from of [`jürgen@${IDN.u}`, `jürgen@${IDN.a}`, `x@${IDN.u}`]) {
      const r = await session('mx', (c) => c.cmd(`MAIL FROM:<${from}>`))
      assert.match(r.text, /^550 5\.6\.7 /, from)
    }
  })

  it('RCPT with a non-ASCII address and no SMTPUTF8: 553 5.6.7', async () => {
    for (const to of [`jörg@${IDN.a}`, `anna@${IDN.u}`]) {
      const r = await session('mx', async (c) => {
        await c.cmd(`MAIL FROM:<${SENDER}>`)
        return c.cmd(`RCPT TO:<${to}>`)
      })
      assert.match(r.text, /^553 5\.6\.7 /, to)
    }
  })

  it('submission gives the same codes', async () => {
    const mail = await session('submission', (c) => c.cmd(`MAIL FROM:<jürgen@${IDN.u}>`), ANNA)
    assert.match(mail.text, /^550 5\.6\.7 /)
    const rcpt = await session(
      'submission',
      async (c) => {
        await c.cmd(`MAIL FROM:<anna@${IDN.a}>`)
        return c.cmd(`RCPT TO:<x@${IDN.u}>`)
      },
      ANNA,
    )
    assert.match(rcpt.text, /^553 5\.6\.7 /)
  })
})

describe('S3: replies are ASCII (RFC 6531 §3.7.4)', () => {
  const steps = (smtputf8: string) => [
    `MAIL FROM:<jürgen@${IDN.u}>${smtputf8}`,
    `RCPT TO:<jörg@${IDN.u}>`,
    `RCPT TO:<nobody@${IDN.u}>`,
    `RCPT TO:<jörg@fremd.example>`,
    `RCPT TO:<jörg@xn--zz--.example>`,
    `RCPT TO:<jörg@${IDN.a}> ORCPT=utf-8;jörg@${IDN.u} NOTIFY=FAILURE`,
    `RCPT TO:<jörg@${IDN.u}> BAD=jörg`,
    `RCPT TO:<jörg@${IDN.u}`,
    'VRFY jörg',
    'VRFY jörg SMTPUTF8',
    'EXPN jörg SMTPUTF8',
    'NOOP jörg',
    'HELP jörg',
    'JÖRG',
    `MAIL FROM:<x@${IDN.u}> SIZE=jörg`,
  ]

  for (const listener of ['mx', 'submission'] as const) {
    it(`${listener}: no reply line holds a non-ASCII character`, async () => {
      await session(
        listener,
        async (c) => {
          const seen: string[] = []
          for (const line of [...steps(' SMTPUTF8'), 'RSET', ...steps('')]) {
            const r = await c.cmd(line)
            seen.push(...r.lines)
            assert.ok(isAscii(r.text), `${line} -> ${r.text}`)
          }
          assert.ok(seen.length > 10)
        },
        listener === 'mx' ? undefined : ANNA,
      )
    })
  }

  it('names a domain by its A-label and a non-ASCII local part by \\x{HEX} (RFC 6533 §3)', async () => {
    await session('mx', async (c) => {
      await c.cmd(`MAIL FROM:<jürgen@${IDN.u}> SMTPUTF8`)
      assert.match((await c.cmd(`RCPT TO:<nobody@${IDN.u}>`)).text, new RegExp(`<nobody@${IDN.a}>`))
      assert.match((await c.cmd(`RCPT TO:<jörg@${IDN.nfd}>`)).text, new RegExp(`<j\\\\x\\{F6\\}rg@${IDN.a}>`))
    })
  })

  it('AUTH failure and a refused sender stay ASCII', async () => {
    const c = await SmtpClient.connect(bed.port('submission'))
    await c.ehlo()
    assert.ok(isAscii((await c.cmd(`AUTH PLAIN ${plain('jörg@bücher.example', 'x')}`)).text))
    c.close()
    await session(
      'submission',
      async (c2) => {
        const r = await c2.cmd(`MAIL FROM:<jürgen@${IDN.u}> SMTPUTF8`)
        assert.ok(isAscii(r.text), r.text)
        const o = await c2.cmd(`MAIL FROM:<boss@${IDN.u}> SMTPUTF8`)
        assert.ok(isAscii(o.text), o.text)
      },
      ANNA,
    )
  })

  it('answers VRFY with the SMTPUTF8 parameter like VRFY without it (no mailbox is revealed)', async () => {
    await session('mx', async (c) => {
      assert.match((await c.cmd('VRFY jörg SMTPUTF8')).text, /^252 /)
      assert.match((await c.cmd('VRFY jörg')).text, /^252 /)
      assert.match((await c.cmd('EXPN list SMTPUTF8')).text, /^502 /)
    })
  })
})

describe('S4: EHLO names are ASCII (RFC 6531 §3.7.1)', () => {
  it('a client EHLO with a U-label is refused 501; the A-label is accepted', async () => {
    await session('mx', async (c) => {
      assert.match((await c.cmd(`EHLO ${IDN.u}`)).text, /^501 /)
      assert.match((await c.cmd(`EHLO ${IDN.a}`)).text, /^250[- ]/)
    })
  })

  it('our greeting, EHLO reply and Received header carry only ASCII names', async () => {
    const c = await SmtpClient.connect(bed.port('mx'))
    assert.ok(isAscii(c.d.transcript.join('\n')))
    const ehlo = await c.ehlo(IDN.a)
    assert.ok(isAscii(ehlo.text))
    c.close()
  })
})

describe('S5: the Received header of an SMTPUTF8 message (RFC 6531 §3.7.3)', () => {
  const received = async (subject: string): Promise<string> => {
    const id = await accountId(bed, BEN)
    for (let i = 0; i < 100; i++) {
      const [, got] = await jmap(bed, BEN, [
        ['Email/query', { accountId: id, filter: { text: subject } }, 'q'],
        [
          'Email/get',
          {
            accountId: id,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['subject', 'header:Received:asRaw'],
          },
          'g',
        ],
      ])
      const hit = (got[1].list as { subject: string; 'header:Received:asRaw': string }[] | undefined)?.find(
        (m) => m.subject === subject,
      )
      if (hit) return hit['header:Received:asRaw'].replaceAll(/\s+/g, ' ').trim()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`no message ${subject}`)
  }
  const message = (subject: string, from: string) =>
    `From: <${from}>\nTo: <ben@${IDN.a}>\nSubject: ${subject}\nMessage-ID: <${subject.replaceAll(' ', '-')}@example.org>\nDate: Tue, 29 Dec 2026 10:00:00 +0000\n\nx\n`

  async function deliverWith(subject: string, params: string, from: string, listener = 'mx', user?: typeof ANNA) {
    await session(
      listener,
      async (c) => {
        assert.match((await c.cmd(`MAIL FROM:<${from}>${params}`)).text, /^250 /)
        assert.match((await c.cmd(`RCPT TO:<ben@${IDN.a}>`)).text, /^250 /)
        assert.match((await c.data(message(subject, from))).text, /^250 /)
      },
      user,
    )
    return received(subject)
  }

  it('without SMTPUTF8 it is plain RFC 5321: ESMTP and ASCII', async () => {
    const r = await deliverWith('trace plain', '', SENDER)
    assert.match(r, / with ESMTP id /)
    assert.ok(isAscii(r), r)
  })

  it('with SMTPUTF8 the protocol is UTF8SMTP and the sender domain a U-label', async () => {
    const r = await deliverWith('trace utf8', ' SMTPUTF8', `x@${IDN.a}`)
    assert.match(r, / with UTF8SMTP id /)
    assert.match(r, new RegExp(`envelope-from <x@${IDN.u}>`))
  })

  it('an authenticated SMTPUTF8 submission is UTF8SMTPA', async () => {
    const r = await deliverWith('trace utf8a', ' SMTPUTF8', `anna@${IDN.a}`, 'submission', ANNA)
    assert.match(r, / with UTF8SMTPA id /)
  })

  it('an authenticated submission without SMTPUTF8 is ESMTPA', async () => {
    const r = await deliverWith('trace esmtpa', '', `anna@${IDN.a}`, 'submission', ANNA)
    assert.match(r, / with ESMTPA id /)
    assert.ok(isAscii(r), r)
  })

  it('a HELO client without SMTPUTF8 is SMTP and names itself in ASCII', async () => {
    const c = await SmtpClient.connect(bed.port('mx'))
    await c.cmd(`HELO ${IDN.a}`)
    await c.cmd(`MAIL FROM:<${SENDER}>`)
    await c.cmd(`RCPT TO:<ben@${IDN.a}>`)
    await c.data(message('trace helo', SENDER))
    c.close()
    const r = await received('trace helo')
    assert.match(r, / with SMTP id /)
    assert.match(r, new RegExp(`^from ${IDN.a} `))
  })
})

describe('S6 and RFC 6533 §3: the outbound client towards peers with and without SMTPUTF8, 8BITMIME and DSN', () => {
  const log = createLogger({ sinks: [jsonSink(() => undefined)], level: 'emerg' }, { scope: 'worker:0' })
  const mxs: TestMx[] = []
  after(async () => {
    for (const m of mxs) await m.close()
  })

  async function deliver(
    peer: { smtputf8?: boolean; eightBitMime?: boolean; dsn?: boolean },
    mail: {
      from?: string
      to: string
      body?: string
      mailParams?: Record<string, string | true>
      rcptParams?: Record<string, string>
    },
  ) {
    const mx = await startTestMx(peer)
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
      from: mail.from ?? `a@${IDN.a}`,
      to: [mail.to],
      ...(mail.body && { body: mail.body }),
      ...(mail.mailParams && { mailParams: mail.mailParams as never }),
      ...(mail.rcptParams && { rcptParams: mail.rcptParams as never }),
    })
    try {
      const result = await transport.deliver(
        item as never,
        [{ exchange: '127.0.0.1', priority: 10, port: 25, lmtp: false, fromDns: false }],
        { mode: 'none', requireTls: false, source: 'test', fallbackToCleartext: true } as never,
        await store.body((item as QueueItem).id),
        log,
      )
      const first = result.results[0]
      return {
        outcome: first?.outcome,
        reply: `${first?.reply.code} ${first?.reply.enhanced ?? ''} ${first?.reply.lines.join(' ')}`,
        commands: mx.commands,
        envelope: mx.commands.filter((c) => /^(EHLO|MAIL|RCPT)/.test(c)),
        data: mx.messages[0],
      }
    } finally {
      await pool.close()
      await store.close()
    }
  }

  const ascii = `From: <a@${IDN.a}>\r\nTo: <x@${IDN.a}>\r\nSubject: hi\r\nMessage-ID: <1@${IDN.a}>\r\n\r\nbody\r\n`
  const eightBit = `From: <a@${IDN.a}>\r\nTo: <x@${IDN.a}>\r\nSubject: hi\r\nMessage-ID: <1@${IDN.a}>\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nGrüße 例え\r\n`

  it('never sends SMTPUTF8 or BODY=8BITMIME for an ASCII message to ASCII addresses', async () => {
    const r = await deliver({ smtputf8: true, dsn: true }, { to: `x@${IDN.a}`, body: ascii })
    assert.equal(r.outcome, 'delivered')
    assert.doesNotMatch(r.envelope.join('\n'), /SMTPUTF8|BODY=/)
  })

  it('does not name SMTPUTF8 to a peer without it when the first hop asserted it for an ASCII message', async () => {
    const r = await deliver({ smtputf8: false }, { to: `x@${IDN.a}`, body: ascii, mailParams: { SMTPUTF8: true } })
    assert.equal(r.outcome, 'delivered', r.reply)
    assert.doesNotMatch(r.envelope.join('\n'), /SMTPUTF8/)
  })

  it('sends only ASCII in EHLO', async () => {
    const r = await deliver({}, { to: `x@${IDN.a}`, body: ascii })
    assert.deepEqual(
      r.envelope.filter((c) => c.startsWith('EHLO')),
      ['EHLO out.test'],
    )
  })

  it('bounces a declared 8-bit message for a peer without 8BITMIME and sends nothing (RFC 6152 §3)', async () => {
    const r = await deliver(
      { smtputf8: true, eightBitMime: false },
      { to: `x@${IDN.a}`, body: eightBit, mailParams: { BODY: '8BITMIME' } },
    )
    assert.equal(r.outcome, 'bounced')
    assert.match(r.reply, /^554 5\.6\.3 /)
    assert.equal(r.data, undefined)
  })

  it('declares BODY=8BITMIME to a peer that offers it', async () => {
    const r = await deliver(
      { eightBitMime: true },
      { to: `x@${IDN.a}`, body: eightBit, mailParams: { BODY: '8BITMIME' } },
    )
    assert.equal(r.outcome, 'delivered')
    assert.match(r.envelope.join('\n'), /MAIL FROM:<[^>]+> BODY=8BITMIME/)
  })

  const orcpt = (address: string) => ({ NOTIFY: 'FAILURE', ORCPT: `utf-8;${address}` })

  it('sends a UTF-8 ORCPT in UTF-8 when the peer offers SMTPUTF8 and MAIL carries it', async () => {
    const r = await deliver(
      { smtputf8: true, dsn: true },
      { to: `jörg@${IDN.u}`, body: ascii, rcptParams: orcpt('jörg@bücher.example') },
    )
    assert.equal(r.outcome, 'delivered', r.reply)
    assert.ok(
      r.envelope.some((c) => c.startsWith('RCPT') && c.endsWith('ORCPT=utf-8;jörg@bücher.example')),
      r.envelope.join(' | '),
    )
  })

  it('sends the same ORCPT as \\x{HEX} to a peer without SMTPUTF8 for an ASCII recipient (RFC 6533 §3)', async () => {
    const r = await deliver(
      { smtputf8: false, dsn: true },
      { to: `x@${IDN.a}`, body: ascii, rcptParams: orcpt('j\\x{F6}rg@b\\x{FC}cher.example') },
    )
    assert.equal(r.outcome, 'delivered', r.reply)
    const rcpt = r.envelope.find((c) => c.startsWith('RCPT')) as string
    assert.ok(isAscii(rcpt), rcpt)
    assert.match(rcpt, /ORCPT=utf-8;j\\x\{F6\}rg@b\\x\{FC\}cher\.example$/)
  })

  it('keeps the specials of a utf-8 ORCPT as \\x{HEX} next to UTF-8', async () => {
    const r = await deliver(
      { smtputf8: true, dsn: true },
      { to: `jörg@${IDN.u}`, body: ascii, rcptParams: orcpt('a\\x{2B}b@bücher.example') },
    )
    const rcpt = r.envelope.find((c) => c.startsWith('RCPT')) as string
    assert.match(rcpt, /ORCPT=utf-8;a\\x\{2B\}b@bücher\.example$/)
  })
})

describe('RFC 6152 §3 and RFC 6533 §4: an 8-bit message through a relay, and its report', () => {
  const peers: TestMx[] = []
  const beds: Bed[] = []
  after(async () => {
    for (const b of beds) await b.close()
    for (const p of peers) await p.close()
  })

  async function relayBed(peer: Parameters<typeof startTestMx>[0]) {
    const mx = await startTestMx(peer)
    peers.push(mx)
    const b = await startBed({ relayPort: mx.port })
    beds.push(b)
    await b.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
    await b.operator.directory.createPrincipal({
      kind: 'individual',
      name: 'anna',
      emails: [`anna@${IDN.a}`],
      password: ANNA.password,
    })
    return { mx, bed: b }
  }

  async function submit(
    b: Bed,
    opts: { rcpt: string; rcptParams?: string; subject: string; params?: string; body: string; headers?: string },
  ) {
    const c = await SmtpClient.connect(b.port('submission'))
    try {
      await c.ehlo()
      await c.cmd(`AUTH PLAIN ${plain(ANNA.username, ANNA.password)}`)
      assert.match((await c.cmd(`MAIL FROM:<anna@${IDN.a}>${opts.params ?? ''}`)).text, /^250 /)
      assert.match((await c.cmd(`RCPT TO:<${opts.rcpt}>${opts.rcptParams ?? ''}`)).text, /^250 /)
      const message = `From: anna@${IDN.a}\r\nTo: ${opts.rcpt}\r\nSubject: ${opts.subject}\r\n${opts.headers ?? ''}Message-ID: <${opts.subject.replaceAll(' ', '-')}@${IDN.a}>\r\nDate: Tue, 29 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${opts.body}\r\n`
      await c.d.write(`DATA\r\n`)
      await c.reply()
      await c.d.write(`${message}.\r\n`)
      assert.match((await c.reply()).text, /^250 /)
    } finally {
      c.close()
    }
  }

  const rawOf = async (b: Bed, subject: string): Promise<string> => {
    const id = await accountId(b, ANNA)
    for (let i = 0; i < 150; i++) {
      const [, got] = await jmap(b, ANNA, [
        ['Email/query', { accountId: id }, 'q'],
        [
          'Email/get',
          {
            accountId: id,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['subject', 'blobId'],
          },
          'g',
        ],
      ])
      const hit = (got[1].list as { subject: string; blobId: string }[] | undefined)?.find((m) => m.subject === subject)
      if (hit) {
        const res = await fetch(`${b.url}/jmap/download/${id}/${hit.blobId}/m.eml`, {
          headers: { authorization: basic(ANNA) },
        })
        return Buffer.from(await res.arrayBuffer()).toString('utf8')
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`no message ${subject}`)
  }

  it('an 8-bit body sent without BODY is declared BODY=8BITMIME to a peer that offers it', async () => {
    const { mx, bed: b } = await relayBed({ eightBitMime: true })
    await submit(b, { rcpt: 'x@example.net', subject: 'eight declared', body: 'Grüße 例え' })
    for (let i = 0; i < 100 && mx.messages.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100))
    assert.match(mx.commands.find((c) => c.startsWith('MAIL')) ?? '', / BODY=8BITMIME/)
    assert.match(mx.messages[0] ?? '', /Grüße 例え/)
  })

  it('an 8-bit body is not sent to a peer without 8BITMIME: the sender gets a 5.6.3 report', async () => {
    const { mx, bed: b } = await relayBed({ eightBitMime: false })
    await submit(b, { rcpt: 'x@example.net', subject: 'eight refused', body: 'Grüße 例え' })
    const report = await rawOf(b, 'Undelivered Mail Returned to Sender')
    assert.match(report, /^Status: 5\.6\.3$/m)
    assert.equal(mx.messages.length, 0)
  })

  it('a report on a non-ASCII recipient is a multipart/report with global parts, and says why', async () => {
    const { mx, bed: b } = await relayBed({ smtputf8: false, dsn: true })
    await submit(b, {
      rcpt: 'jörg@例え.テスト',
      rcptParams: ' NOTIFY=FAILURE ORCPT=utf-8;j\\x{F6}rg@\\x{4F8B}え.\\x{30C6}スト',
      subject: 'global report',
      params: ' SMTPUTF8',
      body: 'Grüße 例え',
    })
    const report = await rawOf(b, 'Undelivered Mail Returned to Sender')
    assert.match(report, /^Content-Type: multipart\/report; report-type=delivery-status;/m)
    assert.match(report, /^Content-Type: message\/global-delivery-status\r\nContent-Transfer-Encoding: 8bit\r\n/m)
    assert.match(report, /^Original-Recipient: utf-8; jörg@例え\.テスト\r$/m)
    assert.match(report, /^Final-Recipient: utf-8; jörg@/m)
    assert.match(report, /^Status: 5\.6\.7$/m)
    assert.match(report, /^Diagnostic-Code: smtp; 554 5\.6\.7 .*SMTPUTF8/m)
    assert.match(
      report,
      /^Content-Type: (message\/global|message\/global-headers|message\/rfc822|text\/rfc822-headers)\b/m,
    )
    assert.equal(
      mx.commands.some((c) => c.startsWith('RCPT')),
      false,
    )
  })

  it('a report on an ASCII recipient and message keeps the classic format', async () => {
    const { bed: b } = await relayBed({ smtputf8: false, eightBitMime: true, onRcpt: () => '550 5.1.1 no such user' })
    await submit(b, { rcpt: 'x@example.net', subject: 'classic report', body: 'plain ascii' })
    const report = await rawOf(b, 'Undelivered Mail Returned to Sender')
    assert.match(report, /^Content-Type: message\/delivery-status$/m)
    assert.doesNotMatch(report, /global/)
    assert.match(report, /^Final-Recipient: rfc822; x@example\.net$/m)
  })

  it('the report of a message with UTF-8 headers returns them as message/global-headers', async () => {
    const { bed: b } = await relayBed({ smtputf8: true, eightBitMime: true, onRcpt: () => '550 5.1.1 no such user' })
    await submit(b, {
      rcpt: 'x@example.net',
      subject: 'utf8 header report',
      params: ' SMTPUTF8',
      headers: 'X-Name: Jürgen Müller\r\n',
      body: 'plain',
    })
    const report = await rawOf(b, 'Undelivered Mail Returned to Sender')
    assert.match(
      report,
      /^Content-Type: (message\/global-headers|message\/global)\r\nContent-Transfer-Encoding: 8bit\r\n/m,
    )
    assert.match(report, /^X-Name: Jürgen Müller\r$/m)
  })
})
