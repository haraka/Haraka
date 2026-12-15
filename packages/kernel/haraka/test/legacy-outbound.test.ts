// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin params are untyped
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { dnsServiceRef, type QueueId, type TraceId } from '#core'
import { outbound, registry, toShape } from '#v3'
import { waitFor } from '@haraka/testing'
import { Address } from '@haraka/email-address'
import { definePlugin } from 'haraka'
import { makeAddress } from 'haraka/queue'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { type MemoryQueue, memoryQueue } from '../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink } from '../../../../conformance/outbound/sink.ts'
import { createServer } from '../src/create-server.ts'
import { queueSender } from '../src/legacy/outbound.ts'
import type { Server } from '../src/server.ts'
import { Client, recordSink } from './support.ts'

/** A Resend bounce address an SRS forward rewrote: the local part is 100 octets, over RFC 5321 §4.5.3.1.1's 64. */
const SRS =
  'SRS0=BOe8vh5X=KA=rsend.launchvideos.app=010601a26d23ceeb-05ec981f-c202-40e2-9a0d-7b42f314b3e7-000000@emailitin.com'

/** An address as a queue file holds it (qfile.ts makeAddress): no parser sees it again before the v3 hooks do. */
const queuedAddress = (address: string) => {
  const at = address.lastIndexOf('@')
  return makeAddress({
    address,
    user: address.slice(0, at),
    host: at < 0 ? null : address.slice(at + 1),
    original: address,
  })
}

/** One v3 plugin on every outbound hook, each answering the way hmail.js reads it. */
const OUTBOUND_PLUGIN = `
const addr = (a) => (typeof a.address === 'function' ? a.address() : a.address)
exports.hook_pre_send_trans_email = function (next, connection) {
  const txn = connection.transaction
  txn.notes.route_port = server.notes.sink_port
  txn.add_header('X-Pre-Send', 'yes')
  server.notes.pre_send = (server.notes.pre_send || []).concat({
    subject: txn.header.get('Subject').trim(),
    from: addr(txn.mail_from),
    to: txn.rcpt_to.map(addr),
    relaying: connection.relaying,
  })
  next(DENY, 'v3 ignores this')
}
exports.hook_send_email = function (next, hmail) {
  if (hmail.todo.rcpt_to[0].user === 'slow' && !server.notes.delayed) {
    server.notes.delayed = hmail.todo.domain
    return next(DELAY, 1)
  }
  next(OK)
}
exports.hook_get_mx = function (next, hmail, domain) {
  server.notes.saw = { from: addr(hmail.todo.mail_from), to: hmail.todo.rcpt_to.map(addr) }
  if (domain === 'denied.test') return next(DENY, 'no route for denied.test')
  // reports go back to the sender's domain, which the sink stands in for
  if (domain === 'src.test') return next(OK, '127.0.0.1:' + server.notes.sink_port)
  next(OK, '127.0.0.1:' + hmail.todo.notes.route_port)
}
exports.hook_deferred = function (next, hmail, params) {
  server.notes.deferred = [hmail.num_failures, params.err, params.delay > 0]
  next(OK)
}
exports.hook_bounce = function (next, hmail, err) {
  server.notes.bounce = err.bounced_rcpt.map((a) => a.address)
  if (hmail.todo.domain === 'denied.test') return next()
  next(OK)
}
exports.hook_delivered = function (next, hmail, params) {
  server.notes.delivered = (server.notes.delivered || []).concat(params[6].map((a) => a.address))
  server.notes.response = params[2]
  next()
}
`

