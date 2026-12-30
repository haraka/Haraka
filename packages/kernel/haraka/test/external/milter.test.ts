import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { Client, memoryQueue, noPtr, start } from '../support.ts'
import { assertLogIds, LogCapture, writerSource } from '../../../../../tools/log-ids/index.ts'
import { milterPlugin } from '../../src/external/index.ts'
import { Action, Command, encodePacket, MacroStage, Protocol, Response } from '../../src/external/milter/protocol.ts'
import { type FakeMilter, fakeMilter, indexed, reply } from './support/milter.ts'

const cleanup: (() => Promise<void>)[] = []
after(async () => {
  for (const c of cleanup.reverse()) await c()
})

async function milter(opts: Parameters<typeof fakeMilter>[0] = {}): Promise<FakeMilter> {
  const m = await fakeMilter(opts)
  cleanup.push(m.close)
  return m
}

/** A library-mode server with the milter plugin and the given `[milter.*]` sections. */
async function server(sections: Record<string, Record<string, unknown>>) {
  const queue = memoryQueue()
  const s = await start(
    { plugins: ['no-ptr', 'milter'], external: sections },
    { queue, plugins: [noPtr, milterPlugin] },
  )
  cleanup.push(s.stop)
  return { ...s, queue }
}

const MSG = 'From: <a@x.test>\r\nTo: <b@example.com>\r\nSubject: hello\r\n\r\nbody line\r\n'

/** A command's reply, or `closed` once the server hung up. */
const ask = (c: Client, line: string): Promise<string> => Promise.race([c.send(line), c.closed.then(() => 'closed')])

/** One SMTP transaction; returns each reply. */
async function send(port: number, rcpts = ['b@example.com'], msg = MSG) {
  const c = await Client.connect(port)
  const replies: Record<string, string> = { greeting: await c.read() }
  replies.ehlo = await ask(c, 'EHLO client.test')
  replies.mail = await ask(c, 'MAIL FROM:<a@x.test> SIZE=100 SMTPUTF8')
  const rcpt: string[] = []
  for (const r of rcpts) rcpt.push(await ask(c, `RCPT TO:<${r}>`))
  replies.rcpt = rcpt.join('|')
  replies.data = await ask(c, 'DATA')
  if (replies.data.startsWith('354')) replies.dot = await ask(c, `${msg}.`)
  replies.quit = await ask(c, 'QUIT')
  c.close()
  return replies
}

/** The milter's first connection got its QUIT: every command before it has arrived. */
const quitSeen = (m: { trace(): string[] }) => waitFor(() => m.trace().at(-1) === 'Q', 'the milter QUIT')

