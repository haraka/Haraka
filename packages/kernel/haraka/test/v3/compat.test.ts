// biome-ignore-all lint/complexity/noBannedTypes: v3 hooks are plain functions of any arity
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { Address } from '@haraka/email-address'
import * as constants from '@haraka/constants'

import { type LegacyAddress, detectShape, toShape } from '../../src/v3/address.ts'
import * as api from '../../src/v3/index.ts'
import { Connection, createConnection } from '../../src/v3/connection.ts'
import { logScope } from '#core'

import { logger, pluginConsole } from '../../src/v3/logger.ts'
import * as outbound from '../../src/v3/outbound.ts'
import { runPhase } from '../../src/v3/phase.ts'
import { HookRunner } from '../../src/v3/runner.ts'
import { Transaction, createTransaction } from '../../src/v3/transaction.ts'

const states = constants.connection.state
const cfg = { headers: { max_lines: 1000, show_version: false }, main: { max_bytes: 1000, smtputf8: true } }

let lines: string[] = []
const sink = logger.sink
beforeEach(() => {
  lines = []
  logger.sink = (l) => void lines.push(l)
  logger.set_loglevel('DEBUG')
  logger.set_format('DEFAULT')
})
afterEach(() => {
  logger.sink = sink
  logger.set_loglevel('WARN')
})