describe('v3 outbound hooks through the real server and outbound runner', () => {
  let root: string
  let server: Server
  let port: number
  let sink: Sink
  let queue: MemoryQueue
  let log: ReturnType<typeof recordSink>
  const notes = registry.server.notes as Record<string, any>
  before(async () => {
    sink = await startSink({
      onRcpt: (to) =>
        to.startsWith('bad')
          ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] }
          : to.startsWith('later')
            ? { code: 451, enhanced: '4.3.0', lines: ['try later'] }
            : undefined,
    })
    notes.sink_port = sink.port
    const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'outhooks-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(path.join(root, 'plugins', 'old_outbound.js'), OUTBOUND_PLUGIN)
    const config = {
      services: 'smtp\noutbound\n',
      plugins: 'relay_all\nold_outbound\nnative_pre\n',
      'smtp.ini': '[main]\nhost_list=local.test\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'http.ini': '[main]\nenabled=false\n',
      'outbound.ini': '[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n',
    }
    for (const [f, text] of Object.entries(config)) fs.writeFileSync(path.join(root, 'config', f), text)
    process.env.HARAKA = root
    process.env.HARAKA_TEST_ROOT = root
    queue = memoryQueue()
    log = recordSink()
    const relay = definePlugin({ name: 'relay_all', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })
    const nativePre = definePlugin({
      name: 'native_pre',
      hooks: {
        pre_send_trans_email(ctx) {
          ctx.headers.add('X-Native-Pre', ctx.session === null ? 'generated' : 'session')
          // a generated message's envelope is fixed: this throws, and the crash is ignored as v3 ignored it
          if (ctx.session === null) ctx.txn.envelope.addRecipient(ctx.txn.rcpts[0]?.address as never)
        },
      },
    })
    server = await createServer({
      config: { dir: path.join(root, 'config') },
      plugins: [relay, nativePre],
      queue,
      services: [{ ref: dnsServiceRef, impl: zoneResolver({}) }],
      log: { sinks: [log] },
    })
    port = (await server.listen())[0]?.info.port as number
  })
  after(async () => {
    await server?.close()
    await sink?.close()
    delete process.env.HARAKA
    delete process.env.HARAKA_TEST_ROOT
    for (const k of Object.keys(notes)) delete notes[k]
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function send(to: readonly string[], subject: string) {
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<sender@src.test>')
    for (const t of to) assert.match(await c.send(`RCPT TO:<${t}>`), /^250 /)
    await c.send('DATA')
    c.write(`Subject: ${subject}\r\n\r\nbody\r\n.\r\n`)
    assert.match(await c.read(), /^250 /)
    c.close()
  }

  it('get_mx routes, delivered sees v3 params, bounce OK suppresses the DSN, deferred OK drops the mail', async () => {
    await send(['ok@far.test', 'bad@far.test', 'later@far.test'], 'three')
    await waitFor(() => queue.done.length >= 1, 'the item to complete')
    const [msg] = sink.messages
    assert.ok(msg, 'the sink got the message')
    assert.match(msg.body.toString(), /^X-Pre-Send: yes\r\n/m)
    assert.deepEqual(notes.delivered, ['ok@far.test'])
    assert.match(notes.response, /queued/i)
    assert.deepEqual(notes.bounce, ['bad@far.test'])
    assert.deepEqual(notes.deferred?.[0], 1)
    assert.match(notes.deferred?.[1], /try later/)
    // no DSN for the suppressed bounce, no retry for the dropped deferral
    assert.equal((await queue.list({}, { limit: 10 })).items.length, 0)
  })

  it('a get_mx DENY bounces with the reason in the report, worded as v3 worded it', async () => {
    await send(['who@denied.test'], 'denied')
    const dsn = await waitFor(
      () => sink.messages.find((m) => m.body.includes('Final-Recipient: rfc822; who@denied.test')),
      'the DSN',
    )
    const text = dsn.body.toString()
    // hmail.js get_mx_respond: v3 logged the plugin's message and bounced with this text
    assert.match(text, /<who@denied\.test>: 550 No MX for denied\.test\r\n/)
    assert.match(text, /Status: 5\.1\.2\r\nDiagnostic-Code: smtp; 550 5\.1\.2 No MX for denied\.test\r\n/)
  })

  it('a DSN runs pre_send_trans_email on a v3 fake connection before it is queued', async () => {
    await send(['who2@denied.test'], 'denied2')
    const dsn = await waitFor(
      () => sink.messages.find((m) => m.body.includes('Final-Recipient: rfc822; who2@denied.test')),
      'the DSN',
    )
    const [head] = dsn.body.toString().split('\r\n\r\n')
    assert.match(head as string, /^X-Pre-Send: yes\r\nX-Native-Pre: generated$/m)
    assert.deepEqual(dsn.to, ['sender@src.test'])
    const seen = (notes.pre_send as any[]).filter((p) => p.from === '').at(-1)
    // v3 outbound.send_trans_email: a fake connection holding only the transaction, the DSN's own envelope
    assert.deepEqual([seen.from, seen.to, seen.relaying], ['', ['sender@src.test'], undefined])
  })

  it('mail a v3 plugin sends with outbound.send_email runs pre_send_trans_email', async () => {
    await new Promise((resolve) =>
      outbound.send_email('a@src.test', 'b@far4.test', 'Subject: from a plugin\r\n\r\nbody\r\n', resolve),
    )
    const msg = await waitFor(() => sink.messages.find((m) => m.to.includes('b@far4.test')), 'the plugin mail')
    assert.match(msg.body.toString(), /^X-Pre-Send: yes\r\n/m)
    assert.ok((notes.pre_send as any[]).some((p) => p.subject === 'from a plugin' && p.from === 'a@src.test'))
  })

  it('relays a header that is not UTF-8 byte for byte, so a DKIM signature over it still verifies', async () => {
    const subject = Buffer.from('Subject: caf\xe9\r\n', 'latin1')
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<sender@src.test>')
    assert.match(await c.send('RCPT TO:<latin1@far3.test>'), /^250 /)
    await c.send('DATA')
    c.write(Buffer.concat([subject, Buffer.from('\r\nbody\r\n.\r\n')]))
    assert.match(await c.read(), /^250 /)
    c.close()
    await waitFor(() => sink.messages.some((m) => m.to.includes('latin1@far3.test')), 'the relayed message')
    const msg = sink.messages.find((m) => m.to.includes('latin1@far3.test'))
    assert.ok(msg?.body.includes(subject), 'the Subject bytes arrive unchanged')
  })

  /** An item in the queue as a v3 queue import or an SRS forward leaves it: no SMTP session parsed its addresses. */
  async function enqueue(mailFrom: string, rcpt: string, domain: string) {
    const destination = { class: 'remote', domain, transport: 'smtp', relay: null } as const
    const [item] = await queue.enqueue({
      traceId: 'ab'.repeat(16) as TraceId,
      tenant: null,
      mailFrom: queuedAddress(mailFrom),
      mailParams: {},
      rcpts: [{ address: queuedAddress(rcpt), params: {}, destination }],
      notes: { route_port: notes.sink_port },
      origin: { session: null, txn: null, remoteIp: null, auth: null },
      dsn: {},
      body: new Blob([`Subject: ${rcpt}\r\n\r\nbody\r\n`]).stream(),
    })
    return item as { id: QueueId }
  }

  it('a queued SRS sender and recipient with 100-octet local parts go through the v3 hooks to the wire', async () => {
    const item = await enqueue(SRS, SRS, 'emailitin.com')
    await waitFor(() => queue.done.includes(item.id), 'the SRS message to leave the queue')
    assert.deepEqual(notes.saw, { from: SRS, to: [SRS] })
    const msg = sink.messages.find((m) => m.to.includes(SRS))
    assert.ok(msg, 'the sink got the message')
    assert.equal(msg.from, SRS)
  })

  it('a DSN to an SRS0 address is delivered too', async () => {
    await enqueue(SRS, 'who@denied.test', 'denied.test')
    const dsn = await waitFor(() => sink.messages.find((m) => m.from === '' && m.to.includes(SRS)), 'the DSN')
    assert.equal(dsn.to.length, 1)
    assert.match(dsn.body.toString(), /Final-Recipient: rfc822; who@denied\.test\r\n/)
    assert.deepEqual(notes.bounce, ['who@denied.test'])
  })

  it('a queued address that is no address bounces for good instead of retrying every poll', async () => {
    const item = await enqueue('sender@src.test', 'not an address', 'denied.test')
    await waitFor(() => queue.done.includes(item.id), 'the item to bounce')
    assert.match(log.text(), /routing denied\.test failed: Invalid recipient address in queue: <not an address>: /)
    const dsn = await waitFor(
      () => sink.messages.find((m) => m.to.includes('sender@src.test') && m.body.includes('not an address')),
      'the DSN',
    )
    assert.match(
      dsn.body.toString(),
      /Diagnostic-Code: smtp; 550 5\.1\.3 Invalid recipient address in queue: <not an address>: /,
    )
    await waitFor(() => queue.size === 0, 'the queue to empty: nothing is left to retry')
  })

  it('send_email DELAY holds the attempt, then delivers', async () => {
    await send(['slow@far2.test'], 'slow')
    await waitFor(
      () => (notes.delivered as string[] | undefined)?.includes('slow@far2.test'),
      'delivery after the delay',
    )
    assert.equal(notes.delayed, 'far2.test')
  })
})

