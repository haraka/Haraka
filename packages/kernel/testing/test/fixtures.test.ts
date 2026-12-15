// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
// biome-ignore-all lint/complexity/noBannedTypes: v3 hooks are plain functions of any arity
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, it } from 'node:test'

import { Address } from '@haraka/email-address'
import * as constants from '@haraka/constants'

// Loaded the way plugin test suites load it: CommonJS require of the package entry.
const require = createRequire(import.meta.url)
const fixtures = require('@haraka/v3-test-fixtures')
const { OK, DENY, DENYSOFT, CONT } = constants as unknown as Record<string, number>
const states = constants.connection.state

const plugin = (methods: Record<string, unknown>) => ({ name: 'p', hooks: {}, ...methods })

describe('haraka-test-fixtures surface', () => {
  it('exports what org plugin suites use', () => {
    for (const k of [
      'makePlugin',
      'makeConnection',
      'callHook',
      'assertResult',
      'assertCont',
      'assertDeny',
      'callConnect',
      'callRcpt',
      'stub',
      'getResult',
      'callMail',
      'logger',
      'results',
      'result_store',
      'plugin',
      'dns',
      'line_socket',
      'util_hmailitem',
    ]) {
      assert.ok(fixtures[k], k)
    }
    assert.equal(typeof fixtures.stub.stub, 'function')
    assert.equal(typeof fixtures.connection.createConnection, 'function')
    assert.equal(typeof fixtures.transaction.createTransaction, 'function')
    assert.equal((globalThis as Record<string, unknown>).DENYSOFT, DENYSOFT)
    assert.equal(typeof fixtures.logger.logwarn, 'function')
  })

  it("loads under its v3 name from a plugin's node_modules alias", () => {
    // An install of `"haraka-test-fixtures": "file:<kit>"` (or `npm:@haraka/v3-test-fixtures`) links it there.
    const kit = path.join(path.dirname(require.resolve('@haraka/v3-test-fixtures')), '..')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-fixtures-alias-'))
    try {
      fs.mkdirSync(path.join(dir, 'node_modules'))
      fs.symlinkSync(kit, path.join(dir, 'node_modules', 'haraka-test-fixtures'))
      assert.equal(createRequire(path.join(dir, 'index.js'))('haraka-test-fixtures'), fixtures)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('makeConnection seeds state and makePlugin loads from the project', () => {
    const conn = fixtures.makeConnection({
      ip: '192.0.2.4',
      host: 'h.example',
      helo: 'helo.example',
      mailFrom: 'a@b.example',
      rcptTo: ['<c@d.example>', new Address('<e@f.example>'), { address: 'g@h.example' }, 7],
      notes: { n: 1 },
      txNotes: { t: 2 },
      relaying: true,
      server: { notes: { s: 1 } },
    })
    assert.equal(conn.remote.ip, '192.0.2.4')
    assert.equal(conn.hello.verb, 'EHLO')
    assert.equal(conn.transaction.mail_from.address, 'a@b.example')
    assert.deepEqual(
      conn.transaction.rcpt_to.slice(0, 3).map((a: Address) => a.address),
      ['c@d.example', 'e@f.example', 'g@h.example'],
    )
    assert.equal(conn.transaction.rcpt_to[3], 7)
    assert.equal(conn.transaction.notes.t, 2)
    assert.equal(conn.relaying, true)
    const silent = fixtures.makeConnection({ silent: true })
    assert.equal(silent.loginfo('x'), undefined)
    const stubbed = fixtures.makeConnection({ stubLogs: true, withTxn: true })
    stubbed.logerror('x')
    assert.equal(stubbed.logerror.callCount, 1)
    assert.deepEqual(fixtures.getResult(conn, 'none'), { pass: [], fail: [], skip: [], err: [], data: {} })
    conn.results.add({ name: 'p' }, { pass: 'ok' })
    assert.deepEqual(fixtures.getResult(conn, { name: 'p' }).pass, ['ok'])
    const dir = fs.mkdtempSync(path.join(import.meta.dirname, '.tmp-'))
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"haraka-plugin-outside"}')
    fs.writeFileSync(path.join(dir, 'index.js'), 'exports.register = function () { this.registered = true }')
    process.env.HARAKA_TEST_ROOT = dir
    try {
      const p = fixtures.makePlugin('haraka-plugin-outside', { register: false, configDir: dir })
      assert.equal(p.name, 'outside')
      assert.equal(p.registered, undefined)
      assert.ok(fixtures.makePlugin('outside').registered)
    } finally {
      delete process.env.HARAKA_TEST_ROOT
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('hook helpers call 3.x and 4.0-style hooks', async () => {
    const conn = fixtures.makeConnection({ withTxn: true })
    const p = plugin({
      hook_connect: (next: Function) => next(OK, 'hi'),
      hook_helo: (next: Function, _c: unknown, helo: string) => next(DENY, helo),
      ehlo: async (_c: unknown, helo: string) => [DENYSOFT, helo],
      hook_mail: (next: Function, _c: unknown, params: [Address]) => next(CONT, params[0].address),
      hook_data: async (_c: unknown) => ({ rc: OK, msg: 'data' }),
      hook_data_post: async (_c: unknown) => OK,
      hook_queue: async (_c: unknown) => undefined,
      hook_queue_ok: (next: Function, _c: unknown, msg: string) => next(OK, msg),
      hook_rcpt_ok: (next: Function, _c: unknown, r: Address) => next(OK, r.address),
      hook_disconnect: (next: Function) => {
        next()
        next(DENY)
      },
      custom: (next: Function) => next(OK, 'custom'),
      throws: () => {
        throw new Error('sync')
      },
      rejects: async (_next: Function, _c: unknown) => {
        throw new Error('async')
      },
    })
    p.hooks = { rcpt: ['custom'] }
    assert.deepEqual(await fixtures.callConnect(p, conn), { rc: OK, msg: 'hi' })
    assert.deepEqual(await fixtures.callHelo(p, conn, 'x'), { rc: DENY, msg: 'x' })
    assert.deepEqual(await fixtures.callEhlo(p, conn, 'y'), { rc: DENYSOFT, msg: 'y' })
    assert.deepEqual(await fixtures.callMail(p, conn, 'a@b'), { rc: CONT, msg: 'a@b' })
    assert.deepEqual(await fixtures.callMail(p, conn, '<a@b>', 'hook_mail'), { rc: CONT, msg: 'a@b' })
    assert.deepEqual(await fixtures.callRcpt(p, conn, 'c@d', {}), { rc: OK, msg: 'custom' })
    assert.deepEqual(await fixtures.callRcptOk(p, conn, 'e@f'), { rc: OK, msg: 'e@f' })
    assert.deepEqual(await fixtures.callData(p, conn), { rc: OK, msg: 'data' })
    assert.deepEqual(await fixtures.callDataPost(p, conn), { rc: OK, msg: undefined })
    assert.deepEqual(await fixtures.callQueue(p, conn), { rc: undefined, msg: undefined })
    assert.deepEqual(await fixtures.callQueueOk(p, conn, 'q'), { rc: OK, msg: 'q' })
    assert.deepEqual(await fixtures.callDisconnect(p, conn), { rc: undefined, msg: undefined })
    assert.deepEqual(await fixtures.callHook(p, 'custom', conn), { rc: OK, msg: 'custom' })
    await assert.rejects(fixtures.callHook(p, 'throws', conn), /sync/)
    const late = new Promise((_, reject) => setTimeout(() => reject(new Error('never settled')), 1000).unref())
    await assert.rejects(Promise.race([fixtures.callHook(p, 'rejects', conn), late]), /async/)
    await assert.rejects(fixtures.callHook(p, 'missing', conn), /has no method 'missing'/)
    assert.throws(() => fixtures.hooks.resolveMethod({ name: 'x' }, 'helo'), /no method on plugin 'x' for hook 'helo'/)
    assert.equal(fixtures.hooks.toAddress(5), 5)
  })

  it('assertions accept a raw code or a {rc, msg} result', () => {
    fixtures.assertCont(undefined)
    fixtures.assertCont({ rc: CONT })
    assert.throws(() => fixtures.assertCont(OK), /expected CONT/)
    fixtures.assertions.assertOk({ rc: OK, msg: 'accepted' }, /accept/)
    fixtures.assertDeny({ rc: DENY, msg: 'no thanks' }, 'thanks')
    fixtures.assertDeny(DENYSOFT, undefined, DENYSOFT)
    assert.throws(() => fixtures.assertDeny(OK), /expected a DENY\* code/)
    assert.throws(() => fixtures.assertDeny({ rc: DENY }, 'x'), /expected msg to include 'x', got ''/)
    const conn = fixtures.makeConnection()
    conn.results.add({ name: 'p' }, { pass: 'connect:ok', fail: 'nope' })
    fixtures.assertResult(conn, 'p', 'pass')
    fixtures.assertResult(conn, { name: 'p' }, 'pass', /^connect/)
    fixtures.assertResult(conn, 'p', 'fail', 'no')
    assert.throws(() => fixtures.assertResult(conn, 'q', 'pass'), /no results for plugin 'q'/)
    assert.throws(() => fixtures.assertResult(conn, 'p', 'nope'), /is not an array/)
    assert.throws(() => fixtures.assertResult(conn, 'p', 'skip'), /to be non-empty/)
    assert.throws(() => fixtures.assertResult(conn, 'p', 'pass', 'zzz'), /no entry matching zzz/)
  })

  it('stub records calls', () => {
    const s = fixtures.stub(42)
    assert.equal(s.call('ctx', 1, 2), 42)
    assert.deepEqual([s.called, s.callCount, s.args, s.thisArg], [true, 1, [1, 2], 'ctx'])
    s.reset()
    assert.equal(s.called, false)
  })

  it('line_socket splits lines', () => {
    const lines: string[] = []
    let connected = false
    const sock = fixtures.line_socket.connect(25, 'h', () => {
      connected = true
    })
    sock.on('line', (l: string) => lines.push(l))
    sock.emit('connect')
    let wrote = false
    sock.write('a\nb', 'utf8', () => {
      wrote = true
    })
    sock.end('c', 'utf8', () => {})
    sock.end()
    fixtures.line_socket.connect(25, 'h')
    assert.deepEqual(lines, ['a\n', 'bc'])
    assert.ok(connected && wrote && !sock.writable)
  })

  it('line_socket keeps a UTF-8 character split across chunks (haraka-net-utils#119)', () => {
    const lines: string[] = []
    const sock = fixtures.line_socket.connect(25, 'h')
    sock.on('line', (l: string) => lines.push(l))
    const reply = Buffer.from('550 5.1.1 café €5\r\n€')
    const cut = reply.indexOf('€') + 1
    sock.write(reply.subarray(0, cut))
    sock.write(reply.subarray(cut))
    sock.end(Buffer.from([0xe2]))
    assert.deepEqual(lines, ['550 5.1.1 café €5\r\n', '€\ufffd'])
  })

  it('the DNS test server answers A, AAAA, MX, TXT, rcodes, delays and drops', async () => {
    const dns = await fixtures.dns.start({
      'good.example': {
        a: ['192.0.2.1'],
        aaaa: ['2001:db8::1'],
        mx: [{ preference: 5, exchange: 'mx.good.example' }, { exchange: 'mx2.good.example' }],
        txt: ['v=spf1 -all', 'x'],
      },
      'single.example': { txt: 'one' },
      'bad.example': { rcode: 'SERVFAIL' },
      'weird.example': { rcode: 'BOGUS' },
      'slow.example': { a: ['192.0.2.2'], delayMs: 5 },
      'gone.example': { drop: true },
    })
    const r = dns.resolver()
    assert.deepEqual(await r.resolve4('good.example'), ['192.0.2.1'])
    assert.deepEqual(await r.resolve6('good.example'), ['2001:db8::1'])
    assert.deepEqual(await r.resolveMx('good.example'), [
      { priority: 5, exchange: 'mx.good.example', type: 'MX' },
      { priority: 10, exchange: 'mx2.good.example', type: 'MX' },
    ])
    assert.deepEqual(await r.resolveTxt('good.example'), [['v=spf1 -all', 'x']])
    assert.deepEqual(await r.resolveTxt('single.example'), [['one']])
    await assert.rejects(r.resolve4('single.example'), { code: 'ENODATA' })
    await assert.rejects(r.resolve4('nx.example'), { code: 'ENOTFOUND' })
    await assert.rejects(r.resolve4('bad.example'), { code: 'ESERVFAIL' })
    await assert.rejects(r.resolve4('weird.example'), { code: 'ESERVFAIL' })
    assert.deepEqual(await r.resolve4('slow.example'), ['192.0.2.2'])
    await assert.rejects(dns.resolver({ timeout: 50 }).resolve4('gone.example'), { code: 'ETIMEOUT' })
    dns.setZone('late.example.', { a: ['192.0.2.3'] })
    assert.deepEqual(await r.resolve4('late.example'), ['192.0.2.3'])
    const { Resolver } = (await import('node:dns')).promises
    const target = new Resolver()
    const restore = dns.patch(target)
    assert.deepEqual(target.getServers(), [`127.0.0.1:${dns.port}`])
    restore()
    const cfgLike = { getDnsResolver: () => target }
    dns.patch(cfgLike)()
    assert.throws(() => dns.patch({}), /expected a node:dns Resolver/)
    const sock = (await import('node:dgram')).createSocket('udp4')
    const send = (bytes: number[]) => new Promise((res) => sock.send(Buffer.from(bytes), dns.port, '127.0.0.1', res))
    await send([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0])
    await send([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 3])
    // the server reads datagrams in arrival order: once this answer comes, the malformed ones were handled
    assert.deepEqual(await r.resolve4('late.example'), ['192.0.2.3'])
    sock.close()
    dns.clearZones()
    await assert.rejects(r.resolve4('good.example'), { code: 'ENOTFOUND' })
    await assert.rejects(fixtures.dns.start({}, { port: dns.port }), { code: 'EADDRINUSE' })
    await dns.close()
    assert.equal(fixtures.dns.TYPE.MX, 15)
  })

  it('the DNS test server drops a delayed answer still pending at close', async () => {
    const dns = await fixtures.dns.start({ 'slow.example': { a: ['192.0.2.2'], delayMs: 200 } })
    const r = dns.resolver({ timeout: 2000 })
    const lookup = r.resolve4('slow.example').catch((err: NodeJS.ErrnoException) => err.code)
    await new Promise((res) => setTimeout(res, 50))
    await dns.close()
    r.cancel()
    assert.equal(await lookup, 'ECANCELLED')
    let crash: unknown
    const onCrash = (err: unknown) => {
      crash = err
    }
    process.once('uncaughtException', onCrash)
    await new Promise((res) => setTimeout(res, 300))
    process.off('uncaughtException', onCrash)
    assert.equal(crash, undefined)
  })

  it('the DNS encoder rejects oversize labels and TXT strings by answering SERVFAIL', async () => {
    const dns = await fixtures.dns.start({
      'long.example': { mx: [{ exchange: `${'a'.repeat(64)}.example` }], txt: 'x'.repeat(256) },
    })
    const r = dns.resolver()
    await assert.rejects(r.resolveMx('long.example'), { code: 'ESERVFAIL' })
    await assert.rejects(r.resolveTxt('long.example'), { code: 'ESERVFAIL' })
    await dns.close()
  })

  it('util_hmailitem drives an outbound-like context', async () => {
    class TODOItem {
      uuid = 'todo'
      domain: string
      constructor(domain: string) {
        this.domain = domain
      }
    }
    const hmail = Object.assign(new (await import('node:events')).EventEmitter(), {
      todo: null as unknown,
      try_deliver_host_on_socket() {},
    })
    const ctx = (err?: unknown, out: unknown[] = [hmail]) => ({
      TODOItem,
      exports: {
        process_delivery: (_ok: unknown, _todo: unknown, hmails: unknown[], cb: Function) => {
          hmails.push(...out)
          cb(err)
        },
      },
    })
    const got = new Promise((res) => fixtures.util_hmailitem.newMockHMailItem(ctx(), {}, undefined, res))
    hmail.emit('ready')
    assert.equal(await got, hmail)
    hmail.todo = {}
    assert.equal(
      await new Promise((res) => fixtures.util_hmailitem.newMockHMailItem(ctx(), {}, { mail_from: 'x@y' }, res)),
      hmail,
    )
    const failures: string[] = []
    const test = {
      ok: (_v: boolean, m: string) => failures.push(m),
      done: () => {},
      equals: (a: string, b: string) => failures.push(a === b ? 'eq' : 'ne'),
    }
    fixtures.util_hmailitem.newMockHMailItem(ctx('boom'), test, {}, () => {})
    fixtures.util_hmailitem.createHMailItem(ctx(undefined, []), {}, (err: string) => failures.push(err))
    assert.deepEqual(failures, ['Could not create HMailItem: process_delivery error: boom', 'No hmail producted'])
    failures.length = 0
    const socket = new (await import('node:events')).EventEmitter() as any
    const remote: string[] = []
    socket.on('line', (l: string) => remote.push(l))
    let ended = false
    fixtures.util_hmailitem.playTestSmtpConversation(
      hmail,
      socket,
      test,
      [
        { from: 'remote', line: '220 hi' },
        { from: 'haraka', test: 'EHLO haraka.test' },
        { from: 'haraka', test: (l: string) => l.startsWith('MAIL'), description: 'mail' },
        { from: 'remote', line: '250 ok' },
        { from: 'haraka', test: 'QUIT', end_test: true },
      ],
      () => {
        ended = true
      },
    )
    socket.write('EHLO haraka.test\r\n')
    await new Promise((res) => setTimeout(res, 5))
    socket.write('QUIT\r\n')
    await new Promise((res) => setTimeout(res, 5))
    socket.write('extra\r\n')
    assert.ok(ended)
    assert.deepEqual(remote, ['220 hi', '250 ok\r\n'])
    assert.deepEqual(failures, ['eq', 'mail', 'eq', 'missing next playbook entry'])
  })
})

// v3 #3720: plugin suites move to @haraka/test-fixtures 2 (ES module, the same API with fixed responders)
describe('@haraka/test-fixtures 2', () => {
  const v2Exports = [
    'results',
    'result_store',
    'assertions',
    'connection',
    'dns',
    'helpers',
    'hooks',
    'line_socket',
    'logger',
    'plugin',
    'transaction',
    'stub',
    'callHook',
    'makePlugin',
    'makeConnection',
    'getResult',
    'callConnect',
    'callHelo',
    'callEhlo',
    'callMail',
    'callRcpt',
    'callRcptOk',
    'callData',
    'callDataPost',
    'callQueue',
    'callQueueOk',
    'callDisconnect',
    'assertCont',
    'assertOk',
    'assertDeny',
    'assertResult',
  ]

  it('has its named exports for import, under its v2 name too', async () => {
    const kit = path.join(path.dirname(require.resolve('@haraka/v3-test-fixtures')), '..')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-fixtures-v2-'))
    try {
      fs.mkdirSync(path.join(dir, 'node_modules', '@haraka'), { recursive: true })
      fs.symlinkSync(kit, path.join(dir, 'node_modules', '@haraka', 'test-fixtures'))
      const from = createRequire(path.join(dir, 'index.js'))
      assert.equal(from('@haraka/test-fixtures'), fixtures)
      const esm = (await import(from.resolve('@haraka/test-fixtures'))) as Record<string, unknown>
      for (const k of v2Exports) assert.equal(esm[k], fixtures[k], k)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('responders act on the verdict, by code or by name', () => {
    const answer = (call: (conn: any) => void) => {
      const conn = fixtures.makeConnection({ mailFrom: 'a@b.test', rcptTo: ['c@d.test'], silent: true })
      const codes: number[] = []
      conn.respond = (code: number, _msg: unknown, cb?: () => void) => {
        codes.push(code)
        cb?.()
      }
      call(conn)
      return { codes, conn }
    }
    assert.deepEqual(answer((c) => c.mail_respond(DENY)).codes, [550])
    assert.deepEqual(answer((c) => c.mail_respond('denysoft')).codes, [450])
    assert.equal(answer((c) => c.mail_respond(constants.denydisconnect)).conn.state, states.DISCONNECTING)
    assert.deepEqual(answer((c) => c.mail_respond(OK)).codes, [250])
    const soft = answer((c) => c.rcpt_ok_respond(DENYSOFT))
    assert.deepEqual([soft.codes, soft.conn.rcpt_count.tempfail, soft.conn.transaction.rcpt_to.length], [[450], 1, 0])
    assert.equal(answer((c) => c.rcpt_respond(constants.denysoftdisconnect)).conn.state, states.DISCONNECTING)
    const refused = answer((c) => c.rcpt_respond(CONT))
    assert.deepEqual([refused.codes, refused.conn.rcpt_count.reject], [[550], 1])
    assert.deepEqual(answer((c) => c.data_respond(DENYSOFT)).codes, [451])
    assert.equal(answer((c) => c.data_respond('denydisconnect')).conn.state, states.DISCONNECTING)
    const data = answer((c) => c.data_respond(CONT))
    assert.deepEqual([data.codes, data.conn.state], [[354], states.DATA])
  })

  it('CONT to RCPT accepts a relaying client', () => {
    const conn = fixtures.makeConnection({ rcptTo: ['c@d.test'], relaying: true, silent: true })
    const codes: number[] = []
    conn.respond = (code: number) => codes.push(code)
    conn.rcpt_respond(CONT, 'relay ok')
    assert.deepEqual(codes, [])
    assert.equal(conn.last_rcpt_msg, 'relay ok')
  })

  it('fail() logs why, drops the remaining hooks and disconnects', () => {
    const conn = fixtures.makeConnection({ stubLogs: true })
    conn.hooks_to_run = ['next']
    conn.fail('client went away')
    assert.deepEqual(conn.logwarn.args, ['client went away', undefined])
    assert.deepEqual(conn.hooks_to_run, [])
    assert.equal(conn.state, states.DISCONNECTING)
  })
})

// @haraka/test-fixtures 3.1: these return promises; the callbacks 2.x suites pass still run
describe('@haraka/test-fixtures 3', () => {
  const message = (txn: any) => {
    for (const line of ['Subject: hi\r\n', '\r\n', 'body\r\n']) txn.add_data(line)
    return txn
  }
  const create = () => message(fixtures.transaction.createTransaction('', { headers: { max_lines: 1000 } }))

  it('end_data resolves once the message is stored, which the stream then yields', async () => {
    const txn = create()
    await txn.end_data()
    assert.equal((await txn.message_stream.get_data()).toString(), 'Subject: hi\r\n\r\nbody\r\n')
    const chunks: Buffer[] = []
    for await (const chunk of txn.message_stream) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), 'Subject: hi\r\n\r\nbody\r\n')
    const discarded = fixtures.transaction.createTransaction('', { headers: { max_lines: 1000 } })
    discarded.discard_data = true
    await message(discarded).end_data()
  })

  it('end_data and get_data still call a 2.x callback', async () => {
    const txn = create()
    await new Promise<void>((resolve) => txn.end_data(resolve))
    const data = await new Promise<Buffer>((resolve) => txn.message_stream.get_data(resolve))
    assert.equal(data.toString(), 'Subject: hi\r\n\r\nbody\r\n')
  })

  it('init_transaction starts the transaction before it resolves, and calls a 2.x callback', async () => {
    const conn = fixtures.connection.createConnection()
    const started = conn.init_transaction()
    const first = conn.transaction
    assert.ok(first.results)
    await started.then(() => assert.equal(conn.transaction, first))
    await new Promise<void>((resolve) => conn.init_transaction(resolve))
    assert.notEqual(conn.transaction, first)
  })
})