describe('Connection is a view over session state', () => {
  it('reads and writes through to the same objects, and keeps the v3 constructor name', () => {
    const conn = createConnection({}, {}, cfg)
    assert.equal(conn.constructor.name, 'Connection')
    conn.remote.ip = '192.0.2.1'
    assert.equal(conn.session.remote.ip, '192.0.2.1')
    conn.state = states.DATA
    assert.equal(conn.session.phase, states.DATA)
    conn.notes.x = 1
    assert.equal(conn.session.notes.x, 1)
    conn.my_flag = true
    assert.equal(conn.my_flag, true)
  })

  it('relaying lands on the transaction while one exists (connection.js:285-296)', () => {
    const conn = createConnection({}, {}, cfg)
    conn.relaying = true
    assert.equal(conn.relaying, true)
    conn.init_transaction()
    assert.equal(conn.relaying, true, 'inherits the connection value')
    conn.relaying = false
    assert.equal(conn.relaying, false)
    assert.equal(conn.session.relaying, true)
    conn.reset_transaction()
    conn.reset_transaction()
    assert.equal(conn.relaying, true)
    conn.transaction = { _relaying: 'raw' }
    assert.equal(conn.relaying, 'raw')
    conn.relaying = 'set' as never
    assert.equal(conn.transaction._relaying, 'set')
    conn.transaction = { notes: {} }
    assert.equal(conn.relaying, true)
  })

  it('init_transaction numbers transactions like v3 core, and delete leaves no transaction', () => {
    const conn = createConnection({}, {}, cfg)
    let called = false
    conn.init_transaction(() => {
      called = true
    })
    assert.ok(called)
    assert.equal(conn.tran_count, 1)
    assert.equal(conn.transaction.uuid, `${conn.uuid}.1`)
    assert.ok(conn.transaction.results)
    conn.transaction.resetting = false
    conn.reset_transaction(() => {})
    assert.equal(conn.transaction.resetting, true)
    delete conn.transaction
    assert.equal(conn.transaction, undefined)
  })

  it('set/get walk dotted paths and refuse prototype keys', () => {
    const conn = createConnection({}, {}, cfg)
    conn.set('a.b.c', 1)
    conn.set('tls', 'enabled', true)
    conn.set('__proto__.polluted', 1)
    assert.equal(conn.get('a.b.c'), 1)
    assert.equal(conn.get('a.x.y'), undefined)
    assert.equal(conn.tls.enabled, true)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    conn.setTLS({ cipher: { name: 'x' }, verified: true, verifyError: undefined })
    assert.deepEqual(conn.tls.cipher, { name: 'x' })
  })

  it('pause, resume, line processing and disconnect', async () => {
    const conn = createConnection({}, {}, cfg)
    conn.state = states.CMD
    conn.process_data(Buffer.from('EHLO a\n\nMAIL'))
    assert.equal(conn.current_line, 'EHLO a\n')
    conn.pause()
    conn.pause()
    assert.equal(conn.state, states.PAUSE_DATA)
    conn.process_data(Buffer.from(' FROM:<>\n'))
    assert.equal(conn.current_line, 'EHLO a\n')
    conn.resume()
    await new Promise((r) => setImmediate(r))
    assert.equal(conn.state, states.CMD)
    assert.equal(conn.current_line, 'MAIL FROM:<>\n')
    // haraka-net-utils#119: a UTF-8 character split across chunks survives
    const euro = Buffer.from('MAIL FROM:<€@x>\n')
    conn.process_data(euro.subarray(0, 12))
    conn.process_data(euro.subarray(12))
    assert.equal(conn.current_line, 'MAIL FROM:<€@x>\n')
    conn.process_data(Buffer.from('QUIT\n'))
    conn.disconnect()
    conn.disconnect()
    conn.pause()
    conn.resume()
    conn.process_line('x')
    assert.equal(conn.state, states.DISCONNECTING)
    assert.ok(lines.some((l) => l.endsWith('disconnect') && l.includes(`[${conn.uuid}]`)))
  })

  it('capabilities and the fixture respond methods', () => {
    const conn = createConnection({}, {}, cfg)
    assert.deepEqual(conn.get_capabilities(), ['PIPELINING', '8BITMIME', 'SIZE 1000', 'SMTPUTF8'])
    assert.deepEqual(createConnection({}, {}, { headers: {} }).get_capabilities(), ['PIPELINING', '8BITMIME', 'SIZE 0'])
    conn.mail_respond(constants.cont)
    conn.rcpt_respond(constants.cont)
    conn.rcpt_ok_respond(constants.cont)
    assert.equal(lines.filter((l) => l.includes('found no transaction')).length, 3)
    conn.init_transaction()
    conn.transaction.mail_from = new Address('<a@example.com>')
    conn.transaction.rcpt_to.push(new Address('<b@example.com>'), new Address('<c@example.com>'))
    conn.mail_respond(constants.cont)
    conn.rcpt_respond('ok', 'remembered')
    conn.rcpt_ok_respond(constants.cont)
    conn.rcpt_respond(constants.cont)
    conn.transaction.mail_from = new Address('<>')
    conn.mail_respond(constants.cont, 'msg')
    conn.data_respond(constants.cont)
    assert.equal(conn.rcpt_count.accept, 1)
    assert.equal(conn.rcpt_count.reject, 1)
    assert.equal(conn.transaction.rcpt_to.length, 1)
    assert.equal(conn.state, states.DATA)
    assert.equal(conn.respond(250, 'x'), undefined)
    conn.auth_results()
  })

  it('setupClient wires a socket-like client', () => {
    const client = Object.assign(new EventEmitter(), {
      remoteAddress: '::ffff:192.0.2.9',
      remotePort: 4000,
      localAddress: '127.0.0.1',
      localPort: 25,
      destroyed: 0,
      destroy() {
        this.destroyed++
      },
      pause() {},
      resume() {},
    })
    const conn = new Connection(client, { address: () => ({ address: '10.0.0.1', port: 2525 }) }, cfg)
    assert.equal(conn.remote.ip, '192.0.2.9')
    assert.equal(conn.local.port, 25)
    const hex = new Connection({ ...client, on: undefined, remoteAddress: '::ffff:c000:209' }, {}, cfg)
    assert.equal(hex.remote.ip, '192.0.2.9')
    conn.state = states.CMD
    client.emit('data', Buffer.from('HELO x\n'))
    assert.equal(conn.current_line, 'HELO x\n')
    client.emit('timeout')
    assert.equal(conn.state, states.DISCONNECTING)
    client.emit('timeout')
    conn.state = states.DISCONNECTED
    client.emit('timeout')
    assert.equal(client.destroyed, 2)
    for (const ev of ['end', 'close', 'error']) {
      const c2 = new Connection(
        Object.assign(new EventEmitter(), { remoteAddress: '192.0.2.1', destroy() {} }),
        {},
        cfg,
      )
      c2.remote.host = 'h'
      c2.state = states.CMD
      c2.client.emit(ev, new Error('x'))
      assert.equal(c2.state, states.DISCONNECTING)
      c2.client.emit(ev, new Error('again'))
    }
    const noIp = {
      destroyed: false,
      destroy() {
        this.destroyed = true
      },
    }
    new Connection(noIp, {}, cfg)
    assert.ok(noIp.destroyed)
    const plain = new Connection({ remoteAddress: '192.0.2.2' }, {}, cfg)
    assert.equal(plain.local.ip, '127.0.0.1')
    // GHSA-f5h8-5vvh-r42w: IPv6 zone IDs with '.' or '-' must not crash setupClient
    const zoned = new Connection({ remoteAddress: 'fe80::1%eth0.1', localAddress: 'fe80::2%en0-1' }, {}, cfg)
    assert.equal(zoned.remote.ip, 'fe80::1%eth0.1')
    assert.equal(zoned.local.ip, 'fe80::2%en0-1')
  })

  it('createConnection reads smtp.ini through haraka-config', () => {
    const conn = createConnection()
    assert.equal(typeof conn.cfg.main, 'object')
    assert.equal(conn.local.info, 'Haraka')
    const shown = createConnection({}, {}, { headers: { show_version: true } })
    assert.match(shown.local.info, /^Haraka\//)
  })
})

describe('Transaction', () => {
  const feed = (txn: Transaction, text: string) => {
    for (const line of text.split(/(?<=\n)/)) txn.add_data(Buffer.from(line.replace(/\n$/, '\r\n')))
  }
  const email = 'Subject: hi\nFrom: a@b\n\n..dotted\nbody\n'

  it('parses headers and streams the message', async () => {
    const txn = new (createTransaction as unknown as new (u?: string, c?: unknown) => Transaction)(undefined, cfg)
    assert.equal(txn.uuid, '111111-222222-333-4444444')
    assert.equal(txn.constructor.name, 'Transaction')
    feed(txn, email)
    txn.add_header('X-A', '1')
    txn.add_leading_header('X-B', '2')
    txn.remove_header('Subject')
    assert.equal(txn.header.get('X-A'), '1')
    assert.equal(txn.header.get('Subject'), '')
    await new Promise<void>((r) => txn.end_data(r))
    const body = await new Promise<string>((r) => txn.message_stream.get_data((buf: Buffer) => r(buf.toString())))
    assert.match(body, /X-B: 2/)
    assert.match(body, /\r\n\.dotted\r\n/)
  })

  it('loads haraka-email-message, and logs its "iconv-lite only" notice at debug, at the first message only', () => {
    // a fresh process: this one loaded the module with its first Transaction long ago
    const notices = (code: string) =>
      spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('iconv-lite only')).length
    const from = (file: string) => JSON.stringify(new URL(`../../src/v3/${file}`, import.meta.url).href)
    assert.equal(notices(`import * as legacy from ${from('index.ts')}`), 0, 'importing the package')
    const debug = `import { logger } from ${from('logger.ts')}\nlogger.set_loglevel('debug')\n`
    assert.equal(
      notices(
        `${debug}import { Transaction } from ${from('transaction.ts')}\nnew Transaction('a')\nnew Transaction('b')\n`,
      ),
      1,
      'two transactions',
    )
  })

  it('accepts \r\r\n and \r\r\r\n as end of headers and normalises the separator (#3649)', async () => {
    for (const sep of ['\r\r\n', '\r\r\r\n']) {
      const txn = new (createTransaction as unknown as new (u?: string, c?: unknown) => Transaction)(undefined, cfg)
      for (const line of ['Subject: test\r\n', sep, 'Para one.\r\r\n', 'Para two.\r\n']) {
        txn.add_data(Buffer.from(line))
      }
      assert.equal(txn.found_hb_sep, true)
      await new Promise<void>((r) => txn.end_data(r))
      txn.add_header('X-Late', 'ok')
      const out = await new Promise<string>((r) => txn.message_stream.get_data((buf: Buffer) => r(buf.toString())))
      assert.ok(out.startsWith('Subject: test\r\nX-Late: ok\r\n\r\nPara one.'), JSON.stringify(out))
    }
    const ws = new (createTransaction as unknown as new (u?: string, c?: unknown) => Transaction)(undefined, cfg)
    ws.add_data(Buffer.from('Subject: test\r\n'))
    ws.add_data(Buffer.from(' \r\n'))
    ws.add_data(Buffer.from('\r'))
    assert.equal(ws.found_hb_sep, false)
  })

  it('parses the body with banners, filters and attachment hooks', async () => {
    const txn = new Transaction('u', cfg)
    let starts = 0
    txn.attachment_hooks(() => starts++)
    txn.set_banner('banner\ntext')
    txn.set_banner('b', '<b>b</b>')
    txn.add_body_filter('text/plain', (_ct, _enc, buf) => buf)
    txn.add_body_filter(/html/, () => Buffer.from('x'))
    txn.incr_mime_count()
    feed(
      txn,
      'Content-Type: multipart/mixed; boundary="X"\n\n--X\nContent-Type: text/plain\n\nhello\n--X\nContent-Type: application/octet-stream; name="a.bin"\nContent-Disposition: attachment; filename="a.bin"\n\nAAAA\n--X--\n',
    )
    await new Promise<void>((r) => txn.end_data(r))
    txn.ensure_body()
    assert.equal(starts, 1)
    assert.equal(txn.mime_part_count, 1)
    assert.match(txn.body.children[0].bodytext, /hello/)
  })

  it('treats a message with no blank line as headers then body, and can discard data', async () => {
    const txn = new Transaction('u', cfg)
    txn.parse_body = true
    txn.discard_data = true
    feed(txn, 'Subject: x\nnot a header\nmore\n')
    await new Promise<void>((r) => txn.end_data(r))
    assert.equal(txn.header.get('Subject'), 'x\n')
    const t2 = new Transaction('u', cfg)
    t2.add_data('Subject: s\n')
    t2.add_data('.dot: y\n')
    await new Promise<void>((r) => t2.end_data(r))
    assert.equal(t2.header.get('dot'), 'y\n')
  })

  it('line helpers', () => {
    const txn = new Transaction('u', { headers: { max_lines: 1 } })
    assert.equal(txn.remove_final_cr('a').toString(), 'a')
    assert.equal(txn.remove_final_cr('ab\r\n').toString(), 'ab\n')
    assert.equal(txn.remove_final_cr(Buffer.from('abc')).toString(), 'abc')
    assert.equal(txn.add_dot_stuffing_and_ensure_crlf_newlines('').toString(), '')
    assert.equal(txn.add_dot_stuffing_and_ensure_crlf_newlines('.a\n.b\r\nc.d').toString(), '..a\r\n..b\r\nc.d')
    assert.equal(txn.add_dot_stuffing_and_ensure_crlf_newlines(Buffer.from('\n')).toString(), '\r\n')
    txn.add_data('A: 1\n')
    txn.add_data('B: 2\n')
    assert.equal(txn.header_lines.length, 1)
    txn._relaying = true
    assert.equal(txn.state.relaying, true)
  })
})

