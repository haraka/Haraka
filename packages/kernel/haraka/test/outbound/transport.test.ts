import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { after, describe, it } from 'node:test'
import { createLogger, jsonSink, type Reply } from '#core'
import type { MxHost, QueueItem, TlsPolicy } from '#queue'
import { waitFor } from '@haraka/testing'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { type Sink, type SinkOptions, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import { ConnectionPool, type SmtpDeliveryResult, SmtpTransport, socketDialer } from '../../src/outbound/index.ts'
import { enqueue, type Mail } from './support/harness.ts'

const lines: string[] = []
const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'debug' }, { scope: 'worker:0' })
const zone: Zone = {
  'mx.example.test': { A: ['127.0.0.1'] },
  'backup.example.test': { A: ['127.0.0.1'] },
  'wrong.test': { A: ['127.0.0.1'] },
  'relay.test': { A: ['127.0.0.1'] },
  'v6only.test': { AAAA: ['::1'] },
  'gone.test': {},
  'flaky.test': { fail: { code: 'DNS_SERVFAIL' } },
}
const OPPORTUNISTIC: TlsPolicy = { mode: 'opportunistic', requireTls: false, source: 't', fallbackToCleartext: true }
const VERIFY: TlsPolicy = { mode: 'verify', requireTls: false, source: 't', fallbackToCleartext: false }
const mx = (exchange: string, extra: Partial<MxHost> = {}): MxHost => ({
  exchange,
  priority: 10,
  port: 25,
  lmtp: false,
  fromDns: true,
  ...extra,
})

const sinks: Sink[] = []
const servers: net.Server[] = []
after(async () => {
  await Promise.all(sinks.map((s) => s.close()))
  for (const s of servers) s.close()
})

async function sink(opts: SinkOptions = {}) {
  const s = await startSink(opts)
  sinks.push(s)
  return s
}

function transport(ports: Record<string, number>, over: Partial<ConstructorParameters<typeof SmtpTransport>[0]> = {}) {
  const pool = new ConnectionPool({ maxMessages: 10, idleMs: 2000, maxIdlePerKey: 2 })
  const t = new SmtpTransport({
    name: 'smtp',
    mode: 'smtp',
    helo: 'out.test',
    dns: zoneResolver(zone),
    pool,
    localMxOk: true,
    timeouts: { connectMs: 1000, greetingMs: 1000, commandMs: 1000, dataEndMs: 1000 },
    ca: [testCerts.ca],
    dialer: (target, handler, l, signal) =>
      socketDialer({ ...target, port: ports[target.servername] ?? target.port }, handler, l, signal),
    ...over,
  })
  return { t, pool }
}

async function item(
  mail: Partial<Mail> = {},
): Promise<{ item: QueueItem; body: () => Promise<ReadableStream<Uint8Array>> }> {
  const store = memoryQueue()
  const [it] = await enqueue(store, { to: ['b@example.test'], ...mail })
  const q = it as QueueItem
  return { item: q, body: () => store.body(q.id) }
}

async function send(
  ports: Record<string, number>,
  hosts: readonly MxHost[],
  policy: TlsPolicy | null = OPPORTUNISTIC,
  mail: Partial<Mail> = {},
  over = {},
): Promise<SmtpDeliveryResult> {
  const { t, pool } = transport(ports, over)
  const { item: q, body } = await item(mail)
  const r = await t.deliver(q, hosts, policy, await body(), log)
  await pool.close()
  return r
}

const outcomes = (r: SmtpDeliveryResult) =>
  r.results.map((x) => `${x.rcpt.address.address}:${x.outcome}:${x.reply.code}`)

