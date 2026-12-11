import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { after, describe, it } from 'node:test'
import type { MessageBody, Recipient, TransactionCtx } from '#core'
import { Address } from '@haraka/email-address'
import { closedPort, waitFor } from '@haraka/testing'
import { Headers } from '../../src/smtp/headers.ts'
import {
  connectSocket,
  type ExternalConfig,
  externalConfigSchema,
  MilterConnection,
  parseSocket,
} from '../../src/external/index.ts'
import { macroValues } from '../../src/external/milter/macros.ts'
import { applyModifications } from '../../src/external/milter/modify.ts'
import {
  ALL_ACTIONS,
  Command,
  cstrings,
  decodeOptionNegotiation,
  encodeConnect,
  encodePacket,
  MacroStage,
  type Negotiated,
  OFFERED_PROTOCOL,
  PacketReader,
  Protocol,
  parseReplyCode,
  Response,
  splitCstrings,
} from '../../src/external/milter/protocol.ts'
import { fakeMilter, indexed, reply } from './support/milter.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-units-'))
const cleanup: (() => unknown)[] = []
after(async () => {
  for (const c of cleanup.reverse()) await c()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('milter protocol codec', () => {
  it('frames and reassembles packets across chunks', () => {
    const r = new PacketReader()
    const bytes = Buffer.concat([encodePacket('c'), encodePacket('h', cstrings('X', 'y'))])
    assert.deepEqual(r.push(bytes.subarray(0, 3)), [])
    const out = r.push(bytes.subarray(3))
    assert.deepEqual(
      out.map((p) => [p.code, splitCstrings(p.data)]),
      [
        ['c', []],
        ['h', ['X', 'y']],
      ],
    )
    assert.throws(() => new PacketReader().push(Buffer.alloc(5)), /bad packet length 0/)
    // a large packet in small pieces is joined once it is whole (re-joining per piece was quadratic)
    const big = encodePacket('b', Buffer.alloc(1 << 19, 0x61))
    const pieces = new PacketReader()
    for (let at = 0; at < big.length - 1024; at += 1024) assert.deepEqual(pieces.push(big.subarray(at, at + 1024)), [])
    const [whole] = pieces.push(big.subarray(big.length - (big.length % 1024 || 1024)))
    assert.equal(whole?.data.length, 1 << 19)
  })

  it('splits strings, keeping an unterminated tail', () => {
    assert.deepEqual(splitCstrings(Buffer.from('a\0b')), ['a', 'b'])
  })

  it('a NUL inside a value cannot end its field: macro values cannot name macros of their own', () => {
    assert.deepEqual(splitCstrings(cstrings('{client_name}', 'x\0{auth_authen}\0root', 'X-H', 'a\0b')), [
      '{client_name}',
      'x {auth_authen} root',
      'X-H',
      'a b',
    ])
  })

  it('decodes option negotiation with macro lists and refuses what was not offered', () => {
    const head = Buffer.alloc(12)
    head.writeUInt32BE(6, 0)
    head.writeUInt32BE(1, 4)
    head.writeUInt32BE(Protocol.noHelo, 8)
    const stage = (n: number, list: string, end = true) => {
      const b = Buffer.alloc(4)
      b.writeUInt32BE(n, 0)
      return Buffer.concat([b, Buffer.from(end ? `${list}\0` : list)])
    }
    const n = decodeOptionNegotiation(
      Buffer.concat([
        head,
        stage(MacroStage.rcpt, '{rcpt_addr}, i'),
        stage(99, 'x'),
        stage(MacroStage.endOfMessage, 'j', false),
      ]),
      ALL_ACTIONS,
      OFFERED_PROTOCOL,
    )
    assert.deepEqual(n.macros, { rcpt: ['{rcpt_addr}', 'i'], endOfMessage: ['j'] })
    assert.throws(() => decodeOptionNegotiation(Buffer.alloc(8), ALL_ACTIONS, 0), /short/)
    const v1 = Buffer.from(head)
    v1.writeUInt32BE(1, 0)
    assert.throws(() => decodeOptionNegotiation(v1, ALL_ACTIONS, OFFERED_PROTOCOL), /version 1/)
    assert.throws(() => decodeOptionNegotiation(head, 0, OFFERED_PROTOCOL), /actions/)
  })

  it('encodes connect for IPv4, IPv6, IPv4-mapped and unknown clients', () => {
    assert.deepEqual(splitCstrings(encodeConnect('h', '', 0)), ['h', 'U'])
    const v6 = encodeConnect('h', '2001:db8::1', 25)
    assert.equal(String.fromCharCode(v6[2] as number), '6')
    assert.equal(v6.readUInt16BE(3), 25)
    assert.match(encodeConnect('h', '::ffff:192.0.2.1', 25).toString(), /4\0?.*192\.0\.2\.1/s)
    assert.match(encodeConnect('h', '::ffff:c000:201', 25).toString(), /4\0?.*192\.0\.2\.1/s)
  })

  it('parses reply codes', () => {
    assert.deepEqual(parseReplyCode('550 5.7.1 no'), { code: 550, enhanced: '5.7.1', lines: ['no'] })
    assert.deepEqual(parseReplyCode('451 later'), { code: 451, enhanced: undefined, lines: ['later'] })
    assert.deepEqual(parseReplyCode('550-5.7.1 a\r\n550 5.7.1'), { code: 550, enhanced: '5.7.1', lines: ['a', ''] })
    assert.throws(() => parseReplyCode('250 ok'), /bad reply code/)
    assert.throws(() => parseReplyCode(''), /bad reply code/)
    assert.throws(() => parseReplyCode('550-a\r\n451 b'), /bad reply code/)
  })
})

describe('socket notation', () => {
  it('parses Postfix and Sendmail forms', () => {
    assert.deepEqual(parseSocket('inet:127.0.0.1:11332'), { host: '127.0.0.1', port: 11332 })
    assert.deepEqual(parseSocket('inet:[::1]:25'), { host: '::1', port: 25 })
    assert.deepEqual(parseSocket('inet:8891@localhost'), { host: 'localhost', port: 8891 })
    assert.deepEqual(parseSocket('inet6:8891@::1'), { host: '::1', port: 8891 })
    assert.deepEqual(parseSocket('unix:/run/m.sock'), { path: '/run/m.sock' })
    assert.deepEqual(parseSocket('local:/run/m.sock'), { path: '/run/m.sock' })
    assert.deepEqual(parseSocket('/run/m.sock'), { path: '/run/m.sock' })
    for (const bad of ['unix:', 'tcp:1.2.3.4:5', 'inet:host', 'inet::25', 'inet:h:99999'])
      assert.throws(() => parseSocket(bad), /socket/, bad)
  })

  it('times out, honours an abort, and refuses a dead port', async () => {
    const server = net.createServer(() => undefined)
    const sock = path.join(dir, 'never.sock')
    await new Promise<void>((r) => server.listen(sock, r))
    cleanup.push(() => server.close())
    const c = await connectSocket({ path: sock }, 1000)
    c.destroy()
    await assert.rejects(connectSocket({ host: '127.0.0.1', port: await closedPort() }, 1000), /ECONNREFUSED/)
    await assert.rejects(connectSocket({ host: '192.0.2.1', port: 25 }, 30), /timed out/)
    await assert.rejects(connectSocket({ host: '192.0.2.1', port: 25 }, 5000, AbortSignal.timeout(20)), /timeout/i)
    await assert.rejects(connectSocket({ path: sock }, 1000, AbortSignal.abort(new Error('gone'))), /gone/)
    const ac = new AbortController()
    const p = connectSocket({ host: '192.0.2.1', port: 25 }, 5000, ac.signal)
    ac.abort('plain')
    await assert.rejects(p, /aborted/)
  })
})

describe('external.ini', () => {
  const validate = (v: unknown) => externalConfigSchema['~standard'].validate(v)
  it('reads milter and policy sections in file order with defaults', async () => {
    const r = await validate({
      main: {},
      policy: { 'x=y': 'reject' },
      'milter.b': { socket: 'unix:/b' },
      'milter.a': { socket: 'inet:h:1', stages: 'connect,data', timeout_ms: '500', on_error: 'continue' },
      'policy.grey': { socket: 'inet:h:2' },
    })
    assert.ok(!('issues' in r) || r.issues === undefined)
    const v = (r as { value: ExternalConfig }).value
    assert.deepEqual(
      v.milters.map((m) => m.name),
      ['b', 'a'],
    )
    assert.deepEqual(v.milters[1], {
      name: 'a',
      socket: 'inet:h:1',
      stages: ['connect', 'data'],
      timeout_ms: 500,
      on_error: 'continue',
    })
    assert.deepEqual(v.policies, [
      { name: 'grey', socket: 'inet:h:2', stage: 'rcpt', timeout_ms: 10_000, on_error: 'tempfail' },
    ])
    assert.deepEqual(await validate(undefined), { value: { milters: [], policies: [], mtahooks: [] } })
  })

  it('reports unknown sections, stages and bad values', async () => {
    const r = (await validate({
      other: {},
      'milter.': {},
      'nope.x': {},
      'milter.s': { socket: 'unix:/s', stages: 'connect,auth' },
      'milter.t': {},
      'policy.p': { socket: 'unix:/p', stage: 'helo' },
    })) as { issues: { message: string }[] }
    assert.deepEqual(
      r.issues.map((i) => i.message.replace(/\].*/, ']')),
      [
        'unknown section [other]',
        'unknown section [milter.]',
        'unknown section [nope.x]',
        '[milter.s]',
        '[milter.t]',
        '[policy.p]',
      ],
    )
  })
})

/** The txn-side of a hook context for applyModifications: real Headers, a recording envelope. */
function txnCtx(raw: string, body?: { replaceBody?: (b: Uint8Array) => void }) {
  const headers = Headers.parse(raw)
  const rcpts: Recipient[] = [
    { address: new Address('<b@example.com>'), params: {}, status: 'accepted', scopeDomain: null } as never,
  ]
  const log: string[] = []
  const edits: string[] = []
  const ctx = {
    headers,
    txn: {
      rcpts,
      body: { ...body },
      envelope: {
        setMailFrom: (a: { address: string }, p?: unknown) => edits.push(`from ${a.address} ${JSON.stringify(p)}`),
        addRecipient: (a: { address: string }, p?: unknown) => edits.push(`add ${a.address} ${JSON.stringify(p)}`),
        removeRecipient: (i: number) => edits.push(`del ${i}`),
        replaceRecipient: () => undefined,
      },
    },
  } as unknown as TransactionCtx<unknown, MessageBody>
  const logger = { debug: (m: string) => log.push(m), info: (m: string) => log.push(m) } as never
  return { ctx, headers, log, edits, logger }
}

const all: Negotiated = { version: 6, actions: ALL_ACTIONS, protocol: 0, macros: {} }
const packet = (b: Buffer) => new PacketReader().push(b)[0] as { code: string; data: Buffer }

describe('end-of-message modifications', () => {
  it('changes, deletes, adds and inserts headers in place', async () => {
    const t = txnCtx('A: 1\r\nX: same\r\nB: 2\r\nX: same\r\nX: other')
    await applyModifications(
      t.ctx,
      [
        packet(indexed(Response.changeHeader, 3, 'x', 'third')),
        packet(indexed(Response.changeHeader, 1, 'X', '')),
        packet(indexed(Response.changeHeader, 0, 'X', 'first')),
        packet(indexed(Response.changeHeader, 5, 'Y', 'new')),
        packet(indexed(Response.changeHeader, 9, 'Z', '')),
        packet(indexed(Response.insertHeader, 99, 'End', 'e')),
        packet(indexed(Response.insertHeader, 1, 'Mid', 'm')),
        packet(indexed(Response.insertHeader, 0, 'Top', 't')),
      ],
      all,
      t.logger,
    )
    assert.deepEqual(
      t.headers.fields().map((f) => `${f.name}:${f.raw}`),
      ['Top: t', 'A: 1', 'Mid: m', 'B: 2', 'X: first', 'X: third', 'Y: new', 'End: e'],
    )
  })

  it('edits the envelope and quarantines', async () => {
    const t = txnCtx('A: 1')
    const held = await applyModifications(
      t.ctx,
      [
        packet(reply(Response.addRcptPar, 'c@example.com', 'NOTIFY=NEVER ORCPT=rfc822;c@example.com X')),
        packet(reply(Response.addRcpt, '<d@example.com>')),
        packet(reply(Response.delRcpt, '<B@EXAMPLE.COM>')),
        packet(reply(Response.delRcpt, '<nobody@example.com>')),
        packet(reply(Response.changeFrom, '<>', 'SIZE=5')),
        packet(reply(Response.changeFrom, 'x@y.test')),
        packet(reply(Response.quarantine)),
      ],
      all,
      t.logger,
    )
    assert.equal(held, 'quarantined')
    assert.deepEqual(t.edits, [
      'add c@example.com {"NOTIFY":"NEVER","ORCPT":"rfc822;c@example.com","X":true}',
      'add d@example.com {}',
      'del 0',
      'from  {"SIZE":"5"}',
      'from x@y.test undefined',
    ])
    assert.match(t.log.join(), /<nobody@example.com>: not a recipient/)
  })

  it('replaces the body, and refuses malformed or unnegotiated edits', async () => {
    const got: string[] = []
    const t = txnCtx('A: 1', { replaceBody: (b) => got.push(Buffer.from(b).toString()) })
    await applyModifications(
      t.ctx,
      [
        packet(encodePacket(Response.replaceBody, Buffer.from('new '))),
        packet(encodePacket(Response.replaceBody, Buffer.from('body'))),
      ],
      all,
      t.logger,
    )
    assert.deepEqual(got, ['new body'])
    await assert.rejects(
      applyModifications(t.ctx, [packet(encodePacket(Response.changeHeader, Buffer.from('ab')))], all, t.logger),
      /short 'm'/,
    )
    await assert.rejects(
      applyModifications(t.ctx, [packet(reply(Response.addHeader, 'A', 'b'))], { ...all, actions: 0 }, t.logger),
      /not negotiated/,
    )
    await assert.rejects(applyModifications(t.ctx, [packet(reply('Z'))], all, t.logger), /not negotiated/)
  })

  it('strips the leading space a milter sends under SMFIP_HDR_LEADSPC', async () => {
    const t = txnCtx('A: 1')
    await applyModifications(
      t.ctx,
      [
        packet(reply(Response.addHeader, 'B', ' two')),
        packet(reply(Response.addHeader, 'C')),
        packet(reply(Response.addHeader, 'D', ' a\n\tb')),
      ],
      { ...all, protocol: Protocol.headerLeadingSpace },
      t.logger,
    )
    assert.deepEqual(
      t.headers.fields().map((f) => `${f.name}:${f.raw}`),
      ['A: 1', 'B: two', 'C: ', 'D: a\r\n\tb'],
    )
  })
})

describe('macros', () => {
  it('fills what the session knows and leaves out the rest', () => {
    const ctx = {
      remote: { ip: '192.0.2.1', port: 1234, host: 'client.test' },
      session: {
        local: { host: 'mx.test', ip: '127.0.0.1', port: 25 },
        listener: { name: 'mx' },
        tls: { version: 'TLSv1.3', cipher: 'TLS_AES', peer: { subject: 'CN=c' } },
        auth: { mechanism: 'PLAIN', username: 'alice', authzid: null },
        transaction: { id: 'T.1', mailFrom: { address: '' } },
      },
    } as never
    const rcpt = { address: { address: 'b@example.com' }, scopeDomain: 'example.com' } as unknown as Recipient
    const names = [
      '_',
      'v',
      '{daemon_port}',
      '{if_name}',
      '{if_addr}',
      '{client_name}',
      '{client_ptr}',
      '{tls_version}',
      '{cipher}',
      '{cert_subject}',
      'i',
      '{auth_type}',
      '{auth_authen}',
      '{auth_author}',
      '{mail_addr}',
      '{mail_host}',
      '{mail_mailer}',
      '{rcpt_addr}',
      '{rcpt_host}',
      '{rcpt_mailer}',
      '{nope}',
    ]
    assert.deepEqual(Object.fromEntries(macroValues(ctx, names, { rcpt })), {
      _: 'client.test [192.0.2.1]',
      v: 'Haraka 4',
      '{daemon_port}': '25',
      '{if_name}': 'mx.test',
      '{if_addr}': '127.0.0.1',
      '{client_name}': 'client.test',
      '{client_ptr}': 'client.test',
      '{tls_version}': 'TLSv1.3',
      '{cipher}': 'TLS_AES',
      '{cert_subject}': 'CN=c',
      i: 'T.1',
      '{auth_type}': 'PLAIN',
      '{auth_authen}': 'alice',
      '{mail_mailer}': 'smtp',
      '{rcpt_addr}': 'b@example.com',
      '{rcpt_host}': 'example.com',
      '{rcpt_mailer}': 'local',
    })
    const bare = {
      remote: { ip: '192.0.2.1', port: 1, host: null },
      session: { local: {}, listener: {}, tls: null, auth: null, transaction: null },
    } as never
    const relay = { address: { address: 'c@else.test' }, scopeDomain: null } as unknown as Recipient
    assert.deepEqual(
      Object.fromEntries(macroValues(bare, ['{client_name}', '{client_ptr}', '{mail_mailer}', '{rcpt_mailer}'])),
      {
        '{client_name}': 'unknown',
        '{client_ptr}': 'unknown',
      },
    )
    assert.equal(macroValues(bare, ['{rcpt_mailer}'], { rcpt: relay }).get('{rcpt_mailer}'), 'smtp')
  })
})

describe('milter connection', () => {
  it('refuses overlapping commands, posts on a dead connection, and aborts', async () => {
    const m = await fakeMilter({ script: (cmd) => (cmd.code === Command.helo ? 'hang' : undefined) })
    cleanup.push(m.close)
    const conn = await MilterConnection.open(parseSocket(m.socket), 1000)
    assert.equal(conn.alive, true)
    const ac = new AbortController()
    const hung = conn.command(Command.helo, cstrings('h'), ac.signal)
    await assert.rejects(conn.command(Command.helo, cstrings('h')), /in flight/)
    assert.throws(() => conn.post(Command.macro), /in flight/)
    ac.abort('plain reason')
    await assert.rejects(hung, /aborted/)
    assert.equal(conn.alive, false)
    assert.throws(() => conn.post(Command.macro), /aborted/)
    await assert.rejects(conn.command(Command.helo), /aborted/)
    conn.quit()
    const pre = await MilterConnection.open(parseSocket(m.socket), 1000)
    await assert.rejects(pre.command(Command.helo, undefined, AbortSignal.abort(new Error('early'))), /early/)
    const busy = await MilterConnection.open(parseSocket(m.socket), 1000)
    const p = busy.command(Command.helo)
    busy.quit()
    await assert.rejects(p, /closed/)
  })

  it('treats an unsolicited reply as a protocol error', async () => {
    const server = net.createServer((s) => {
      s.once('data', () => {
        const head = Buffer.alloc(12)
        head.writeUInt32BE(6, 0)
        s.write(Buffer.concat([encodePacket('O', head), encodePacket('c')]))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    cleanup.push(() => server.close())
    const port = (server.address() as net.AddressInfo).port
    const conn = await MilterConnection.open({ host: '127.0.0.1', port }, 1000)
    await waitFor(() => !conn.alive, 'the connection to drop the unsolicited reply')
    const bad = await fakeMilter({ negotiation: encodePacket('c') })
    cleanup.push(bad.close)
    await assert.rejects(MilterConnection.open(parseSocket(bad.socket), 1000), /expected option negotiation/)
  })
})
