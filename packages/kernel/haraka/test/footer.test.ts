import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { authenticate } from 'mailauth'
import { dnsServiceRef } from '#core'
import { mailauthResolver } from '#mailauth'
import { dkimKey, dkimKeyStoreRef, memoryKeyStore } from '#outbound'
import { createServer, definePlugin, type Server } from 'haraka'
import { waitFor } from '@haraka/testing'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue as outboundQueue } from '../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink } from '../../../../conformance/outbound/sink.ts'
import { footerSchema } from '../src/footer/index.ts'
import type { MessageBody } from '../src/smtp/body.ts'
import { decoded, deliver, MESSAGE, partAt, rawPart, treeOf } from './body-filter-support.ts'
import { recordSink } from './support.ts'

const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
const dns = zoneResolver({
  's1._domainkey.sender.test': {
    TXT: [`v=DKIM1; k=rsa; p=${key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`],
  },
})

/** Relays mail from 192.0.2.25 (a submission client); stores what the queue step gets, after DKIM signing. */
const stored: Buffer[] = []
const mailer = definePlugin({
  name: 'mailer',
  hooks: {
    mail(ctx) {
      if (ctx.session.remote.ip === '192.0.2.25') ctx.session.setRelaying(true)
    },
    async queue(ctx) {
      stored.push(Buffer.from(await (ctx.txn.body as MessageBody).bytes()))
      return { id: 'in' }
    },
    async queue_outbound(ctx) {
      stored.push(Buffer.from(await (ctx.txn.body as MessageBody).bytes()))
      return { id: 'out' }
    },
  },
})

const ALT = [
  'From: a@sender.test',
  'To: x@far.test',
  'Subject: alt',
  'Content-Type: multipart/alternative; boundary="alt"',
  '',
  '--alt',
  'Content-Type: text/plain; charset=iso-8859-1',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Caf=E9',
  '--alt',
  'Content-Type: text/html; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('<html><body><p>hi</p></body></html>\r\n').toString('base64'),
  '--alt--',
  '',
].join('\r\n')

describe('footer', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-footer-'))
  const cfg = path.join(root, 'config')
  let server: Server
  before(async () => {
    fs.mkdirSync(cfg)
    const files: Record<string, string> = {
      me: 'mx.test\n',
      services: 'smtp\n',
      plugins: 'footer\ndkim_sign\nmailer\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'footer.ini': [
        '[main]',
        'text=-- \\nSent through Example (\u00e9t\u00e9)',
        'html_file=footer.html',
        '[domain:other.test]',
        'text=Other <footer> & co',
        '[domain:off.test]',
        'enabled=false',
        '[domain:html.test]',
        'html=<i>f\u00e9</i>',
      ].join('\n'),
      'footer.html': '<p class="footer">Sent through Example</p>\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    server = await createServer({
      config: { dir: cfg, watch: false },
      plugins: [mailer],
      services: [
        { ref: dnsServiceRef, impl: dns },
        {
          ref: dkimKeyStoreRef,
          impl: memoryKeyStore([
            dkimKey('sender.test', 's1', key.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string),
          ]),
        },
      ],
      log: { sinks: [recordSink()] },
    })
    await server.listen()
  })
  after(async () => {
    await server?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const send = async (message: string, from = 'a@sender.test', relayed = true) => {
    stored.length = 0
    const reply = await deliver({ server }, message, relayed ? '192.0.2.25' : '192.0.2.24', from)
    assert.match(reply, /^250 /)
    return stored[0] as Buffer
  }

  it('adds the text and html footer to submitted mail, in each part charset and encoding, once', async () => {
    const out = await send(ALT)
    const tree = await treeOf(out)
    assert.equal(rawPart(out, tree, '1'), 'Caf=E9\r\n\r\n=2D-=20\r\nSent through Example (=E9t=E9)')
    assert.equal(
      await decoded(tree, '2'),
      '<html><body><p>hi</p><p class="footer">Sent through Example</p></body></html>\r\n',
    )
    assert.equal(out.toString().match(/^X-Haraka-Footer: mx\.test\r$/gm)?.length, 1)
    const again = await send(out.toString())
    assert.equal(
      again.toString().split('Sent through Example').length,
      out.toString().split('Sent through Example').length,
    )
  })

  it('leaves inbound mail for local delivery alone', async () => {
    const out = await send(MESSAGE, 'a@sender.test', false)
    assert.equal(out.subarray(out.indexOf('\r\n\r\n') + 4).toString(), MESSAGE.slice(MESSAGE.indexOf('\r\n\r\n') + 4))
  })

  it("uses the sender domain's section, and none for a domain with enabled=false", async () => {
    const other = await send(ALT, 'a@other.test')
    const tree = await treeOf(other)
    assert.match(await decoded(tree, '1'), /^Caf.\r\n\r\nOther <footer> & co$/)
    assert.match(await decoded(tree, '2'), /<p>hi<\/p><p>Other &lt;footer&gt; &amp; co<\/p><\/body>/)
    const off = await send(ALT, 'a@off.test')
    assert.equal(off.subarray(off.indexOf('\r\n\r\n') + 4).toString(), ALT.slice(ALT.indexOf('\r\n\r\n') + 4))
  })

  it('adds only an html footer when a section sets only html: before </html>, else at the end', async () => {
    const alt = ALT.replace('charset=utf-8', 'charset=x-unknown').replace(
      Buffer.from('<html><body><p>hi</p></body></html>\r\n').toString('base64'),
      Buffer.from('<p>hi</p></HTML>').toString('base64'),
    )
    const tree = await treeOf(await send(alt, 'a@html.test'))
    assert.equal(await decoded(tree, '1'), 'Caf\ufffd')
    assert.equal(await decoded(tree, '2'), '<p>hi</p><i>f\u00e9</i></HTML>')
    const single = await send('Content-Type: text/html\r\n\r\n<p>no end tags</p>\r\n', 'a@html.test')
    assert.match(single.toString(), /\r\n\r\n<p>no end tags<\/p>\r\n<i>f\u00e9<\/i>$/)
  })

  it('touches only the main body: not attachments, not a forwarded message', async () => {
    const out = await send(MESSAGE)
    const [now, sent] = [await treeOf(out), await treeOf(Buffer.from(MESSAGE))]
    assert.match(await decoded(now, '1.1'), /Sent through Example \(été\)$/)
    assert.match(await decoded(now, '1.2'), /Sent through Example<\/p><\/body>/)
    for (const section of ['2', '3', '4.1'])
      assert.equal(rawPart(out, now, section), rawPart(Buffer.from(MESSAGE), sent, section), `part ${section}`)
    assert.equal(partAt(now, '1.1').transferEncoding, 'quoted-printable')
  })

  it('appends to a single-part message and the DKIM signature over it verifies', async () => {
    const out = await send('From: a@sender.test\r\nTo: x@far.test\r\nSubject: one\r\n\r\nhello\r\n')
    assert.match(out.toString(), /\r\n\r\nhello\r\n\r\n-- \r\nSent through Example \(\u00e9t\u00e9\)\r\n$/)
    const res = await authenticate(out, {
      ip: '192.0.2.25',
      sender: 'a@sender.test',
      resolver: mailauthResolver(dns),
      disableBimi: true,
    })
    assert.deepEqual(
      res.dkim.results.map((r) => `${r.signingDomain}:${r.status.result}`),
      ['sender.test:pass'],
    )
  })
})

