import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import {
  classify,
  compare,
  corpus,
  expectedFile,
  formatReport,
  main,
  runCorpus,
  runScript,
  writeV3,
  type ExpectedDifference,
} from '../../conformance/smtp/diff.ts'
import { textLogger } from '../../conformance/smtp/log.ts'
import { main as serverMain, startMiniServer } from '../../conformance/smtp/server.ts'
import { Sink, tmpDir } from '../support/tmp.ts'
import { tlsOptions } from '../support/fake-smtp.ts'

// replies are grouped by quiet time, so the window must outlast a reply's delay on a loaded CI machine
const talk = (port: number, sends: (string | Buffer)[]) =>
  runScript(port, { name: 'x', source: 't', steps: sends.map((send) => ({ send })) }, 250)

describe('conformance/smtp: mini server', () => {
  it('answers a transaction like v3 with rcpt_to.in_host_list and an accepting queue', async () => {
    const messages: { from: string; to: string[]; body: Buffer }[] = []
    const srv = await startMiniServer({ onMessage: (m) => messages.push(m), hostList: ['example.com'] })
    const r = await talk(srv.port, [
      'HELO c\r\n',
      'EHLO c\r\n',
      'MAIL FROM:<a@b>\r\nRCPT TO:<x@example.com>\r\nRCPT TO:<y@other.test>\r\nDATA\r\n',
      'hi\r\n.\r\n',
      'MAIL FROM:<a@b>\r\nRCPT TO:<x@example.com>\r\nBDAT 2\r\nhiBDAT 1 LAST\r\n!',
      'RSET\r\nNOOP\r\nVRFY x\r\nHELP\r\nAUTH PLAIN\r\nFOO\r\n',
      'QUIT\r\n',
    ])
    assert.deepEqual(
      r.map((s) => s.codes),
      [[250], [250], [250, 250, 550, 354], [250], [250, 250, 250, 250], [250, 250, 252, 250, 500, 500], [221]],
    )
    assert.equal(r.at(-1)?.closed, true)
    assert.deepEqual(
      messages.map((m) => [m.from, m.to, m.body.toString()]),
      [
        ['a@b', ['x@example.com'], 'hi\r\n'],
        ['a@b', ['x@example.com'], 'hi!'],
      ],
    )
    await srv.drain(100)
  })

  it('refuses oversized messages, runs STARTTLS, LMTP, and the idle timeout', async () => {
    const log: string[] = []
    const srv = await startMiniServer({
      maxMessageBytes: 10,
      tls: tlsOptions,
      log: textLogger((l) => log.push(l), { scope: 'worker:1' }, 'debug'),
      logProtocol: true,
    })
    const big = await talk(srv.port, [
      'EHLO c\r\nMAIL FROM:<a@b>\r\nRCPT TO:<x@example.com>\r\nDATA\r\n',
      `${'x'.repeat(50)}\r\n.\r\n`,
    ])
    assert.deepEqual(big[1]?.codes, [552])
    assert.ok(log.some((l) => l.includes('protocol error message-too-large')))

    const socket = await new Promise<net.Socket>((resolve) => {
      const s = net.connect(srv.port, '127.0.0.1', () => resolve(s))
    })
    let data = ''
    socket.on('data', (d: Buffer) => (data += d))
    socket.write('EHLO c\r\n')
    await waitFor(() => data.includes('STARTTLS'), 'the EHLO reply')
    socket.write('STARTTLS\r\n')
    await waitFor(() => data.includes('220 2.0.0 Go ahead'), 'the STARTTLS reply')
    const secure = tls.connect({ socket, rejectUnauthorized: false })
    await new Promise((r) => secure.once('secureConnect', r))
    let after = ''
    secure.on('data', (d: Buffer) => (after += d))
    secure.write('EHLO again\r\n')
    await waitFor(() => after.includes('250 '), 'the EHLO reply after TLS')
    assert.doesNotMatch(after, /STARTTLS/)
    secure.destroy()
    await srv.drain(100)

    const lmtp = await startMiniServer({ mode: 'lmtp', idleMs: 1000, implicitTls: false })
    const l = await talk(lmtp.port, [
      'LHLO c\r\nMAIL FROM:<a@b>\r\nRCPT TO:<x@example.com>\r\nRCPT TO:<y@example.com>\r\nDATA\r\n',
      'hi\r\n.\r\n',
    ])
    assert.deepEqual(l[1]?.codes, [250, 250])
    const idle = net.connect(lmtp.port, '127.0.0.1')
    let text = ''
    idle.on('data', (d: Buffer) => (text += d))
    await new Promise((r) => idle.once('close', r))
    assert.match(text, /^220 .*\r\n421 4.4.2 Timeout/)
    await lmtp.drain(100)
  })

  it('serves implicit TLS and has a CLI', async () => {
    const srv = await startMiniServer({ tls: tlsOptions, implicitTls: true })
    const secure = tls.connect({ port: srv.port, host: '127.0.0.1', rejectUnauthorized: false })
    let data = ''
    secure.on('data', (d: Buffer) => (data += d))
    await waitFor(() => data.includes('220 '), 'the TLS greeting')
    secure.destroy()
    await srv.drain(100)
    const out = new Sink()
    const write = process.stdout.write
    process.stdout.write = ((s: string) => out.write(s)) as typeof process.stdout.write
    const cli = await serverMain(['--port', '0']).finally(() => {
      process.stdout.write = write
    })
    assert.match(out.text, /^\{"ready":true,"smtpPort":\d+\}\n$/)
    await cli.drain(0)
  })
})