describe('logger', () => {
  it('tags lines with the connection or transaction ID, from an argument, `this`, or the phase scope', () => {
    const conn = createConnection({}, {}, cfg)
    conn.loginfo('from this')
    conn.init_transaction()
    logger.log_if_level('INFO', 'LOGINFO', 'p')('arg', conn)
    conn.transaction.lognotice('txn')
    const bare = logger.log_if_level('WARN', 'LOGWARN', { name: 'plug' })
    logScope.run({ conn_id: 'scoped' as never, txn_id: 'scoped.1' as never }, () => bare('no connection'))
    bare('outside')
    assert.deepEqual(lines, [
      `[INFO] [${conn.uuid}] [connection] from this`,
      `[INFO] [${conn.uuid}.1] [p] arg`,
      `[NOTICE] [${conn.uuid}.1] [transaction] txn`,
      '[WARN] [scoped.1] [plug] no connection',
      '[WARN] [boot] [plug] outside',
    ])
  })

  it('formats objects, errors with one line per frame, and JSON / LOGFMT', () => {
    const log = logger.log_if_level('ERROR', 'LOGERROR')
    log('a', { k: 'v w', n: null }, null, 5, [1], { name: 'origin' })
    assert.deepEqual(lines, ['[ERROR] [boot] [origin] a k="v w" n=""5[ 1 ]'])
    lines = []
    log(new Error(''))
    assert.equal(lines[0], '[ERROR] [boot] [core] ')
    assert.ok(lines.length > 1 && lines.slice(1).every((l) => l.startsWith('[ERROR] [boot] [core]     at ')))
    lines = []
    log('x', new Error('boom'))
    assert.equal(lines[0], '[ERROR] [boot] [core] x Error: boom')
    assert.ok(lines.slice(1).every((l) => l.startsWith('[ERROR] [boot] [core]     at ')))
    lines = []
    logger.set_format('json')
    log('m', { k: 1 })
    logger.set_format('LOGFMT')
    log({ q: 'a"b' }, 'm2')
    logger.set_format('bogus')
    assert.equal(logger.format, 'DEFAULT')
    assert.deepEqual(JSON.parse(lines[0] as string), {
      level: 'ERROR',
      scope: 'boot',
      origin: 'core',
      message: 'm',
      k: 1,
    })
    assert.equal(lines[1], 'level=ERROR scope=boot origin=core message=m2 q="a\\"b"')
  })

  it('levels, timestamps, filtering and log method installation', () => {
    logger.set_loglevel(undefined)
    logger.set_loglevel(3)
    assert.equal(logger.would_log(4), false)
    assert.equal(logger.log_if_level('INFO', 'LOGINFO')('x'), false)
    logger.set_loglevel('nonsense')
    assert.equal(logger.loglevel, 4)
    logger.set_timestamps(true)
    logger.log('INFO', 'a\r\n')
    logger.set_timestamps(false)
    assert.match(lines[0] as string, /^\d{4}-.*Z a\\r$/)
    const o: Record<string, unknown> = { loginfo: 'keep' }
    logger.add_log_methods(o, 'o')
    logger.add_log_methods(null)
    logger.add_log_methods('str')
    assert.equal(o.loginfo, 'keep')
    assert.equal(typeof o.logwarn, 'function')
    logger.sink = sink
    logger.set_loglevel('EMERG')
    logger.log('EMERG', '[EMERG] [boot] [test] sink check')
  })

  it("routes a plugin's console to the logger", () => {
    const c = pluginConsole('plain')
    c.log('hello %s', 'world')
    c.error('bad')
    c.debug('dbg')
    c.warn('w')
    c.info('i')
    assert.deepEqual(lines, [
      '[INFO] [boot] [plain] hello world',
      '[ERROR] [boot] [plain] bad',
      '[DEBUG] [boot] [plain] dbg',
      '[WARN] [boot] [plain] w',
      '[INFO] [boot] [plain] i',
    ])
  })
})