describe('footer.ini', () => {
  it('reads text_file and html_file from the config dir, and refuses one it cannot read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-footer-ini-'))
    try {
      fs.writeFileSync(path.join(dir, 'f.txt'), 'from a file\n')
      const ok = await footerSchema(dir)['~standard'].validate({ main: { text_file: 'f.txt', html: '<b>x</b>' } })
      assert.deepEqual(ok, {
        value: {
          main: { text: 'from a file', html: '<b>x</b>' },
          domains: new Map(),
        },
      })
      const bad = await footerSchema(dir)['~standard'].validate({ 'domain:a.test': { html_file: 'none.html' } })
      assert.match(bad.issues?.[0]?.message ?? '', /footer\.ini \[domain:a\.test\] html_file/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('footer and the mail the server writes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-footer-dsn-'))
  const cfg = path.join(root, 'config')
  let server: Server
  let sink: Sink
  let sinkPort = 0
  const relay = definePlugin({
    name: 'relay',
    hooks: {
      ehlo(ctx, host) {
        if (host === 'api.test') ctx.session.setRelaying(true)
      },
      get_mx: () => [{ exchange: '127.0.0.1', priority: 0, port: sinkPort, lmtp: false, fromDns: false }],
    },
  })
  before(async () => {
    sink = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] } : undefined),
    })
    sinkPort = sink.port
    fs.mkdirSync(cfg)
    const files: Record<string, string> = {
      me: 'mx.test\n',
      services: 'smtp\noutbound\n',
      plugins: 'relay\nfooter\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'outbound.ini': '[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n',
      'footer.ini': '[main]\ntext=Sent through Example\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    server = await createServer({
      config: { dir: cfg, watch: false },
      plugins: [relay],
      queue: outboundQueue(),
      services: [{ ref: dnsServiceRef, impl: zoneResolver({}) }],
      log: { sinks: [recordSink()] },
    })
    await server.listen()
  })
  after(async () => {
    await server?.close()
    await sink?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('adds no footer to a bounce (DSN) of relayed mail', async () => {
    const c = server.inject('mx', { ip: '192.0.2.25', port: 1 })
    await c.read()
    for (const line of ['EHLO api.test', 'MAIL FROM:<a@sender.test>', 'RCPT TO:<bad@far.test>', 'DATA']) {
      c.write(`${line}\r\n`)
      await c.read()
    }
    c.write('From: a@sender.test\r\nSubject: s\r\n\r\nhello\r\n.\r\n')
    assert.match((await c.read()).toString(), /^250 /)
    await c.end()
    const dsn = (await waitFor(() => sink.messages.find((m) => m.to.includes('a@sender.test')), 'the DSN')).body
    const tree = await treeOf(dsn)
    assert.equal(partAt(tree, '').contentType.subtype, 'report')
    assert.doesNotMatch(dsn.subarray(0, dsn.indexOf('\r\n\r\n')).toString(), /^X-Haraka-Footer:/im)
    assert.doesNotMatch(await decoded(tree, '1'), /Sent through Example/)
  })
})