describe('conformance/smtp: differential runner', () => {
  it('finds no difference between two identical servers over the whole corpus', async () => {
    const a = await startMiniServer({ maxMessageBytes: 100_000 })
    const b = await startMiniServer({ maxMessageBytes: 100_000 })
    const diffs = await runCorpus(a.port, b.port, corpus, 60)
    assert.deepEqual(diffs, [])
    await a.drain(100)
    await b.drain(100)
  })

  it('reports a difference that a slower run repeats', async () => {
    const a = await startMiniServer()
    const b = await startMiniServer({ hostList: ['other.test'] })
    const script = {
      name: 'r',
      source: 't',
      steps: [{ send: 'EHLO c\r\nMAIL FROM:<a@b>\r\nRCPT TO:<x@example.com>\r\n' }],
    }
    const diffs = await runCorpus(a.port, b.port, [script], 60)
    assert.deepEqual(
      diffs.map((d) => [d.script, d.step]),
      [['r', 0]],
    )
    await a.drain(100)
    await b.drain(100)
  })

  it('compares, classifies and reports', () => {
    const ok = { codes: [250], closed: false }
    const diffs = [...compare('s', [ok, ok], [ok, { codes: [550], closed: true }]), ...compare('t', [ok], [])]
    assert.equal(diffs.length, 2)
    const expected: ExpectedDifference[] = [
      { script: 's', step: 1, class: 'intended', reason: 'RFC x' },
      { script: 'gone', step: 0, class: 'v3-bug', reason: 'old' },
    ]
    const report = classify(diffs, expected)
    assert.equal(report.explained.length, 1)
    assert.equal(report.unexplained[0]?.script, 't')
    assert.equal(report.stale[0]?.script, 'gone')
    const text = formatReport(report)
    assert.match(text, /UNEXPLAINED t step 0: v3 250 \| v4 - closed/)
    assert.match(text, /intended s step 1: v3 250 \| v4 550 closed — RFC x/)
    assert.match(text, /STALE gone step 0/)
  })

  it('every expected difference names a script in the corpus and a class', () => {
    const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8')) as ExpectedDifference[]
    const names = new Set(corpus.map((s) => s.name))
    for (const e of expected) {
      assert.ok(names.has(e.script), e.script)
      assert.ok(['intended', 'v3-bug', 'bug'].includes(e.class))
      assert.ok(e.reason.length > 10)
    }
  })

  it('main runs against given ports and fails on unexplained or stale differences', async () => {
    const a = await startMiniServer({ maxMessageBytes: 100_000 })
    const dir = tmpDir('smtpdiff')
    const none = path.join(dir, 'none.json')
    fs.writeFileSync(none, '[]')
    const out = new Sink()
    const scripts = ['--v3', String(a.port), '--quiet', '40', '--scripts', 'transaction,bdat']
    assert.equal(await main([...scripts, '--expected', none], out), 0)
    assert.match(out.text, /2 scripts; 0 explained, 0 unexplained, 0 stale/)
    const stale = path.join(dir, 'stale.json')
    fs.writeFileSync(stale, JSON.stringify([{ script: 'bdat', step: 1, class: 'intended', reason: 'x' }]))
    assert.equal(await main([...scripts, '--v4', String(a.port), '--expected', stale], new Sink()), 1)
    await a.drain(100)
  })

  it('writes a v3 instance with the shipped connection.ini, max bytes lowered', () => {
    const root = tmpDir('v3diff')
    const bin = path.join(root, 'Haraka', 'bin', 'haraka')
    fs.mkdirSync(path.join(root, 'Haraka', 'config'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'Haraka', 'config', 'connection.ini'),
      '[message]\ngreeting=x\n[max]\nbytes=26214400\n',
    )
    const ran: string[][] = []
    const dir = writeV3(path.join(root, 'work'), 32999, bin, { exec: (c, a) => void ran.push([c, ...a]) })
    const ini = fs.readFileSync(path.join(dir, 'config', 'connection.ini'), 'utf8')
    assert.match(ini, /greeting=x/)
    assert.match(ini, /^bytes=100000$/m)
    assert.match(fs.readFileSync(path.join(dir, 'config', 'plugins'), 'utf8'), /rcpt_to.in_host_list\nqueue_drain/)
    assert.equal(ran.length, 1)
  })
})

describe('conformance/smtp: text logger', () => {
  it('writes v3-format lines with ids, repeats ids per stack line, filters by level', () => {
    const lines: string[] = []
    const log = textLogger((l) => lines.push(l), { scope: 'boot' }, 'info')
    log.debug('hidden')
    log.info('up', { port: 25 })
    const c = log.child({ conn_id: 'C1' as never, origin: 'smtp' })
    c.error('bad', new Error('boom'))
    c.child({ txn_id: 'C1.1' as never }).notice('txn')
    assert.equal(c.isLevelEnabled('debug'), false)
    c.setLevel('data')
    c.data('d')
    c.protocol('p')
    c.debug('g')
    c.warn('w')
    c.crit('c')
    c.alert('a')
    c.emerg('e')
    const err = new Error('nostack')
    err.stack = undefined
    c.error('x', err)
    assert.equal(lines[0], '[INFO] [boot] [core] up port=25\n')
    assert.equal(lines[1], '[ERROR] [C1] [smtp] bad\n')
    assert.match(lines[2] as string, /^\[ERROR\] \[C1\] \[smtp\] Error: boom$/m)
    assert.ok(lines.every((l) => /^\[[A-Z]+\] \[(boot|C1|C1\.1)\] /.test(l)))
    assert.ok(lines.includes('[NOTICE] [C1.1] [smtp] txn\n'))
    assert.ok(lines.includes('[ERROR] [C1] [smtp] nostack\n'))
    const bare = textLogger((l) => lines.push(l), {})
    bare.info('no context')
    assert.equal(lines.at(-1), '[INFO] [-] [core] no context\n')
  })
})