/** A raw TCP peer that answers each line from a script; `null` closes the connection. */
async function rawPeer(onLine: (line: string, n: number) => string | null, greeting: string | null = '220 raw ready') {
  const server = net.createServer((socket) => {
    let n = 0
    let buf = ''
    if (greeting !== null) socket.write(`${greeting}\r\n`)
    socket.on('data', (d) => {
      buf += d.toString()
      let i = buf.indexOf('\n')
      while (i >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        const out = onLine(line, n++)
        if (out === null) {
          socket.destroy()
          return
        }
        if (out !== '') socket.write(out)
        i = buf.indexOf('\n')
      }
    })
    socket.on('error', () => undefined)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as net.AddressInfo).port
}

/**
 * A raw peer that speaks STARTTLS with the test certificate: `onLine` answers each line and is told whether it came
 * over TLS; `null` resets the TCP connection. `cleartextEhlos` counts the connections that got as far as EHLO.
 */
async function tlsPeer(onLine: (line: string, secure: boolean) => string | null, options: tls.TlsOptions = {}) {
  const peer = { port: 0, cleartextEhlos: 0 }
  const server = net.createServer((raw) => {
    raw.on('error', () => undefined)
    let out: net.Socket = raw
    let buf = ''
    const onData = (d: Buffer) => {
      buf += d.toString()
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        const secure = out !== raw
        if (!secure && /^EHLO/.test(line)) peer.cleartextEhlos++
        const reply = onLine(line, secure)
        if (reply === null) return raw.resetAndDestroy()
        out.write(reply)
        if (line === 'STARTTLS' && !secure) {
          raw.off('data', onData)
          const s = new tls.TLSSocket(raw, { isServer: true, key: testCerts.key, cert: testCerts.cert, ...options })
          s.on('error', () => undefined)
          s.on('data', onData)
          out = s
          return
        }
      }
    }
    raw.on('data', onData)
    raw.write('220 peer ready\r\n')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  peer.port = (server.address() as net.AddressInfo).port
  return peer
}

/** A peer that takes mail, in cleartext or after STARTTLS. */
const smtpScript = (line: string) =>
  /^EHLO/.test(line)
    ? '250-peer\r\n250 STARTTLS\r\n'
    : line === 'STARTTLS'
      ? '220 go ahead\r\n'
      : line === 'DATA'
        ? '354 go\r\n'
        : /^(MAIL|RCPT|\.$)/.test(line)
          ? '250 ok\r\n'
          : line === 'QUIT'
            ? '221 bye\r\n'
            : ''

describe('SmtpTransport against a v4-engine peer', () => {
  it('delivers with PIPELINING, MAIL/RCPT/DATA in one group', async () => {
    const s = await sink()
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], OPPORTUNISTIC, {
      to: ['b@example.test', 'c@example.test'],
      rcptParams: { NOTIFY: 'SUCCESS,FAILURE', ORCPT: 'rfc822;B@example.test' },
      dsn: { ret: 'HDRS', envid: 'E1' },
    })
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250', 'c@example.test:delivered:250'])
    assert.equal(r.report?.host, 'mx.example.test')
    assert.equal(r.report?.ip, '127.0.0.1')
    assert.equal(r.report?.mode, 'SMTP')
    assert.equal(r.report?.secured, false)
    assert.equal(r.peerDsn, true)
    assert.deepEqual(
      r.tlsAttempts.map((a) => a.result),
      ['cleartext'],
    )
    const cmds = s.commands.filter((c) => /RCPT|DATA/.test(c))
    assert.ok(
      cmds.every((c) => c.endsWith('[pipelined]')),
      cmds.join('\n'),
    )
    const [m] = s.messages
    assert.deepEqual(m?.rcptParams[0], { NOTIFY: 'SUCCESS,FAILURE', ORCPT: 'rfc822;B@example.test' })
    assert.deepEqual(m?.mailParams, { SIZE: String((await item()).item.size), RET: 'HDRS', ENVID: 'E1' })
  })

  it('sends one command at a time without PIPELINING', async () => {
    const s = await sink({ pipelining: false, dsn: false })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], null, {
      rcptParams: { NOTIFY: 'NEVER' },
    })
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.ok(s.commands.every((c) => !c.endsWith('[pipelined]')))
    assert.deepEqual(s.messages[0]?.rcptParams[0], {})
    assert.equal(r.peerDsn, false)
  })

  it('maps per-recipient replies: delivered, bounced, deferred', async () => {
    const s = await sink({
      onRcpt: (to) =>
        to.startsWith('bad')
          ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] }
          : to.startsWith('later')
            ? { code: 450, enhanced: '4.2.1', lines: ['mailbox busy'] }
            : undefined,
    })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], null, {
      to: ['ok@example.test', 'bad@example.test', 'later@example.test'],
    })
    assert.deepEqual(outcomes(r), [
      'ok@example.test:delivered:250',
      'bad@example.test:bounced:550',
      'later@example.test:deferred:450',
    ])
    assert.equal(r.results[1]?.reply.enhanced, '5.1.1')
    assert.deepEqual(
      r.report?.delivered.map((d) => d.address.address),
      ['ok@example.test'],
    )
  })

  it('GHSA-pp46-jj2r-3rqf: delivers to recipients accepted with 251 or 252 (RFC 5321 §4.2.1)', async () => {
    const s = await sink({
      onRcpt: (to) =>
        to.startsWith('fwd')
          ? { code: 251, enhanced: '2.1.5', lines: ['will forward'] }
          : to.startsWith('maybe')
            ? { code: 252, enhanced: '2.1.5', lines: ['cannot verify'] }
            : to.startsWith('bad')
              ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] }
              : undefined,
    })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], null, {
      to: ['ok@example.test', 'fwd@example.test', 'maybe@example.test', 'bad@example.test'],
    })
    assert.deepEqual(outcomes(r), [
      'ok@example.test:delivered:250',
      'fwd@example.test:delivered:250',
      'maybe@example.test:delivered:250',
      'bad@example.test:bounced:550',
    ])
    const lmtp = await sink({
      mode: 'lmtp',
      onRcpt: (to) => (to.startsWith('fwd') ? { code: 251, enhanced: '2.1.5', lines: ['will forward'] } : undefined),
      onLmtp: (_m, to) =>
        to.startsWith('fwd') ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] } : undefined,
    })
    const l = await send(
      { 'mx.example.test': lmtp.port },
      [mx('mx.example.test')],
      null,
      { to: ['fwd@example.test', 'ok@example.test'] },
      { mode: 'lmtp' },
    )
    assert.deepEqual(outcomes(l), ['fwd@example.test:bounced:550', 'ok@example.test:delivered:250'])
  })

  it('defers a recipient refused with 552 (RFC 5321 §4.5.3.1.10, v3 #3698)', async () => {
    const s = await sink({
      onRcpt: (to) =>
        to.startsWith('over') ? { code: 552, enhanced: '5.5.3', lines: ['too many recipients'] } : undefined,
    })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], null, {
      to: ['ok@example.test', 'over@example.test'],
    })
    assert.deepEqual(outcomes(r), ['ok@example.test:delivered:250', 'over@example.test:deferred:552'])
  })

  it('keeps the reply of a peer that answers 421 to MAIL or RCPT and closes (RFC 5321 §3.8)', async () => {
    for (const pipelining of [true, false]) {
      const rcpt421 = await sink({
        pipelining,
        onRcpt: () => ({ code: 421, enhanced: '4.7.28', lines: ['rate limited'] }),
      })
      const r = await send({ 'mx.example.test': rcpt421.port }, [mx('mx.example.test')])
      assert.deepEqual(outcomes(r), ['b@example.test:deferred:421'])
      assert.deepEqual(r.results[0]?.reply.lines, ['rate limited'])
    }
    const mail421 = await sink({ onMail: () => ({ code: 421, enhanced: '4.7.0', lines: ['closing'] }) })
    const r = await send({ 'mx.example.test': mail421.port }, [mx('mx.example.test')])
    assert.equal(r.results[0]?.reply.enhanced, '4.7.0')
  })

  it('a refused MAIL or end of data applies to every recipient', async () => {
    const mail451 = await sink({ onMail: () => ({ code: 451, enhanced: '4.3.0', lines: ['try later'] }) })
    assert.deepEqual(outcomes(await send({ 'mx.example.test': mail451.port }, [mx('mx.example.test')])), [
      'b@example.test:deferred:451',
    ])
    const mail550 = await sink({ onMail: () => ({ code: 550, enhanced: '5.7.1', lines: ['sender blocked'] }) })
    assert.deepEqual(outcomes(await send({ 'mx.example.test': mail550.port }, [mx('mx.example.test')])), [
      'b@example.test:bounced:550',
    ])
    const data552 = await sink({ onData: () => ({ code: 552, enhanced: '5.3.4', lines: ['too big'] }) })
    const r = await send({ 'mx.example.test': data552.port }, [mx('mx.example.test')])
    assert.deepEqual(outcomes(r), ['b@example.test:bounced:552'])
    assert.equal(r.report, null)
    const all550 = await sink({ onRcpt: () => ({ code: 550, enhanced: '5.1.1', lines: ['nobody'] }) })
    assert.deepEqual(outcomes(await send({ 'mx.example.test': all550.port }, [mx('mx.example.test')])), [
      'b@example.test:bounced:550',
    ])
  })

  it('bounces a message over the peer SIZE limit without sending it', async () => {
    const s = await sink({ maxSize: 10 })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')])
    assert.deepEqual(outcomes(r), ['b@example.test:bounced:554'])
    assert.equal(r.results[0]?.reply.enhanced, '5.3.4')
    assert.equal(s.commands.filter((c) => c.includes('MAIL')).length, 0)
  })

  it('falls back to HELO when EHLO is refused', async () => {
    const s = await sink({ ehloRefused: true })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')])
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.ok(s.commands.some((c) => c.includes('HELO out.test')))
  })

  it('delivers over LMTP with one reply per recipient (RFC 2033)', async () => {
    const s = await sink({
      mode: 'lmtp',
      onLmtp: (_m, to) => (to.startsWith('full') ? { code: 452, enhanced: '4.2.2', lines: ['over quota'] } : undefined),
    })
    const r = await send(
      { 'mx.example.test': s.port },
      [mx('mx.example.test')],
      null,
      { to: ['a@example.test', 'full@example.test'] },
      { mode: 'lmtp' },
    )
    assert.deepEqual(outcomes(r), ['a@example.test:delivered:250', 'full@example.test:deferred:452'])
    assert.equal(r.report?.mode, 'LMTP')
    assert.ok(s.commands.some((c) => c.includes('LHLO out.test')))
  })

  it('matches mixed RCPT and DATA-time 4xx/5xx/2xx LMTP replies to exact recipients (#3672)', async () => {
    const s = await sink({
      mode: 'lmtp',
      onRcpt: (to) =>
        to.startsWith('badrcpt') ? { code: 550, enhanced: '5.1.1', lines: ['rejected at rcpt'] } : undefined,
      onLmtp: (_m, to) =>
        to.startsWith('defer')
          ? { code: 450, enhanced: '4.2.1', lines: ['try later'] }
          : to.startsWith('bounce')
            ? { code: 552, enhanced: '5.2.2', lines: ['quota full'] }
            : { code: 250, enhanced: '2.0.0', lines: [`delivered ${to}`] },
    })
    const r = await send(
      { 'mx.example.test': s.port },
      [mx('mx.example.test')],
      null,
      { to: ['defer@example.test', 'badrcpt@example.test', 'bounce@example.test', 'ok@example.test'] },
      { mode: 'lmtp' },
    )
    assert.deepEqual(outcomes(r), [
      'defer@example.test:deferred:450',
      'badrcpt@example.test:bounced:550',
      'bounce@example.test:bounced:552',
      'ok@example.test:delivered:250',
    ])
    assert.equal(r.report?.response.code, 250)
    assert.match(r.report?.response.lines[0] ?? '', /delivered ok@example.test/)
    assert.deepEqual(
      r.report?.delivered.map((d) => d.address.address),
      ['ok@example.test'],
    )
  })

  it('does not re-deliver already-accepted LMTP recipients on drop, oversized reply or timeout (#3673)', async () => {
    // Drop after 250 for rcpt 1 (out of 2)
    const dropServer = net.createServer((socket) => {
      let buf = ''
      let dataMode = false
      socket.write('220 lmtp.test ready\r\n')
      socket.on('data', (d) => {
        buf += d.toString('latin1')
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (dataMode) {
            if (line === '.') {
              dataMode = false
              socket.write('250 2.0.0 a delivered\r\n')
              socket.destroy()
              return
            }
            continue
          }
          if (line.startsWith('LHLO')) socket.write('250-lmtp.test\r\n250 ENHANCEDSTATUSCODES\r\n')
          else if (line.startsWith('MAIL') || line.startsWith('RCPT')) socket.write('250 2.0.0 ok\r\n')
          else if (line === 'DATA') {
            dataMode = true
            socket.write('354 go\r\n')
          }
        }
      })
    })
    servers.push(dropServer)
    await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve))
    const realDropPort = (dropServer.address() as net.AddressInfo).port

    const { t: tDrop, pool: pDrop } = transport({ 'mx.example.test': realDropPort }, { mode: 'lmtp' })
    const qDrop = await item({ to: ['a@example.test', 'b@example.test'] })
    const rDrop = await tDrop.deliver(
      qDrop.item,
      [mx('mx.example.test', { lmtp: true })],
      null,
      await qDrop.body(),
      log,
    )
    assert.deepEqual(outcomes(rDrop), ['a@example.test:delivered:250', 'b@example.test:deferred:451'])
    assert.equal(pDrop.idle, 0)
    await pDrop.close()

    // Timeout after 250 for rcpt 1 (peer hangs before rcpt 2 reply)
    const hangServer = net.createServer((socket) => {
      let buf = ''
      let dataMode = false
      socket.write('220 lmtp.test ready\r\n')
      socket.on('data', (d) => {
        buf += d.toString('latin1')
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (dataMode) {
            if (line === '.') {
              dataMode = false
              socket.write('250 2.0.0 a delivered\r\n')
            }
            continue
          }
          if (line.startsWith('LHLO')) socket.write('250-lmtp.test\r\n250 ENHANCEDSTATUSCODES\r\n')
          else if (line.startsWith('MAIL') || line.startsWith('RCPT')) socket.write('250 2.0.0 ok\r\n')
          else if (line === 'DATA') {
            dataMode = true
            socket.write('354 go\r\n')
          }
        }
      })
    })
    servers.push(hangServer)
    await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', resolve))
    const hangPort = (hangServer.address() as net.AddressInfo).port

    const { t: tHang, pool: pHang } = transport(
      { 'mx.example.test': hangPort },
      { mode: 'lmtp', timeouts: { connectMs: 1000, greetingMs: 1000, commandMs: 1000, dataEndMs: 150 } },
    )
    const qHang = await item({ to: ['a@example.test', 'b@example.test'] })
    const rHang = await tHang.deliver(
      qHang.item,
      [mx('mx.example.test', { lmtp: true })],
      null,
      await qHang.body(),
      log,
    )
    assert.deepEqual(outcomes(rHang), ['a@example.test:delivered:250', 'b@example.test:deferred:451'])
    assert.equal(pHang.idle, 0)
    await pHang.close()

    // Oversized reply on rcpt 2 after 250 for rcpt 1
    const overServer = net.createServer((socket) => {
      let buf = ''
      let dataMode = false
      socket.write('220 lmtp.test ready\r\n')
      socket.on('data', (d) => {
        buf += d.toString('latin1')
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (dataMode) {
            if (line === '.') {
              dataMode = false
              socket.write('250 2.0.0 a delivered\r\n')
              socket.write(`250-${'x'.repeat(2000)}\r\n`.repeat(35))
              return
            }
            continue
          }
          if (line.startsWith('LHLO')) socket.write('250-lmtp.test\r\n250 ENHANCEDSTATUSCODES\r\n')
          else if (line.startsWith('MAIL') || line.startsWith('RCPT')) socket.write('250 2.0.0 ok\r\n')
          else if (line === 'DATA') {
            dataMode = true
            socket.write('354 go\r\n')
          }
        }
      })
    })
    servers.push(overServer)
    await new Promise<void>((resolve) => overServer.listen(0, '127.0.0.1', resolve))
    const overPort = (overServer.address() as net.AddressInfo).port
    const { t: tOver, pool: pOver } = transport({ 'mx.example.test': overPort }, { mode: 'lmtp' })
    const qOver = await item({ to: ['a@example.test', 'b@example.test'] })
    const rOver = await tOver.deliver(
      qOver.item,
      [mx('mx.example.test', { lmtp: true })],
      null,
      await qOver.body(),
      log,
    )
    assert.deepEqual(outcomes(rOver), ['a@example.test:delivered:250', 'b@example.test:deferred:451'])
    assert.equal(pOver.idle, 0)
    await pOver.close()
  })

  it('negotiates lowercase EHLO AUTH login and bounds unexpected 334 challenges (#3667, #3665)', async () => {
    const seen: string[] = []
    let inData = false
    const loginPort = await rawPeer((line) => {
      seen.push(line)
      if (inData) {
        if (line === '.') {
          inData = false
          return '250 queued\r\n'
        }
        return ''
      }
      if (line.startsWith('EHLO')) return '250-mx.example.test\r\n250 auth login\r\n'
      if (line === 'AUTH LOGIN') return '334 VXNlcm5hbWU6\r\n'
      if (line === Buffer.from('u').toString('base64')) return '334 UGFzc3dvcmQ6\r\n'
      if (line === Buffer.from('p').toString('base64')) return '235 ok\r\n'
      if (line.startsWith('MAIL') || line.startsWith('RCPT')) return '250 ok\r\n'
      if (line === 'DATA') {
        inData = true
        return '354 go\r\n'
      }
      if (line === 'QUIT') return '221 bye\r\n'
      return null
    })
    const rLogin = await send(
      { 'mx.example.test': loginPort },
      [mx('mx.example.test', { auth: { user: 'u', pass: 'p' } })],
      null,
    )
    assert.deepEqual(outcomes(rLogin), ['b@example.test:delivered:250'])
    assert.ok(seen.includes('AUTH LOGIN'))

    // Upstream sends endless 334 after AUTH LOGIN
    const loopPort = await rawPeer((line) => {
      if (line.startsWith('EHLO')) return '250-mx.example.test\r\n250 AUTH LOGIN\r\n'
      return '334 bW9yZQ==\r\n'
    })
    const rLoop = await send(
      { 'mx.example.test': loopPort },
      [mx('mx.example.test', { auth: { user: 'u', pass: 'p' } })],
      null,
    )
    assert.deepEqual(outcomes(rLoop), ['b@example.test:deferred:451'])
  })
})

