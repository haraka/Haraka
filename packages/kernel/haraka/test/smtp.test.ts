import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { reject, tempfail, definePlugin, disconnect, reply as replyDecision } from 'haraka'
import { Client, type Started, start } from './support.ts'

const seen: { from: string; to: string[]; body: string }[] = []
const capture = definePlugin({
  name: 'capture',
  hooks: {
    async queue(ctx) {
      const body = Buffer.from(await (ctx.txn.body as NonNullable<typeof ctx.txn.body>).bytes()).toString()
      seen.push({ from: ctx.txn.mailFrom?.address ?? '', to: ctx.txn.rcpts.map((r) => r.address.address), body })
      if (body.includes('X-Refuse: queue')) return tempfail(451, '4.3.0', 'queue says no')
      if (body.includes('X-Discard: yes')) return { action: 'discard' }
      return { id: 'Q1', text: `queued as Q${seen.length}` }
    },
  },
})
const policy = definePlugin({
  name: 'policy',
  hooks: {
    helo: (_ctx, host) => (host === 'bad.helo' ? reject(550, '5.7.1', 'bad helo') : undefined),
    mail: (_ctx, from) => (from.address === 'spammer@evil.test' ? reject(550, '5.7.1', 'go away') : undefined),
    rcpt: (ctx, rcpt) => {
      if (rcpt.address.address === 'soft@example.com') return tempfail(450, '4.2.0', 'try later')
      if (rcpt.address.address === 'ok@elsewhere.test') return { action: 'accept' }
      if (rcpt.address.address === 'postmaster@example.com' && ctx.txn.mailFrom?.address === 'nopm@b.test')
        return reject(550, '5.7.1', 'not from you')
      return undefined
    },
    rcpt_ok: (_ctx, rcpt) =>
      rcpt.address.address === 'late@example.com' ? reject(550, '5.1.1', 'late no') : undefined,
    data: (ctx) =>
      ctx.txn.rcpts.some((r) => r.address.address === 'nodata@example.com')
        ? reject(554, '5.7.1', 'no data for you')
        : undefined,
    data_post: (ctx) => (ctx.txn.headers.first('X-Spam') === 'yes' ? reject(550, '5.7.1', 'spam') : undefined),
    vrfy: (_ctx, arg) => (arg === 'root' ? { action: 'accept', code: 250, text: 'root is here' } : undefined),
    unrecognized_command: (_ctx, verb) => {
      if (verb.toUpperCase() === 'XHELLO') return replyDecision(250, '2.0.0', 'hello yourself')
      if (verb.toUpperCase() === 'XBYE') return disconnect(421, '4.7.0', 'bye now')
      return undefined
    },
    noop: () => undefined,
    capabilities: (_ctx, caps) => [...caps, 'XHELLO'],
  },
})

const crashy = definePlugin({
  name: 'crashy',
  hooks: {
    mail(_ctx, from) {
      if (from.address === 'throw@crash.test') throw new Error('boom')
      if (from.address === 'reject@crash.test') return Promise.reject(new Error('async boom'))
      if (from.address === 'hang@crash.test') return new Promise(() => undefined)
      return undefined
    },
  },
})