describe('address shape (02 §5.4)', () => {
  it('detects rfc2821 callers unless guarded or overridden', () => {
    assert.equal(detectShape('const a = txn.mail_from.address()'), 'rfc2821')
    assert.equal(detectShape("typeof m.address === 'function' ? m.address() : m.address"), 'modern')
    assert.equal(detectShape('m.address', 'rfc2821'), 'rfc2821')
    assert.equal(detectShape('m.address()', 'modern'), 'modern')
    assert.equal(detectShape('m.address'), 'modern')
  })

  it('converts between shapes without mutating the original', () => {
    const a = new Address('<User@Example.COM>')
    const legacy = toShape(a, 'rfc2821') as LegacyAddress
    assert.equal((legacy.address as unknown as () => string)(), 'User@Example.COM')
    assert.equal(typeof legacy.host, 'string')
    assert.equal(legacy.format(), '<User@Example.COM>')
    assert.equal(toShape(legacy, 'rfc2821'), legacy)
    assert.equal(typeof a.address, 'string')
    const back = toShape(legacy, 'modern') as Address
    assert.equal(back.address, 'User@Example.COM')
    assert.equal(toShape(a, 'modern'), a)
    assert.equal(toShape('x', 'modern'), 'x')
  })
})

describe('outbound shim', () => {
  it('queues send_email and send_trans_email', () => {
    const codes: number[] = []
    outbound.send_email('a@b', 'c@d', 'body', (code) => codes.push(code), { dkim: false })
    outbound.send_trans_email({ mail_from: 'x', rcpt_to: [], message_stream: null })
    assert.deepEqual(codes, [constants.ok])
    assert.equal(outbound.queued.length, 2)
  })

  it('hands send_email to the server queue once one is installed', async () => {
    const got: string[] = []
    const recorded = outbound.queued.length
    outbound.useSender(async (m) => {
      if (m.to === 'fail@x') throw new Error('disk full')
      return `Q-${m.from}`
    })
    try {
      await new Promise<void>((resolve) =>
        outbound.send_email('a@b', 'c@d', 'body', (code, msg) => {
          got.push(`${code} ${msg}`)
          resolve()
        }),
      )
      await new Promise<void>((resolve) =>
        outbound.send_email('a@b', 'fail@x', 'body', (code, msg) => {
          got.push(`${code} ${msg}`)
          resolve()
        }),
      )
      outbound.send_email('a@b', 'c@d', 'no callback')
    } finally {
      outbound.useSender(null)
    }
    assert.deepEqual(got, [`${constants.ok} queued as Q-a@b`, `${constants.denysoft} queue failed: disk full`])
    assert.equal(outbound.queued.length, recorded)
  })
})

