import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { authenticate } from 'mailauth'
import { dnsServiceRef } from '#core'
import { mailauthResolver } from '#mailauth'
import { dkimKey, dkimKeyStoreRef, memoryKeyStore, signMessage } from '#outbound'
import { waitFor } from '@haraka/testing'
import { buildAddress, defineNote, definePlugin, parseAddress, reject } from 'haraka'
import { type Zone, zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink } from '../../../../conformance/outbound/sink.ts'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import { Client, recordSink } from './support.ts'

/**
 * An MTA-only install that signs and seals as haraka-plugin-dkim 1.x and haraka-plugin-arc 1.0 did, with the built-in
 * `dkim` (dkim.ini [sign], v3 key layout) and `arc` (arc.ini [seal]): Email It In's support forward, its relayed mail
 * and its bounces.
 */
const own = generateKeyPairSync('rsa', { modulusLength: 2048 })
const author = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pkcs1 = (k: KeyObject) => k.export({ type: 'pkcs1', format: 'pem' }) as string
const txt = (k: KeyObject) => `v=DKIM1; k=rsa; p=${k.export({ type: 'spki', format: 'der' }).toString('base64')}`
const zone: Zone = {
  'author.test': { TXT: ['v=spf1 ip4:127.0.0.1 -all'] },
  's1._domainkey.author.test': { TXT: [txt(author.publicKey)] },
  '_dmarc.author.test': { TXT: ['v=DMARC1; p=reject'] },
  'mail._domainkey.emailitin.test': { TXT: [txt(own.publicKey)] },
}
const dns = zoneResolver(zone)

const SRS = 'SRS0=HHH=TT=author.test=boss@emailitin.test'
const ARC_SEAL = defineNote<boolean>('arc_seal', 'transaction')
const ARC_ORIGINAL_SENDER = defineNote<string>('arc_original_sender', 'transaction')
const DKIM_SIGNED = defineNote<boolean>('dkim_signed', 'transaction')
const FORWARD = defineNote<boolean>('forward', 'transaction')

/** support@ forwards to the owner as support_forward does: SRS sender, relaying, the v3 notes; `arc_seal` per test. */
let sealNote: boolean | undefined
const forward = definePlugin({
  name: 'forward',
  hooks: {
    rcpt(ctx, rcpt) {
      if (rcpt.address.address !== 'support@emailitin.test') return undefined
      ctx.txn.envelope.replaceRecipient(ctx.txn.rcpts.length - 1, buildAddress('owner', 'far.test'))
      if (sealNote !== undefined) ctx.txn.notes.set(ARC_SEAL, sealNote)
      ctx.txn.notes.set(ARC_ORIGINAL_SENDER, ctx.txn.mailFrom?.address ?? '')
      ctx.txn.envelope.setMailFrom(parseAddress(SRS))
      ctx.session.setRelaying(true)
      return { action: 'accept' }
    },
  },
})
/** The API's mailer, relaying after EHLO `api.test`; `X-Signed` and `X-Forward` set those v3 notes. */
const relay = definePlugin({
  name: 'relay',
  hooks: {
    ehlo(ctx, host) {
      if (host === 'api.test') ctx.session.setRelaying(true)
    },
    data_post(ctx) {
      if (ctx.txn.headers.first('X-Signed') === 'yes') ctx.txn.notes.set(DKIM_SIGNED, true)
      if (ctx.txn.headers.first('X-Forward') === 'yes') ctx.txn.notes.set(FORWARD, true)
    },
  },
})
let sinkPort = 0
const route = definePlugin({
  name: 'route',
  hooks: {
    get_mx: (_ctx, domain) =>
      domain === 'denied.test'
        ? reject(550, '5.1.2', 'No MX for denied.test')
        : [{ exchange: '127.0.0.1', priority: 0, port: sinkPort, lmtp: false, fromDns: false }],
  },
})

// A message as the author's server sent it: DKIM-signed by author.test.
const authored = (from = 'Boss <boss@author.test>') => {
  const raw = `From: ${from}\r\nTo: support@emailitin.test\r\nSubject: help\r\nDate: Thu, 17 Dec 2026 00:00:00 +0000\r\n\r\nbody\r\n`
  return `${signMessage(Buffer.from(raw), [dkimKey('author.test', 's1', pkcs1(author.privateKey))])
    .map((s) => `DKIM-Signature:${s}\r\n`)
    .join('')}${raw}`
}