describe('SMTP inbound through the real server', () => {
  let s: Started
  before(async () => {
    s = await start(
      {
        smtp: { main: { plugin_timeout: '300ms', max_message_bytes: '2KB' } },
        plugins: ['crashy', 'policy', 'capture'],
      },
      { plugins: [capture, policy, crashy] },
    )
  })
  after(() => s.stop())

  it('runs a whole transaction: banner, EHLO capabilities, envelope, DATA, queue, QUIT', async () => {
    const c = await Client.connect(s.port)
    assert.match(await c.read(), /^220 mx\.test ESMTP Haraka v4 ready/)
    const ehlo = await c.send('EHLO client.test')
    assert.match(ehlo, /^250-mx\.test Hello .*\[127\.0\.0\.1\], Haraka is at your service\./)
    assert.match(ehlo, /250-PIPELINING/)
    assert.match(ehlo, /XHELLO/)
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
    assert.equal(await c.send('RCPT TO:<x@example.com>'), '250 2.1.5 <x@example.com> OK')
    assert.equal(await c.send('RCPT TO:<x@other.test>'), '550 5.7.1 I cannot deliver mail for <x@other.test>')
    assert.equal(await c.send('RCPT TO:<soft@example.com>'), '450 4.2.0 try later')
    assert.equal(await c.send('RCPT TO:<ok@elsewhere.test>'), '250 2.1.5 <ok@elsewhere.test> OK')
    assert.equal(await c.send('RCPT TO:<late@example.com>'), '550 5.1.1 late no')
    assert.equal(await c.send('DATA'), '354 go ahead, make my day')
    c.write('Subject: hello\r\nMessage-ID: <m1@b.test>\r\n\r\nline one\r\n..dot\r\n.\r\n')
    assert.match(await c.read(), /^250 2\.0\.0 queued as Q\d+ \(\S+\)$/)
    const got = seen.at(-1)
    assert.deepEqual(got?.to, ['x@example.com', 'ok@elsewhere.test'])
    assert.match(
      got?.body ?? '',
      /^Received: from client\.test \(.*\[127\.0\.0\.1\]\)\r\n\tby mx\.test \(Haraka\) with ESMTP id [0-9A-F-]+\.1\r\n/,
    )
    assert.match(got?.body ?? '', /Subject: hello\r\nMessage-ID: <m1@b\.test>\r\n\r\nline one\r\n\.dot\r\n$/)
    assert.equal(await c.send('QUIT'), '221 2.0.0 mx.test closing connection. Have a jolly good day.')
    await c.closed
  })

  it('GHSA-9vp7-mw5c-4g2q: MAIL FROM needs a domain; RCPT TO:<postmaster> does not (RFC 5321 §4.1.2, §4.1.1.3)', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    for (const sender of ['<postmaster>', '<Postmaster>', 'postmaster']) {
      assert.match(
        await c.send(`MAIL FROM:${sender}`),
        /^501 5\.1\.7 Invalid MAIL FROM address .*: a domain is required$/,
        sender,
      )
    }
    assert.match(await c.send('MAIL FROM:<>'), /^250 /)
    assert.equal(await c.send('RCPT TO:<postmaster>'), '250 2.1.5 <postmaster@example.com> OK')
    c.close()
  })

  it('RFC 5321 §4.5.1: RCPT TO:<Postmaster> is accepted as postmaster@<the first host_list domain>', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.equal(await c.send('RCPT TO:<POSTMASTER>'), '250 2.1.5 <postmaster@example.com> OK')
    assert.equal(
      await c.send('RCPT TO:<postmaster@other.test>'),
      '550 5.7.1 I cannot deliver mail for <postmaster@other.test>',
    )
    assert.equal(await c.send('DATA'), '354 go ahead, make my day')
    c.write('Subject: pm\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 /)
    assert.deepEqual(seen.at(-1)?.to, ['postmaster@example.com'])
    await c.send('MAIL FROM:<nopm@b.test>')
    assert.equal(await c.send('RCPT TO:<Postmaster>'), '550 5.7.1 not from you')
    c.close()
  })

  it('Received: an IPv6 client as an address literal, the envelope sender in a comment (RFC 5321 §4.4)', async () => {
    const c = s.server.inject('mx', { ip: '::1', port: 1 })
    await c.read()
    for (const line of ['EHLO client.test', 'MAIL FROM:<"a(b)"@b.test>', 'RCPT TO:<x@example.com>', 'DATA']) {
      c.write(`${line}\r\n`)
      await c.read()
    }
    c.write('Subject: v6\r\n\r\nbody\r\n.\r\n')
    assert.match((await c.read()).toString(), /^250 /)
    await c.end()
    const received = (seen.at(-1)?.body ?? '').split('\r\nSubject:')[0] as string
    assert.match(received, /^Received: from client\.test \(.* \[IPv6:::1\]\)\r\n/)
    assert.match(received, /\r\n\t\(envelope-from <"a\\\(b\\\)"@b\.test>\);\r\n/)
  })

  it('refusals at each phase use the decision codes and reset what v3 resets', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    assert.equal(await c.send('HELO bad.helo'), '550 bad helo')
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '503 5.5.1 Use EHLO/HELO before MAIL')
    assert.match(await c.send('HELO good.helo'), /^250 mx\.test Hello/)
    assert.equal(await c.send('MAIL FROM:<spammer@evil.test>'), '550 5.7.1 go away')
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
    assert.equal(await c.send('RCPT TO:<nodata@example.com>'), '250 2.1.5 <nodata@example.com> OK')
    assert.equal(await c.send('DATA'), '554 5.7.1 no data for you')
    assert.equal(await c.send('RSET'), '250 2.0.0 OK')
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
    assert.equal(await c.send('RCPT TO:<y@example.com>'), '250 2.1.5 <y@example.com> OK')
    assert.equal(await c.send('DATA'), '354 go ahead, make my day')
    c.write('X-Spam: yes\r\n\r\nbody\r\n.\r\n')
    assert.equal(await c.read(), '550 5.7.1 spam')
    c.close()
  })

  it('NOOP, VRFY, HELP, unknown verbs and plugin-answered verbs', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    assert.equal(await c.send('NOOP'), '250 2.0.0 OK')
    assert.equal(await c.send('VRFY root'), '250 root is here')
    assert.equal(await c.send('VRFY nobody'), "252 2.5.2 Just try sending a mail and we'll see how it turns out...")
    // RFC 5321 §4.1.1.6, §4.1.1.8, §3.5.2 (v3 #3705)
    assert.equal(await c.send('VRFY'), '501 5.5.4 Syntax: VRFY <string>')
    assert.equal(await c.send('HELP'), '214 2.0.0 See https://haraka.github.io')
    assert.equal(await c.send('EXPN staff'), '502 5.5.1 Command not implemented')
    assert.equal(await c.send('XUNKNOWN'), '500 5.5.1 Unrecognized command')
    assert.equal(await c.send('XHELLO there'), '250 2.0.0 hello yourself')
    assert.equal(await c.send('XBYE'), '421 4.7.0 bye now')
    await c.closed
  })

  it('a plugin that throws, rejects or hangs gets 451 and the process lives on (00 §9.1)', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    assert.equal(await c.send('MAIL FROM:<throw@crash.test>'), '451 4.3.0 Temporary failure, try again later')
    assert.equal(await c.send('MAIL FROM:<reject@crash.test>'), '451 4.3.0 Temporary failure, try again later')
    assert.equal(await c.send('MAIL FROM:<hang@crash.test>'), '451 4.3.0 Temporary failure, try again later')
    assert.equal(await c.send('MAIL FROM:<fine@crash.test>'), '250 2.1.0 <fine@crash.test> OK')
    c.close()
    assert.ok(s.log.records.some((r) => r.level === 'crit' && /crashy throw in hook mail/.test(r.msg)))
  })

  it('queue refusals and discards; too-big messages; pipelined envelopes; BDAT', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write('X-Refuse: queue\r\n\r\nb\r\n.\r\n')
    assert.equal(await c.read(), '451 4.3.0 queue says no')
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write('X-Discard: yes\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 2\.0\.0 Message Queued/)
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write(`Subject: big\r\n\r\n${'x'.repeat(900)}\r\n`.repeat(4))
    c.write('.\r\n')
    assert.equal(await c.read(), '552 5.3.4 Message too big!')
    const replies = [c.read(), c.read(), c.read()]
    c.write('MAIL FROM:<p@b.test>\r\nRCPT TO:<x@example.com>\r\nBDAT 12\r\nSubject: x\r\n')
    assert.deepEqual(await Promise.all(replies), [
      '250 2.1.0 <p@b.test> OK',
      '250 2.1.5 <x@example.com> OK',
      '250 2.0.0 12 octets received',
    ])
    const last = c.read()
    c.write('BDAT 6 LAST\r\n\r\nbody')
    assert.match(await last, /^250 2\.0\.0 queued as Q\d+ \(\S+\)$/)
    assert.match(seen.at(-1)?.body ?? '', /Subject: x\r\n\r\nbody$/)
    c.close()
  })
})