describe('SmtpTransport: hosts and failures', () => {
  it('moves to the next MX when one refuses the connection', async () => {
    const s = await sink()
    const closed = await rawPeer(() => null)
    servers.at(-1)?.close()
    const r = await send({ 'mx.example.test': closed, 'backup.example.test': s.port }, [
      mx('mx.example.test'),
      mx('backup.example.test', { priority: 20 }),
    ])
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.equal(r.report?.host, 'backup.example.test')
  })

  it('defers when every host fails temporarily and bounces when every one refuses for good', async () => {
    const busy = await sink({ greeting: { code: 421, lines: ['busy'] } })
    const r = await send({ 'mx.example.test': busy.port }, [mx('mx.example.test')])
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:421'])
    const no = await sink({ greeting: { code: 554, lines: ['no service'] } })
    assert.deepEqual(outcomes(await send({ 'mx.example.test': no.port }, [mx('mx.example.test')])), [
      'b@example.test:bounced:554',
    ])
    const mixed = await send({ 'mx.example.test': no.port, 'backup.example.test': busy.port }, [
      mx('mx.example.test'),
      mx('backup.example.test'),
    ])
    assert.deepEqual(outcomes(mixed), ['b@example.test:deferred:421'])
    // the host whose reply it is: shaping automation trusts a provider's reply only from the provider's hosts
    assert.deepEqual(
      [r, mixed].map((x) => (x.results[0] as { host?: string }).host),
      ['mx.example.test', 'backup.example.test'],
    )
    assert.equal((await send({}, [mx('gone.test')])).results[0]?.host, undefined)
  })

  it('handles MX hosts without usable addresses', async () => {
    const r = await send({}, [mx('gone.test')])
    assert.deepEqual(outcomes(r), ['b@example.test:bounced:550'])
    assert.equal(r.results[0]?.reply.enhanced, '5.4.4')
    const flaky = await send({}, [mx('flaky.test')])
    assert.deepEqual(outcomes(flaky), ['b@example.test:deferred:451'])
    assert.equal(flaky.results[0]?.reply.enhanced, '4.4.3')
    const local = await send({}, [mx('mx.example.test')], null, {}, { localMxOk: false })
    assert.equal(local.results[0]?.reply.enhanced, '5.4.6')
    assert.deepEqual(outcomes(await send({}, [])), ['b@example.test:deferred:451'])
  })

  it('stops after mx_address_limit hosts and addresses: the recipient domain cannot make it try thousands', async () => {
    const s = await sink()
    const closed = await rawPeer(() => null)
    servers.at(-1)?.close()
    const many = Array.from({ length: 30 }, () => mx('mx.example.test'))
    const hosts = [...many, mx('backup.example.test', { priority: 20 })]
    const ports = { 'mx.example.test': closed, 'backup.example.test': s.port }
    let dialled = 0
    const counting = {
      dialer: ((target, handler, l, signal) => {
        dialled++
        return socketDialer(
          { ...target, port: ports[target.servername as keyof typeof ports] ?? target.port },
          handler,
          l,
          signal,
        )
      }) as ConstructorParameters<typeof SmtpTransport>[0]['dialer'],
    }
    const capped = await send(ports, hosts, null, {}, { mxAddressLimit: 3, ...counting })
    assert.equal(capped.results[0]?.outcome, 'deferred')
    assert.equal(dialled, 3)
    assert.ok(lines.some((l) => l.includes('stop after 3 MX hosts and 3 addresses (mx_address_limit 3)')))
    dialled = 0
    const unlimited = await send(ports, hosts, null, {}, counting)
    assert.deepEqual(outcomes(unlimited), ['b@example.test:delivered:250'])
    assert.equal(dialled, 31)
  })

  describe('when this host is one of the MXs (RFC 5321 §5.1, v3 #3700)', () => {
    const selfZone: Zone = {
      ...zone,
      'primary.self.test': { A: ['192.0.2.10'] },
      'backup.self.test': { A: ['192.0.2.20'] },
      'backup2.self.test': { A: ['192.0.2.21'] },
      'backup3.self.test': { A: ['192.0.2.30'] },
    }
    const hosts = [
      mx('primary.self.test'),
      mx('backup.self.test', { priority: 20 }),
      mx('backup2.self.test', { priority: 20 }),
      mx('backup3.self.test', { priority: 30 }),
    ]
    const tried = async (self: string, over = {}) => {
      const s = await sink()
      const closed = await rawPeer(() => null)
      servers.at(-1)?.close()
      const dialled: string[] = []
      const r = await send(
        {},
        hosts,
        null,
        {},
        {
          dns: zoneResolver(selfZone),
          localMxOk: false,
          isSelf: (ip: string) => ip === self,
          dialer: ((target, handler, l, signal) => {
            dialled.push(target.servername)
            const port = target.servername === 'primary.self.test' ? closed : s.port
            return socketDialer({ ...target, ip: '127.0.0.1', port }, handler, l, signal)
          }) as ConstructorParameters<typeof SmtpTransport>[0]['dialer'],
          ...over,
        },
      )
      return { r, dialled }
    }

    it('tries only the MX hosts preferred over itself', async () => {
      const { r, dialled } = await tried('192.0.2.20')
      assert.deepEqual(dialled, ['primary.self.test'])
      assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    })

    it('tries none and bounces when it is the most preferred MX', async () => {
      const { r, dialled } = await tried('192.0.2.10')
      assert.deepEqual(dialled, [])
      assert.deepEqual(outcomes(r), ['b@example.test:bounced:550'])
      assert.equal(r.results[0]?.reply.enhanced, '5.4.6')
    })

    it('local_mx_ok keeps every MX', async () => {
      const { r, dialled } = await tried('192.0.2.20', { localMxOk: true })
      assert.equal(dialled[0], 'primary.self.test')
      assert.equal(dialled.length, 2)
      assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    })

    it('GHSA-gv98-v566-q8jf: an MX whose only AAAA maps a loopback IPv4 is this host', async () => {
      const mapped: Zone = {
        ...zone,
        'dotted.test': { AAAA: ['::ffff:127.0.0.1'] },
        'hex.test': { AAAA: ['::ffff:7f00:1'] },
      }
      for (const host of ['dotted.test', 'hex.test']) {
        const dialled: string[] = []
        const r = await send(
          {},
          [mx(host)],
          null,
          {},
          {
            dns: zoneResolver(mapped),
            localMxOk: false,
            dialer: ((target, handler, l, signal) => {
              dialled.push(target.ip)
              return socketDialer(target, handler, l, signal)
            }) as ConstructorParameters<typeof SmtpTransport>[0]['dialer'],
          },
        )
        assert.deepEqual(dialled, [], host)
        assert.equal(r.results[0]?.reply.enhanced, '5.4.6', host)
      }
    })
  })

  it('reaches an IPv6-only MX', async () => {
    const s = await sink({ host: '::1' })
    const r = await send({ 'v6only.test': s.port }, [mx('v6only.test')], null, {}, { preference: 'prefer-ipv6' })
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.equal(r.report?.ip, '::1')
  })

  it('times out a silent peer and defers', async () => {
    const port = await rawPeer(() => '', null)
    const r = await send(
      { 'mx.example.test': port },
      [mx('mx.example.test')],
      null,
      {},
      {
        timeouts: { connectMs: 500, greetingMs: 200, commandMs: 200, dataEndMs: 200 },
      },
    )
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    assert.equal(r.results[0]?.reply.enhanced, '4.4.2')
  })

  it('does not try another MX after the body was sent, and reports a lost connection', async () => {
    const port = await rawPeer((line) => {
      if (/^EHLO/.test(line)) return '250-raw\r\n250 PIPELINING\r\n'
      if (/^(MAIL|RCPT)/.test(line)) return '250 ok\r\n'
      if (line === 'DATA') return '354 go\r\n'
      return null
    })
    const s = await sink()
    const r = await send({ 'mx.example.test': port, 'backup.example.test': s.port }, [
      mx('mx.example.test'),
      mx('backup.example.test'),
    ])
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    assert.match(r.results[0]?.reply.lines[0] as string, /connection lost/)
    assert.equal(s.messages.length, 0)
  })

  it('tries the next MX after a reply it cannot parse (v3 #3697)', async () => {
    const ssh = await rawPeer(() => '', 'SSH-2.0-OpenSSH_9.6')
    const s = await sink()
    const r = await send({ 'mx.example.test': ssh, 'backup.example.test': s.port }, [
      mx('mx.example.test'),
      mx('backup.example.test', { priority: 20 }),
    ])
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
  })

  it('delivers to a peer whose replies carry no text (RFC 5321 §4.2, v3 #3697)', async () => {
    const port = await rawPeer((line) => {
      if (line === '.' || /^(EHLO|MAIL|RCPT)/.test(line)) return '250\r\n'
      if (line === 'DATA') return '354\r\n'
      if (line === 'QUIT') return '221\r\n'
      return ''
    }, '220')
    const r = await send({ 'mx.example.test': port }, [mx('mx.example.test')])
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
  })

  it('treats a garbled reply as a protocol error', async () => {
    const port = await rawPeer(() => 'garbage\r\n')
    const r = await send({ 'mx.example.test': port }, [mx('mx.example.test')])
    assert.equal(r.results[0]?.reply.enhanced, '4.5.0')
  })

  it('authenticates to a relay with PLAIN or LOGIN, and defers on bad credentials', async () => {
    const s = await sink({ auth: { user: 'u', pass: 'p' }, tls: { key: testCerts.key, cert: testCerts.cert } })
    const r = await send({ 'relay.test': s.port }, [
      mx('relay.test', { fromDns: false, auth: { user: 'u', pass: 'p' } }),
    ])
    assert.equal(r.report?.authenticated, true)
    assert.equal(s.messages[0]?.authUser, 'u')
    assert.equal(s.messages[0]?.tls, true)
    const bad = await send({ 'relay.test': s.port }, [mx('relay.test', { auth: { user: 'u', pass: 'x' } })])
    assert.deepEqual(outcomes(bad), ['b@example.test:deferred:535'])
    const port = await rawPeer((line, n) => {
      if (/^EHLO/.test(line)) return '250-raw\r\n250 AUTH LOGIN\r\n'
      if (line === 'AUTH LOGIN') return '334 VXNlcm5hbWU6\r\n'
      if (n === 2) return line === 'dQ==' ? '334 UGFzc3dvcmQ6\r\n' : '535 no\r\n'
      if (n === 3) return line === 'cA==' ? '235 ok\r\n' : '535 no\r\n'
      if (/^(MAIL|RCPT)/.test(line)) return '250 ok\r\n'
      if (line === 'DATA') return '354 go\r\n'
      if (line === '.') return '250 queued\r\n'
      if (line === 'QUIT') return '221 bye\r\n'
      if (line === 'RSET') return '250 ok\r\n'
      return ''
    })
    const login = await send({ 'relay.test': port }, [mx('relay.test', { auth: { user: 'u', pass: 'p' } })], {
      ...OPPORTUNISTIC,
      mode: 'none',
    })
    assert.deepEqual(outcomes(login), ['b@example.test:delivered:250'])
  })

  // v3 #3679: AUTH credentials only on an encrypted session, unless tls=none
  it('sends no credentials in cleartext unless the policy is none', async () => {
    const s = await sink({ auth: { user: 'u', pass: 'p' } })
    const relay = [mx('relay.test', { fromDns: false, auth: { user: 'u', pass: 'p' } })]
    const r = await send({ 'relay.test': s.port }, relay)
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    assert.ok(!s.commands.some((c) => / AUTH /.test(c)), 'no AUTH command reached the peer')
    const plain = await send({ 'relay.test': s.port }, relay, { ...OPPORTUNISTIC, mode: 'none' })
    assert.deepEqual(outcomes(plain), ['b@example.test:delivered:250'])
    assert.equal(s.messages[0]?.authUser, 'u')
  })
})