describe('MTA-only signing and sealing in place of haraka-plugin-dkim 1.x and haraka-plugin-arc 1.0', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-mta-sign-'))
  const cfg = path.join(root, 'config')
  let server: Server
  let port: number
  let sink: Sink
  before(async () => {
    sink = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] } : undefined),
    })
    sinkPort = sink.port
    fs.mkdirSync(path.join(cfg, 'dkim', 'emailitin.test'), { recursive: true })
    const files: Record<string, string> = {
      me: 'mail.emailitin.test\n',
      services: 'smtp\noutbound\n',
      'smtp.ini': '[main]\nhost_list=emailitin.test\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'http.ini': '[main]\nenabled=false\n',
      'outbound.ini': '[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n',
      plugins: 'relay\nforward\narc\ndkim\nroute\n',
      // EII's: no fallback key, so a foreign From is never signed
      'dkim.ini': '[sign]\nenabled=true\ndomain=\nselector=\n[canon]\nbody=relaxed\n[verify]\nenabled=false\n',
      'dkim/emailitin.test/private': pkcs1(own.privateKey),
      'dkim/emailitin.test/selector': 'mail\n',
      'arc.ini': '[seal]\ndomain=emailitin.test\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    server = await createServer({
      config: { dir: cfg, watch: false },
      plugins: [relay, forward, route],
      queue: memoryQueue(),
      services: [
        { ref: dnsServiceRef, impl: dns },
        // the same key as the v3 layout, as haraka-suite's dkim-keys service serves it
        { ref: dkimKeyStoreRef, impl: memoryKeyStore([dkimKey('emailitin.test', 'mail', pkcs1(own.privateKey))]) },
      ],
      log: { sinks: [recordSink()] },
    })
    port = (await server.listen())[0]?.info.port as number
  })
  after(async () => {
    await server?.close()
    await sink?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  beforeEach(() => {
    sealNote = undefined
  })

  async function send(o: { ehlo?: string; from: string; to: string; message: string }): Promise<Buffer> {
    const before = sink.messages.length
    const c = await Client.connect(port)
    try {
      await c.read()
      await c.send(`EHLO ${o.ehlo ?? 'mx.author.test'}`)
      assert.match(await c.send(`MAIL FROM:<${o.from}>`), /^250 /)
      assert.match(await c.send(`RCPT TO:<${o.to}>`), /^250 /)
      await c.send('DATA')
      c.write(`${o.message}.\r\n`)
      assert.match(await c.read(), /^250 /)
    } finally {
      c.close()
    }
    const got = await waitFor(() => sink.messages[before], 'the message at the sink')
    return got.body
  }
  const fromAuthor = () => send({ from: 'boss@author.test', to: 'support@emailitin.test', message: authored() })
  const relayed = (message: string, to = 'someone@far.test') =>
    send({ ehlo: 'api.test', from: 'noreply@emailitin.test', to, message })
  const ownMail = (extra = '') =>
    `From: Email It In <noreply@emailitin.test>\r\nTo: someone@far.test\r\nSubject: notice\r\n${extra}\r\nhello\r\n`

  const auth = (body: Buffer) =>
    authenticate(body, { ip: '127.0.0.1', sender: SRS, resolver: mailauthResolver(dns), disableBimi: true })
  const signatures = async (body: Buffer) =>
    (await auth(body)).dkim.results.map((r) => `${r.signingDomain}:${r.status.result}`)
  /** The `d=` of each DKIM-Signature, for messages a verifier would not pass (no From, two authors). */
  const signedFor = (body: Buffer) =>
    [...body.toString().matchAll(/^DKIM-Signature: [\s\S]*?\bd=([^;\s]+)/gm)].map((m) => m[1])

  describe('dkim.ini [sign]', () => {
    it('signs relayed mail from its own domain, d= the From domain', async () => {
      assert.deepEqual(await signatures(await relayed(ownMail())), ['emailitin.test:pass'])
    })

    it('skips a message whose notes.dkim_signed is set', async () => {
      assert.deepEqual(signedFor(await relayed(ownMail('X-Signed: yes\r\n'))), [])
    })

    it("never signs a forward of someone else's message for the SRS envelope domain", async () => {
      sealNote = false
      const body = await fromAuthor()
      assert.deepEqual(await signatures(body), ['author.test:pass'], "only the author's own signature")
    })

    it('signs with the From domain, else the Sender domain, else the envelope domain, as 1.x', async () => {
      const two = 'From: a@far.test, b@far.test\r\nSender: <noreply@emailitin.test>\r\nTo: x@far.test\r\n\r\nhi\r\n'
      assert.deepEqual(signedFor(await relayed(two)), ['emailitin.test'])
      const noSender = 'From: a@far.test, b@far.test\r\nTo: x@far.test\r\n\r\nhi\r\n'
      assert.deepEqual(signedFor(await relayed(noSender)), ['emailitin.test'], 'the envelope domain')
      assert.deepEqual(signedFor(await relayed('To: x@far.test\r\nSubject: no from\r\n\r\nhi\r\n')), ['emailitin.test'])
      assert.deepEqual(signedFor(await relayed('From: <x@other.test>\r\n\r\nhi\r\n')), [])
      assert.deepEqual(signedFor(await relayed('From: <x@other.test>\r\nX-Forward: yes\r\n\r\nhi\r\n')), [
        'emailitin.test',
      ])
      assert.deepEqual(signedFor(await relayed('From: x@@other\r\n\r\nhi\r\n')), ['emailitin.test'], 'unparsed')
    })

    it('signs its bounces (From MAILER-DAEMON@<me>) once, also with a dkimKeyStoreRef service', async () => {
      const dsn = await relayed(ownMail(), 'who@denied.test')
      const text = dsn.toString()
      assert.match(text, /^From: Mail Delivery System <MAILER-DAEMON@mail\.emailitin\.test>\r$/m)
      assert.match(text, /Final-Recipient: rfc822; who@denied\.test/)
      assert.deepEqual(await signatures(dsn), ['emailitin.test:pass'])
    })
  })

  describe('arc.ini [seal]', () => {
    const arcOf = async (body: Buffer) => (await auth(body)).arc

    it('seals a relayed forward with notes.arc_seal: i=1, the SPF of the sender before SRS, DKIM and DMARC', async () => {
      sealNote = true
      const body = await fromAuthor()
      const text = body.toString()
      assert.match(text, /^ARC-Seal: i=1; a=rsa-sha256; t=\d+; cv=none; d=emailitin\.test;\s+s=mail;/m)
      assert.match(text, /\r\nARC-Authentication-Results: i=1; mail\.emailitin\.test;/)
      assert.match(text, /\r\n spf=pass[^\r]*smtp\.mailfrom=boss@author\.test/)
      assert.match(text, /\r\n dkim=pass header\.i=@author\.test/)
      assert.match(text, /\r\n dmarc=pass /)
      const arc = await arcOf(body)
      assert.ok(arc)
      assert.equal(arc.status.result, 'pass')
      assert.equal(arc.i, 1)
      assert.ok(arc.signature)
      assert.equal(arc.signature.signingDomain, 'emailitin.test')
    })

    it('without the note seals relayed mail, as seal_relayed=true; arc_seal=false never seals', async () => {
      assert.match((await relayed(ownMail())).toString(), /^ARC-Seal: i=1;/m)
      sealNote = false
      assert.doesNotMatch((await fromAuthor()).toString(), /^ARC-/m)
    })

    it('[seal] enabled=false, or a domain without a key, seals nothing', async () => {
      for (const ini of ['[seal]\ndomain=emailitin.test\nenabled=false\n', '[seal]\ndomain=nokey.test\n']) {
        fs.writeFileSync(path.join(cfg, 'arc.ini'), ini)
        await server.reload()
        sealNote = true
        assert.doesNotMatch((await fromAuthor()).toString(), /^ARC-/m, ini)
      }
      fs.writeFileSync(path.join(cfg, 'arc.ini'), '[seal]\ndomain=emailitin.test\n')
      await server.reload()
    })

    it('[seal] relayed=false seals relayed mail only with the note', async () => {
      fs.writeFileSync(path.join(cfg, 'arc.ini'), '[seal]\ndomain=emailitin.test\nrelayed=false\n')
      await server.reload()
      try {
        assert.doesNotMatch((await relayed(ownMail())).toString(), /^ARC-/m)
        sealNote = true
        assert.match((await fromAuthor()).toString(), /^ARC-Seal: i=1;/m)
      } finally {
        fs.writeFileSync(path.join(cfg, 'arc.ini'), '[seal]\ndomain=emailitin.test\n')
        await server.reload()
      }
    })
  })
})