describe('milter client against a scripted milter', () => {
  it('sends every stage with macros and queues the message', async () => {
    const m = await milter()
    const s = await server({ 'milter.test': { socket: m.socket } })
    const r = await send(s.port)
    assert.match(r.dot as string, /^250/)
    await quitSeen(m)
    const trace = m.trace().join('')
    assert.equal(trace, 'ODCHDMDRDTLLLLLNBDEQ')
    const seen = m.connections[0] ?? []
    const connect = seen.find((c) => c.code === Command.connect)
    assert.equal(connect?.strings[0], '[127.0.0.1]')
    const mail = seen.find((c) => c.code === Command.mail)
    assert.deepEqual(mail?.strings, ['<a@x.test>', 'SIZE=100', 'SMTPUTF8'])
    const macros = seen.filter((c) => c.code === Command.macro).map((c) => c.strings.join('|'))
    assert.ok(
      macros.some((m) => m.startsWith('Cj|mx.test')),
      macros.join('\n'),
    )
    assert.equal(s.queue.items.size, 1)
  })

  it('sends a field claiming our authserv-id renamed, the evidence a spam milter scores', async () => {
    const m = await milter()
    const s = await server({ 'milter.test': { socket: m.socket } })
    const r = await send(s.port, undefined, `Authentication-Results: mx.test; dmarc=pass header.from=x.test\r\n${MSG}`)
    assert.match(r.dot as string, /^250/)
    await quitSeen(m)
    const headers = (m.connections[0] ?? []).filter((c) => c.code === Command.header).map((c) => c.strings)
    assert.deepEqual(headers.slice(0, 3), [
      ['Received', headers[0]?.[1]],
      ['Authentication-Results', 'mx.test; none'],
      ['Original-Authentication-Results', 'mx.test; dmarc=pass header.from=x.test'],
    ])
  })

  it('applies end-of-message modifications', async () => {
    const m = await milter({
      script: (cmd) =>
        cmd.code === Command.bodyEnd
          ? [
              reply(Response.addHeader, 'X-Spam', 'Yes'),
              indexed(Response.insertHeader, 0, 'X-Top', 'first'),
              indexed(Response.changeHeader, 1, 'Subject', '[SPAM] hello'),
              reply(Response.addRcpt, '<c@example.com>'),
              reply(Response.delRcpt, '<b@example.com>'),
              reply(Response.changeFrom, '<bounce@x.test>'),
              encodePacket(Response.replaceBody, Buffer.from('replaced\r\n')),
              reply(Response.accept),
            ]
          : undefined,
    })
    const s = await server({ 'milter.test': { socket: m.socket } })
    const r = await send(s.port)
    assert.match(r.dot as string, /^250/)
    const [queued] = [...s.queue.items.values()]
    const text = queued?.body.toString() ?? ''
    assert.match(text, /^X-Top: first\r\n/)
    assert.match(text, /X-Spam: Yes\r\n/)
    assert.match(text, /Subject: \[SPAM\] hello\r\n/)
    assert.doesNotMatch(text, /Subject: hello/)
    assert.match(text, /\r\n\r\nreplaced\r\n$/)
    assert.deepEqual(
      queued?.item.rcpts.map((x) => String(x.address)),
      ['<c@example.com>'],
    )
    assert.equal(String(queued?.item.mailFrom), '<bounce@x.test>')
  })

  it('drops a milter whose modifications pass 64 MiB, and tempfails the message', async () => {
    // each packet is legal (512 KiB, under the 1 MiB packet limit); their sum is not
    const header = reply(Response.addHeader, 'X-Big', 'y'.repeat(1 << 19))
    const m = await milter({
      script: (cmd) =>
        cmd.code === Command.bodyEnd ? [...Array(129).fill(header), reply(Response.accept)] : undefined,
    })
    const s = await server({ 'milter.test': { socket: m.socket } })
    const r = await send(s.port)
    assert.match(r.dot as string, /^4/)
    assert.equal(s.queue.items.size, 0)
    assert.match(s.log.text(), /modifications over 67108864 bytes/)
  })

  it('maps refusals at each stage to replies', async () => {
    const cases: [string, Buffer, keyof Awaited<ReturnType<typeof send>>, RegExp][] = [
      [Command.connect, reply(Response.reject), 'greeting', /^554 Command rejected/],
      [Command.helo, reply(Response.tempfail), 'ehlo', /^451 Service unavailable/],
      [Command.mail, reply(Response.replyCode, '553 5.1.8 bad sender'), 'mail', /^553 5\.1\.8 bad sender/],
      [Command.rcpt, reply(Response.reject), 'rcpt', /^550 5\.7\.1 Command rejected/],
      [Command.data, reply(Response.replyCode, '452 4.3.1 full'), 'data', /^452 4\.3\.1 full/],
      [Command.header, reply(Response.reject), 'dot', /^550 5\.7\.1/],
      [Command.endOfHeaders, reply(Response.tempfail), 'dot', /^451/],
      [Command.body, reply(Response.reject), 'dot', /^550/],
      [
        Command.bodyEnd,
        reply(Response.replyCode, '550-5.7.1 first\r\n550 5.7.1 second'),
        'dot',
        /^550-5\.7\.1 first\n550 5\.7\.1 second/,
      ],
      [Command.bodyEnd, reply(Response.replyCode, '421 4.7.0 go away'), 'dot', /^421 4\.7\.0 go away/],
      [Command.rcpt, reply(Response.connectionFail), 'rcpt', /^421 /],
      [Command.bodyEnd, reply(Response.replyCode, '550 4.7.0 wrong class'), 'dot', /^550 5\.7\.1 wrong class/],
    ]
    for (const [code, answer, where, want] of cases) {
      const m = await milter({ script: (cmd) => (cmd.code === code ? [answer] : undefined) })
      const s = await server({ 'milter.test': { socket: m.socket } })
      const c = await Client.connect(s.port)
      const r: Record<string, string> = { greeting: await c.read() }
      if (where !== 'greeting') {
        r.ehlo = await ask(c, 'EHLO client.test')
        r.mail = await ask(c, 'MAIL FROM:<a@x.test>')
        r.rcpt = await ask(c, 'RCPT TO:<b@example.com>')
        r.data = await ask(c, 'DATA')
        if (r.data.startsWith('354')) r.dot = await ask(c, `${MSG}.`)
      }
      c.close()
      assert.match(r[where] ?? '', want, `${code} → ${r[where]}`)
      assert.equal(s.queue.items.size, 0, code)
    }
  })

  it('discards and quarantines', async () => {
    for (const [code, answer] of [
      [Command.rcpt, [reply(Response.discard)]],
      [Command.bodyEnd, [reply(Response.discard)]],
      [Command.connect, [reply(Response.discard)]],
      [Command.bodyEnd, [reply(Response.quarantine, 'held for review'), reply(Response.continue)]],
    ] as const) {
      const m = await milter({ script: (cmd) => (cmd.code === code ? [...answer] : undefined) })
      const s = await server({ 'milter.test': { socket: m.socket } })
      const r = await send(s.port)
      assert.match(r.dot as string, /^250/)
      assert.equal(s.queue.items.size, 0)
      assert.match(s.log.text(), /milter test: discard|message quarantineed|quarantine/)
    }
  })

  it('stops calling a milter that accepted the session or the message', async () => {
    const m = await milter({ script: (cmd) => (cmd.code === Command.connect ? [reply(Response.accept)] : undefined) })
    const s = await server({ 'milter.test': { socket: m.socket } })
    await send(s.port)
    await quitSeen(m)
    assert.equal(m.trace().join(''), 'ODCQ')
    const m2 = await milter({ script: (cmd) => (cmd.code === Command.mail ? [reply(Response.accept)] : undefined) })
    const s2 = await server({ 'milter.test': { socket: m2.socket } })
    const r = await send(s2.port)
    assert.match(r.dot as string, /^250/)
    await quitSeen(m2)
    assert.equal(m2.trace().join(''), 'ODCHDMQ')
  })

  it('honours negotiated skips, no-reply steps, macro lists and leading spaces', async () => {
    const m = await milter({
      protocol:
        Protocol.noHelo |
        Protocol.noRcpt |
        Protocol.noReplyConnect |
        Protocol.noReplyMail |
        Protocol.noReplyHeader |
        Protocol.noReplyBody |
        Protocol.noReplyEndOfHeaders |
        Protocol.noReplyData |
        Protocol.headerLeadingSpace,
      macros: { [MacroStage.connect]: '{client_addr} {client_port} {unknown_macro}', [MacroStage.mail]: '{mail_addr}' },
      script: (cmd) =>
        cmd.code === Command.bodyEnd
          ? [reply(Response.addHeader, 'X-Lead', ' spaced'), reply(Response.continue)]
          : undefined,
    })
    const s = await server({ 'milter.test': { socket: m.socket } })
    const r = await send(s.port)
    assert.match(r.dot as string, /^250/)
    await quitSeen(m)
    const seen = m.connections[0] ?? []
    assert.equal(m.trace().join(''), 'ODCDMDTLLLLLNBDEQ')
    assert.deepEqual(seen[1]?.strings.slice(0, 3), ['C{client_addr}', '127.0.0.1', '{client_port}'])
    assert.deepEqual(seen[3]?.strings, ['M{mail_addr}', 'a@x.test'])
    assert.equal(seen.find((c) => c.code === Command.header)?.strings[1]?.[0], ' ')
    const [queued] = [...s.queue.items.values()]
    assert.match(queued?.body.toString() ?? '', /X-Lead: spaced\r\n/)
  })

  it('sends large bodies in 65535-byte chunks and stops at SMFIR_SKIP', async () => {
    const big = `${MSG.trimEnd()}\r\n${'x'.repeat(998)}\r\n`.repeat(1) + `${'y'.repeat(998)}\r\n`.repeat(200)
    const m = await milter({
      protocol: Protocol.skip,
      script: (cmd, all) =>
        cmd.code === Command.body && all.filter((c) => c.code === Command.body).length === 2
          ? [reply(Response.skip)]
          : undefined,
    })
    const s = await server({ 'milter.test': { socket: m.socket } })
    const r = await send(s.port, ['b@example.com'], big)
    assert.match(r.dot as string, /^250/)
    const bodies = (m.connections[0] ?? []).filter((c) => c.code === Command.body)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0]?.data.length, 65_535)
  })

  it('keeps waiting through progress replies', async () => {
    const m = await milter({
      script: (cmd) =>
        cmd.code === Command.bodyEnd ? [reply(Response.progress), reply(Response.progress)] : undefined,
    })
    const late = await milter({})
    void late
    const s = await server({ 'milter.test': { socket: m.socket, timeout_ms: 300 } })
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@x.test>')
    await c.send('RCPT TO:<b@example.com>')
    await c.send('DATA')
    const dot = c.send(`${MSG}.`)
    // the milter answered progress twice and then nothing: the timeout re-arms after each, then fires
    assert.match(await dot, /^451 4\.7\.1/)
    c.close()
  })

  it("runs several milters in file order; each sees the previous one's header edits", async () => {
    const first = await milter({
      script: (cmd) =>
        cmd.code === Command.bodyEnd
          ? [reply(Response.addHeader, 'X-First', '1'), reply(Response.continue)]
          : undefined,
    })
    const second = await milter()
    const s = await server({ 'milter.one': { socket: first.socket }, 'milter.two': { socket: second.socket } })
    await send(s.port)
    const headers = (second.connections[0] ?? []).filter((c) => c.code === Command.header).map((c) => c.strings[0])
    assert.ok(headers.includes('X-First'), headers.join(','))
  })

  it('aborts an unfinished message on RSET and serves a second transaction', async () => {
    const m = await milter()
    const s = await server({ 'milter.test': { socket: m.socket } })
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@x.test>')
    await c.send('RSET')
    await c.send('MAIL FROM:<a@x.test>')
    await c.send('RCPT TO:<b@example.com>')
    await c.send('DATA')
    assert.match(await c.send(`${MSG}.`), /^250/)
    await c.send('QUIT')
    await c.closed
    await quitSeen(m)
    assert.match(m.trace().join(''), /^ODCHDMADMDRDTL+NBDEQ$/)
  })

  it('aborts the unfinished message, then quits, when the client drops the connection (#3858)', async () => {
    const m = await milter()
    const s = await server({ 'milter.test': { socket: m.socket } })
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@x.test>')
    await c.send('RCPT TO:<b@example.com>')
    c.close()
    await quitSeen(m)
    assert.equal(m.trace().join(''), 'ODCHDMDRAQ')
  })
})