describe('outbound.send_trans_email keeps the transaction notes (v3 todo.js)', () => {
  it('the queued item carries them as JSON, so outbound hooks read hmail.todo.notes', async () => {
    const queue = memoryQueue()
    const send = queueSender(queue, { domain: async () => null, localDelivery: true })
    await send({
      from: 'a@src.test',
      to: ['b@far.test'],
      contents: 'Subject: x\n\nbody\n',
      options: { notes: { queue: { wants: 'lmtp' }, fn: () => 1 } },
    })
    await send({ from: 'a@src.test', to: 'c@far.test', contents: 'Subject: y\n\nbody\n', options: undefined })
    const items = (await queue.list({}, { limit: 10 })).items
    assert.deepEqual(
      items.map((i) => i.notes),
      [{ queue: { wants: 'lmtp' } }, {}],
    )
  })
})

describe('outbound.send_email takes the addresses the server accepted', () => {
  const accepted = new Address(`<${SRS}>`, { postel: true })
  const items = async (from: unknown, to: unknown) => {
    const queue = memoryQueue()
    await queueSender(queue, { domain: async () => null, localDelivery: true })({
      from,
      to: [to],
      contents: 'Subject: x\n\nbody\n',
      options: undefined,
    })
    return (await queue.list({}, { limit: 1 })).items.map((i) => [i.mailFrom.address, i.rcpts[0]?.address.address])
  }

  it('a sender and a recipient with a 100-octet local part, as strings or as Address objects', async () => {
    assert.deepEqual(await items(SRS, SRS), [[SRS, SRS]])
    assert.deepEqual(await items(accepted, accepted), [[SRS, SRS]])
    assert.equal(accepted.user.length, 100)
  })

  it('an address in the address-rfc2821 shape, whose address() is a method', async () => {
    const legacy = toShape(accepted, 'rfc2821')
    assert.equal(typeof (legacy as { address: unknown }).address, 'function')
    assert.deepEqual(await items(legacy, legacy), [[SRS, SRS]])
  })

  it('an address that is none is still refused', async () => {
    await assert.rejects(items('not an address', 'b@far.test'), /expected "@"/)
  })
})