describe('package entry', () => {
  it('re-exports the compat layer', () => {
    assert.equal(api.Connection, Connection)
    assert.equal(typeof api.HookRunner, 'function')
    assert.equal(api.outbound.send_email, outbound.send_email)
  })
})

describe('runPhase', () => {
  it("gives a plugin's connection-less log lines the connection and transaction ID, also from async callbacks", async () => {
    const conn = createConnection({}, {}, cfg)
    const plugin = {
      name: 'quiet',
      timeout: 0,
      loginfo: logger.log_if_level('INFO', 'LOGINFO', 'quiet'),
      hook(next: Function) {
        this.loginfo('sync line')
        setTimeout(() => {
          this.loginfo('async line')
          next(constants.ok)
        }, 1)
      },
    }
    const runner = new HookRunner()
    runner.register('mail', plugin, 'hook')
    await runPhase(runner, 'mail', conn as never)
    conn.init_transaction()
    await runPhase(runner, 'mail', conn as never)
    assert.deepEqual(
      lines.filter((l) => l.includes('[quiet]')),
      [
        `[INFO] [${conn.uuid}] [quiet] sync line`,
        `[INFO] [${conn.uuid}] [quiet] async line`,
        `[INFO] [${conn.uuid}.1] [quiet] sync line`,
        `[INFO] [${conn.uuid}.1] [quiet] async line`,
      ],
    )
  })
})