describe('milter failures', () => {
  const failing: [string, Parameters<typeof fakeMilter>[0]][] = [
    ['hangs', { script: (cmd) => (cmd.code === Command.mail ? 'hang' : undefined) }],
    ['closes', { script: (cmd) => (cmd.code === Command.mail ? 'close' : undefined) }],
    ['answers nonsense', { script: (cmd) => (cmd.code === Command.mail ? [reply('Z')] : undefined) }],
    [
      'sends an unnegotiated modification',
      {
        actions: Action.addHeaders,
        script: (cmd) =>
          cmd.code === Command.bodyEnd ? [reply(Response.addRcpt, '<x@y>'), reply(Response.accept)] : undefined,
      },
    ],
    ['speaks an unknown version', { version: 7 }],
    [
      'sends an empty reply code',
      { script: (cmd) => (cmd.code === Command.rcpt ? [reply(Response.replyCode)] : undefined) },
    ],
    ['wants steps not offered', { protocol: Protocol.rcptRejected }],
    ['sends an oversized packet', { negotiation: Buffer.from([0xff, 0, 0, 0, 0x4f]) }],
  ]
  for (const [what, opts] of failing) {
    it(`tempfails the session when a milter ${what} (on_error=tempfail)`, async () => {
      const m = await milter(opts)
      const s = await server({ 'milter.test': { socket: m.socket, timeout_ms: 200 } })
      const r = await send(s.port)
      const replies = Object.values(r).join('\n')
      assert.match(replies, /^4[25]1 (4\.7\.1 )?Service unavailable/m)
      assert.equal(s.queue.items.size, 0)
      assert.match(
        s.log.text(),
        /\] milter: test \(inet:127\.0\.0\.1:\d+\) failed at|milter ?test \(inet:127\.0\.0\.1:\d+\) failed at/,
      )
    })
  }

  it('continues without a dead milter under on_error=continue, for the rest of the session', async () => {
    const s = await server({ 'milter.gone': { socket: 'inet:127.0.0.1:1', on_error: 'continue' } })
    const r = await send(s.port)
    assert.match(r.dot as string, /^250/)
    assert.equal(s.queue.items.size, 1)
    assert.equal(s.log.records.filter((x) => /gone \(inet/.test(x.msg)).length, 1)
  })

  it('refuses the greeting when the milter is unreachable at connect', async () => {
    const s = await server({ 'milter.gone': { socket: 'unix:/nonexistent/milter.sock' } })
    const c = await Client.connect(s.port)
    assert.match(await c.read(), /^421 Service unavailable/)
    c.close()
  })
})