describe('outbound.send_email queues the message in the form an SMTP client would have sent (v3 #3683-#3686)', () => {
  const queued = async (contents: unknown, options?: Record<string, unknown>) => {
    const queue = memoryQueue()
    await queueSender(queue, { domain: async () => null, localDelivery: true })({
      from: 'a@src.test',
      to: 'b@far.test',
      contents,
      options,
    })
    const [item] = (await queue.list({}, { limit: 1 })).items
    const chunks: Uint8Array[] = []
    for await (const c of await queue.body((item as { id: QueueId }).id)) chunks.push(c)
    return Buffer.concat(chunks)
  }

  it('a byte stream keeps 8-bit bytes and UTF-8 characters split across chunks (#3683)', async () => {
    const euro = Buffer.from('€')
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9])
    const stream = Readable.from([
      Buffer.concat([Buffer.from('Subject: x\r\n\r\n'), euro.subarray(0, 1)]),
      Buffer.concat([euro.subarray(1), Buffer.from('\r\n'), latin1, Buffer.from('\r\n')]),
    ])
    assert.deepEqual(
      await queued(stream),
      Buffer.concat([Buffer.from('Subject: x\r\n\r\n'), euro, Buffer.from('\r\n'), latin1, Buffer.from('\r\n')]),
    )
  })

  it('a string stream keeps a character split across chunks', async () => {
    const stream = Readable.from(['Subject: x\r\n\r\n\ud83d', '\ude00\n'], { objectMode: true })
    assert.equal((await queued(stream)).toString(), 'Subject: x\r\n\r\n😀\r\n')
  })

  it('remove_msgid and remove_date drop those fields, folded lines included, for strings and streams (#3684)', async () => {
    const message =
      'Message-ID: <a@b>\nDate: Thu,\n 3 Dec 2026\nSubject: kept\nmessage-id: <c@d>\n\nDate: in the body\n'
    const expected = 'Subject: kept\r\n\r\nDate: in the body\r\n'
    const options = { remove_msgid: true, remove_date: true }
    assert.equal((await queued(message, options)).toString(), expected)
    assert.equal((await queued(Readable.from([Buffer.from(message)]), options)).toString(), expected)
    assert.match((await queued(message)).toString(), /^Message-ID: <a@b>\r\nDate:/)
  })

  it('ends an unterminated last line with CRLF (#3685)', async () => {
    assert.equal((await queued('Subject: x\n\nlast')).toString(), 'Subject: x\r\n\r\nlast\r\n')
    assert.equal((await queued(Buffer.from('Subject: x\n\nlast'))).toString(), 'Subject: x\r\n\r\nlast\r\n')
  })

  it('queues a bare CR as a line break and a run of CRs before LF as one (#3686)', async () => {
    assert.equal(
      (await queued('Subject: x\r\n\r\nfirst\r.\rnext\r\r\nend\n')).toString(),
      'Subject: x\r\n\r\nfirst\r\n.\r\nnext\r\nend\r\n',
    )
  })

  it('an LF-only body is split in linear time', async () => {
    const body = 'x'.repeat(48).concat('\n').repeat(160_000)
    const started = performance.now()
    const queuedBody = await queued(`Subject: x\n\n${body}`)
    assert.ok(performance.now() - started < 2000, 'an 8 MB LF-only body took over 2 s')
    assert.equal(queuedBody.length, 'Subject: x\r\n\r\n'.length + 50 * 160_000)
  })

  it('reads a message_stream through get_data; a read that fails fails the send', { timeout: 2000 }, async () => {
    const unreadable = { get_data: () => Promise.reject(new Error('spool gone')) }
    await assert.rejects(queued(unreadable), /spool gone/)
    const callbackOnly = { get_data: (_o: object, cb: (b: Buffer) => void) => cb(Buffer.from('Subject: x\n\nb\n')) }
    assert.equal((await queued(callbackOnly)).toString(), 'Subject: x\r\n\r\nb\r\n')
  })

  it('dot_stuffed contents are unstuffed once; a dot after a bare CR was never stuffed', async () => {
    assert.equal(
      (await queued('Subject: x\n\n..one\r.two\n', { dot_stuffed: true })).toString(),
      'Subject: x\r\n\r\n.one\r\n.two\r\n',
    )
    assert.equal((await queued('Subject: x\n\n..one\n')).toString(), 'Subject: x\r\n\r\n..one\r\n')
  })
})