describe('SmtpTransport: TLS policy per connection (06 M9)', () => {
  const tls = { key: testCerts.key, cert: testCerts.cert }

  it('upgrades with STARTTLS and verifies the MX name', async () => {
    const s = await sink({ tls })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], VERIFY)
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.equal(r.report?.secured, true)
    assert.equal(s.messages[0]?.tls, true)
    assert.equal(r.tlsAttempts[0]?.result, 'success')
    assert.match(r.tlsAttempts[0]?.version as string, /TLSv1\.[23]/)
    assert.equal(r.report?.tls?.result, 'success')
  })

  it('refuses a certificate for another name under verify', async () => {
    const s = await sink({ tls })
    const r = await send({ 'wrong.test': s.port }, [mx('wrong.test')], VERIFY)
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    assert.equal(r.results[0]?.reply.enhanced, '4.7.10')
    assert.equal(r.tlsAttempts[0]?.failure, 'certificate-not-trusted')
    assert.equal(s.messages.length, 0)
  })

  it('delivers over an untrusted certificate when opportunistic, recording the failure', async () => {
    const s = await sink({ tls: { key: testCerts.selfKey, cert: testCerts.selfCert } })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    // opportunistic TLS does not check the certificate, so the session counts as a success
    assert.deepEqual([r.tlsAttempts[0]?.result, r.tlsAttempts[0]?.failure], ['success', undefined])
    const testing = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], {
      ...OPPORTUNISTIC,
      mode: 'mta-sts',
      mtaSts: { id: 'x', mode: 'testing', mx: ['mx.example.test'], maxAge: 60 },
    })
    assert.deepEqual(outcomes(testing), ['b@example.test:delivered:250'])
    assert.equal(testing.tlsAttempts[0]?.failure, 'certificate-not-trusted')
    assert.equal(s.messages[0]?.tls, true)
  })

  it('fails verify when the peer offers no STARTTLS', async () => {
    const s = await sink()
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], VERIFY)
    assert.equal(r.results[0]?.reply.enhanced, '4.7.10')
    assert.equal(r.tlsAttempts[0]?.failure, 'starttls-not-supported')
  })

  it('retries in cleartext after a failed handshake when the policy allows it', async () => {
    const s = await sink({ brokenTls: true })
    const r = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.deepEqual(
      r.tlsAttempts.map((a) => `${a.result}:${a.failure ?? ''}`),
      ['failure:validation-failure', 'cleartext:'],
    )
    assert.equal(s.messages[0]?.tls, false)
    const strict = await send({ 'mx.example.test': s.port }, [mx('mx.example.test')], { ...VERIFY, mode: 'mta-sts' })
    assert.equal(strict.results[0]?.reply.enhanced, '4.7.10')
  })

  it('a refused STARTTLS counts as starttls-not-supported', async () => {
    const port = await rawPeer((line) => {
      if (/^EHLO/.test(line)) return '250-raw\r\n250 STARTTLS\r\n'
      if (line === 'STARTTLS') return '454 TLS not available\r\n'
      return '250 ok\r\n'
    })
    const r = await send({ 'mx.example.test': port }, [mx('mx.example.test')], VERIFY)
    assert.equal(r.tlsAttempts[0]?.failure, 'starttls-not-supported')
  })

  it('sends REQUIRETLS only to a hop that offers it (RFC 8689)', async () => {
    const yes = await sink({ tls, requireTls: true })
    const policy: TlsPolicy = { ...VERIFY, requireTls: true }
    const r = await send({ 'mx.example.test': yes.port }, [mx('mx.example.test')], policy, {
      mailParams: { REQUIRETLS: true },
    })
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.equal(yes.messages[0]?.mailParams.REQUIRETLS, true)
    const no = await sink({ tls })
    const r2 = await send({ 'mx.example.test': no.port }, [mx('mx.example.test')], policy, {
      mailParams: { REQUIRETLS: true },
    })
    assert.deepEqual(outcomes(r2), ['b@example.test:bounced:550'])
    assert.equal(r2.results[0]?.reply.enhanced, '5.7.30')
  })
})