describe('milter sessions', () => {
  it('serves a unix socket and a version 2 milter without DATA; lines carry session ids', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-sock-'))
    cleanup.push(async () => fs.rmSync(dir, { recursive: true, force: true }))
    const m = await milter({ version: 2, path: path.join(dir, 'm.sock') })
    const s = await server({ 'milter.old': { socket: m.socket } })
    const c = await Client.connect(s.port)
    await c.read()
    await ask(c, 'HELO client.test')
    assert.match(await ask(c, 'MAIL FROM:<a@x.test>'), /^250/)
    await ask(c, 'RCPT TO:<b@example.com>')
    await ask(c, 'DATA')
    assert.match(await ask(c, `${MSG}.`), /^250/)
    await ask(c, 'QUIT')
    await quitSeen(m)
    assert.equal(m.trace().join(''), 'ODCHDMDRLLLLLNBDEQ')
    const src = writerSource()
    const capture = new LogCapture([src])
    const begun = new Set<string>()
    for (const r of s.log.records) {
      const { conn_id: conn, txn_id: txn } = r as { conn_id?: string; txn_id?: string }
      if (conn && !begun.has(conn)) capture.sessionStart(conn)
      if (conn && txn && !begun.has(txn)) capture.txnStart(conn, Number(txn.slice(conn.length + 1)))
      for (const id of [conn, txn]) if (id) begun.add(id)
      src.write(`${JSON.stringify(r)}\n`)
    }
    capture.stop()
    assertLogIds(capture)
  })

  it("loads by name from the server's built-in plugins", async () => {
    const m = await milter()
    const queue = memoryQueue()
    const s = await start({ plugins: ['milter'], external: { 'milter.test': { socket: m.socket } } }, { queue })
    cleanup.push(s.stop)
    assert.match((await send(s.port)).dot as string, /^250/)
    assert.equal(m.connections.length, 1)
  })

  it('aborts a milter whose MAIL a later milter refused', async () => {
    const a = await milter()
    const b = await milter({
      script: (cmd, seen) =>
        cmd.code === Command.mail && seen.filter((x) => x.code === Command.mail).length === 1
          ? [reply(Response.reject)]
          : undefined,
    })
    const s = await server({ 'milter.a': { socket: a.socket }, 'milter.b': { socket: b.socket } })
    const c = await Client.connect(s.port)
    await c.read()
    await ask(c, 'EHLO client.test')
    assert.match(await ask(c, 'MAIL FROM:<a@x.test>'), /^550/)
    assert.match(await ask(c, 'MAIL FROM:<a@x.test>'), /^250/)
    c.close()
    await quitSeen(a)
    assert.equal(a.trace().join(''), 'ODCHDMADMAQ')
  })
})