describe('SmtpTransport: cleartext retry only when STARTTLS itself fails (GHSA-9v5r-h9fv-hh4j)', () => {
  const attempts = (r: SmtpDeliveryResult) => r.tlsAttempts.map((a) => `${a.result}:${a.failure ?? ''}`)

  it('retries in cleartext when TLS 1.3 rejects the session after the handshake (no client certificate)', async () => {
    const peer = await tlsPeer(smtpScript, { requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' })
    const seen = lines.length
    const r = await send({ 'mx.example.test': peer.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(r), ['b@example.test:delivered:250'])
    assert.deepEqual(attempts(r), ['failure:validation-failure', 'cleartext:'])
    assert.equal(peer.cleartextEhlos, 2)
    assert.ok(
      lines.slice(seen).some((l) => l.includes('TLS TLSv1.3')),
      'the first session got past secureConnect',
    )
  })

  it('does not retry in cleartext after a reset before STARTTLS', async () => {
    const atEhlo = await tlsPeer((line) => (/^EHLO/.test(line) ? null : smtpScript(line)))
    const lostAtEhlo = await send({ 'mx.example.test': atEhlo.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(lostAtEhlo), ['b@example.test:deferred:451'])
    assert.deepEqual([attempts(lostAtEhlo), atEhlo.cleartextEhlos], [[], 1])

    // a peer that resets right after its EHLO reply: the reset reaches the client while it waits for the 220
    const atStarttls = await tlsPeer((line) => (line === 'STARTTLS' ? null : smtpScript(line)))
    const r = await send({ 'mx.example.test': atStarttls.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    assert.deepEqual([attempts(r), atStarttls.cleartextEhlos], [[], 1])
  })

  it('does not retry in cleartext after a reset on an established TLS session', async () => {
    let inData = false
    const peer = await tlsPeer((line, secure) => {
      if (inData) return null
      if (secure && line === 'DATA') inData = true
      return smtpScript(line)
    })
    const r = await send({ 'mx.example.test': peer.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(r), ['b@example.test:deferred:451'])
    assert.deepEqual([attempts(r), peer.cleartextEhlos], [['success:'], 1])

    const atMail = await tlsPeer((line, secure) => (secure && /^MAIL/.test(line) ? null : smtpScript(line)))
    const lost = await send({ 'mx.example.test': atMail.port }, [mx('mx.example.test')], OPPORTUNISTIC)
    assert.deepEqual(outcomes(lost), ['b@example.test:deferred:451'])
    assert.deepEqual([attempts(lost), atMail.cleartextEhlos], [['success:'], 1])
  })
})

describe('SmtpTransport: connection reuse (RSET, 06 M8)', () => {
  it('reuses one connection for consecutive messages and closes it after maxMessages', async () => {
    const s = await sink()
    const { t, pool } = transport({ 'mx.example.test': s.port })
    for (let i = 0; i < 3; i++) {
      const { item: q, body } = await item()
      const r = await t.deliver(q, [mx('mx.example.test')], null, await body(), log)
      assert.equal(r.results[0]?.outcome, 'delivered')
    }
    assert.equal(s.connections(), 1)
    assert.equal(pool.reused, 2)
    assert.equal(s.commands.filter((c) => c.endsWith('RSET')).length, 2)
    await pool.close()
    assert.equal(pool.idle, 0)

    const s2 = await sink()
    const small = new ConnectionPool({ maxMessages: 1, idleMs: 2000, maxIdlePerKey: 2 })
    const { t: t2 } = transport({ 'mx.example.test': s2.port }, { pool: small })
    for (let i = 0; i < 2; i++) {
      const { item: q, body } = await item()
      await t2.deliver(q, [mx('mx.example.test')], null, await body(), log)
    }
    assert.equal(s2.connections(), 2)
    await small.close()
  })

  it('does not reuse a cleartext connection for a message that needs TLS', async () => {
    const s = await sink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    const { t, pool } = transport({ 'mx.example.test': s.port })
    const a = await item()
    await t.deliver(a.item, [mx('mx.example.test')], { ...OPPORTUNISTIC, mode: 'none' }, await a.body(), log)
    const b = await item()
    const r = await t.deliver(b.item, [mx('mx.example.test')], VERIFY, await b.body(), log)
    assert.equal(r.report?.secured, true)
    assert.equal(s.connections(), 2)
    await pool.close()
  })

  it('closes idle connections after idleMs', async () => {
    const s = await sink()
    const pool = new ConnectionPool({ maxMessages: 10, idleMs: 50, maxIdlePerKey: 1 })
    const { t } = transport({ 'mx.example.test': s.port }, { pool })
    const a = await item()
    await t.deliver(a.item, [mx('mx.example.test')], null, await a.body(), log)
    assert.equal(pool.idle, 1)
    await waitFor(() => pool.idle === 0 && s.commands.some((c) => c.endsWith('QUIT')), 'the idle connection to QUIT')
  })

  it('skips DNS lookup when reusing a warm pooled connection, and enforces localMxOk', async () => {
    const s = await sink()
    const baseDns = zoneResolver(zone)
    let lookups = 0
    const countingDns = {
      ...baseDns,
      resolve<K extends Parameters<typeof baseDns.resolve>[1]>(
        name: string,
        type: K,
        signal?: Parameters<typeof baseDns.resolve>[2],
      ) {
        lookups++
        return baseDns.resolve(name, type, signal)
      },
    }
    const { t, pool } = transport({ 'mx.example.test': s.port }, { dns: countingDns })
    const a = await item()
    assert.equal(
      (await t.deliver(a.item, [mx('mx.example.test')], null, await a.body(), log)).results[0]?.outcome,
      'delivered',
    )
    const afterFirst = lookups
    const b = await item()
    assert.equal(
      (await t.deliver(b.item, [mx('mx.example.test')], null, await b.body(), log)).results[0]?.outcome,
      'delivered',
    )
    assert.equal(lookups, afterFirst, 'second delivery reused pooled connection without calling DNS')
    // A transport with localMxOk=false must not reuse a loopback-connected pooled client for a DNS MX.
    const strict = new SmtpTransport({
      name: 'smtp',
      mode: 'smtp',
      helo: 'out.test',
      dns: countingDns,
      pool,
      localMxOk: false,
      timeouts: { connectMs: 1000, greetingMs: 1000, commandMs: 1000, dataEndMs: 1000 },
      ca: [testCerts.ca],
      dialer: (target, handler, l, signal) => socketDialer({ ...target, port: s.port }, handler, l, signal),
    })
    const c = await item()
    const refused = await strict.deliver(c.item, [mx('mx.example.test')], null, await c.body(), log)
    assert.equal(refused.results[0]?.outcome, 'bounced')
    assert.equal(refused.results[0]?.reply.enhanced, '5.4.6')
    await pool.close()
  })

  it('recovers when a pooled connection drops mid-transaction', async () => {
    let calls = 0
    let inData = false
    const port = await rawPeer((line) => {
      if (inData) {
        if (line === '.') {
          inData = false
          return '250 queued\r\n'
        }
        return ''
      }
      if (line.startsWith('EHLO')) return '250-raw\r\n250 PIPELINING\r\n'
      if (line.startsWith('RSET')) return '250 OK\r\n'
      if (line.startsWith('MAIL')) {
        calls++
        return calls === 2 ? null : '250 OK\r\n'
      }
      if (line.startsWith('RCPT')) return '250 OK\r\n'
      if (line === 'DATA') {
        inData = true
        return '354 go\r\n'
      }
      if (line === 'QUIT') return '221 bye\r\n'
      return '250 OK\r\n'
    })
    const { t, pool } = transport({ 'mx.example.test': port })
    const a = await item()
    assert.equal(
      (await t.deliver(a.item, [mx('mx.example.test')], null, await a.body(), log)).results[0]?.outcome,
      'delivered',
    )
    // Second message gets pooled conn -> drops on MAIL -> falls back to dialing fresh conn -> succeeds
    const b = await item()
    assert.equal(
      (await t.deliver(b.item, [mx('mx.example.test')], null, await b.body(), log)).results[0]?.outcome,
      'delivered',
    )
    await pool.close()
  })
})

describe('log lines carry ids', () => {
  it('every transport line has a connection id or scope', () => {
    for (const l of lines) {
      const rec = JSON.parse(l) as { conn_id?: string; scope?: string; queue_id?: string }
      assert.ok(rec.conn_id || rec.scope || rec.queue_id, l)
    }
    const reply: Reply = { code: 250, lines: [] }
    assert.ok(reply)
  })
})
