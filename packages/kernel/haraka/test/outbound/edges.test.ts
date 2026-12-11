import assert from 'node:assert/strict'
import net from 'node:net'
import { after, describe, it } from 'node:test'
import { createLogger, jsonSink, type ListenerName } from '#core'
import { bounded, closedPort } from '@haraka/testing'
import type { MxHost, QueueItem } from '#queue'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import {
  ConnectionPool,
  domainOf,
  envelopeAddress,
  SmtpClient,
  SmtpTransport,
  socketDialer,
} from '../../src/outbound/index.ts'
import { enqueue } from './support/harness.ts'

const log = createLogger({ sinks: [jsonSink(() => undefined)], level: 'debug' }, { scope: 'worker:0' })
const servers: net.Server[] = []
const sinks: Sink[] = []
after(async () => {
  for (const s of servers) s.close()
  await Promise.all(sinks.map((s) => s.close()))
})

async function rawPeer(onLine: (line: string) => string | null) {
  const server = net.createServer((socket) => {
    let buf = ''
    socket.write('220 raw\r\n')
    socket.on('data', (d) => {
      buf += d.toString()
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        const out = onLine(line)
        if (out === null) return void socket.destroy()
        if (out) socket.write(out)
      }
    })
    socket.on('error', () => undefined)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as net.AddressInfo).port
}

const timeouts = { greetingMs: 300, commandMs: 300, dataEndMs: 300 }
const target = (port: number, over = {}) => ({
  ip: '127.0.0.1',
  port,
  servername: 'mx.example.test',
  tls: { mode: 'starttls' as const, certStore: { name: 'x', lookup: async () => null } },
  connectTimeoutMs: 300,
  ...over,
})
const open = (port: number, mode: 'smtp' | 'lmtp' = 'smtp', over = {}) =>
  SmtpClient.connect(target(port, over), { helo: 'out.test', mode, timeouts }, socketDialer, log)

const body = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from('x\r\n'))
      c.close()
    },
  })

describe('SmtpClient edges', () => {
  it('refuses LHLO and a refused HELO', async () => {
    const s = await startSink({ mode: 'lmtp', ehloRefused: true })
    sinks.push(s)
    await assert.rejects(open(s.port, 'lmtp'), (e: Error & { stage?: string }) => e.stage === 'ehlo')
    const port = await rawPeer((line) => (line.startsWith('EHLO') ? '502 no\r\n' : '550 not you\r\n'))
    await assert.rejects(open(port), /ehlo: 550 not you/)
    const busy = await rawPeer(() => '421 busy\r\n')
    await assert.rejects(open(busy), /ehlo: 421 busy/)
  })

  it('RSET fails on a peer that drops the connection, and QUIT gives up on a silent peer', async () => {
    const port = await rawPeer((line) => (line.startsWith('EHLO') ? '250 hi\r\n' : line === 'RSET' ? null : ''))
    const c = await open(port)
    assert.equal(await c.reset(), false)
    assert.equal(await c.reset(), false)
    await c.quit()
    const silent = await rawPeer((line) => (line.startsWith('EHLO') ? '250 hi\r\n' : ''))
    const c2 = await open(silent)
    const t0 = Date.now()
    await c2.quit()
    assert.ok(Date.now() - t0 >= 250)
    await c2.quit()
  })

  it('sends an empty message when DATA is accepted after every RCPT failed (RFC 2920 §3.1)', async () => {
    const { promise: dot, resolve: gotDot } = Promise.withResolvers<void>()
    const port = await rawPeer((line) => {
      if (line.startsWith('EHLO')) return '250-hi\r\n250 PIPELINING\r\n'
      if (line.startsWith('MAIL')) return '250 ok\r\n'
      if (line.startsWith('RCPT')) return '550 no\r\n'
      if (line === 'DATA') return '354 go\r\n'
      if (line === '.') {
        gotDot()
        return '250 empty\r\n'
      }
      return ''
    })
    const c = await open(port)
    const r = await c.transaction(
      { from: 'a@src.test', mailParams: {}, rcpts: [{ address: 'b@x.test', params: {} }] },
      body(),
    )
    assert.equal(r.final, null)
    assert.equal(c.bodyUsed, false)
    await bounded(dot, 'the empty message')
    c.close('done')
  })

  it('settles a pending reply wait on close and on timeout (smtp_proxy quit on disconnect)', async () => {
    const port = await rawPeer((line) => {
      if (line.startsWith('EHLO')) return '250 hi\r\n'
      if (/^(MAIL|RCPT)/.test(line)) return '250 ok\r\n'
      if (line === 'DATA') return '354 go\r\n'
      return ''
    })
    const settle = (pending: Promise<unknown>): Promise<string> =>
      bounded(
        pending.then(
          () => 'resolved',
          (e: Error) => e.message,
        ),
        'the pending reply wait to settle',
      )
    const dataPending = async () => {
      const c = await open(port)
      await c.command({ verb: 'MAIL', from: { raw: 'a@src.test', utf8: false }, params: {} })
      await c.command({ verb: 'DATA' })
      return { c, pending: c.data(body()) }
    }
    const quit = await dataPending()
    await quit.c.quit()
    assert.equal(await settle(quit.pending), 'transaction: 451 timeout waiting for the transaction reply')
    const closed = await dataPending()
    closed.c.close('disconnect')
    assert.match(await settle(closed.pending), /connection lost during transaction/)
  })

  it('binds the source address and times out a connect', async () => {
    const s = await startSink()
    sinks.push(s)
    const c = await open(s.port, 'smtp', { localAddress: '127.0.0.1' })
    await c.quit()
    const listener = net.createServer()
    servers.push(listener)
    const refused = await closedPort()
    await assert.rejects(
      open(refused),
      new RegExp(`connect to mx\\.example\\.test\\[127\\.0\\.0\\.1\\]:${refused} failed: ECONNREFUSED`),
    )
    // 192.0.2.0/24 is TEST-NET-1: never routed, so the SYN goes unanswered (or fails at once on some hosts)
    await assert.rejects(open(25, 'smtp', { ip: '192.0.2.1', connectTimeoutMs: 50 }), /failed: E/)
    const ac = new AbortController()
    const pending = SmtpClient.connect(
      target(25, { ip: '192.0.2.1', connectTimeoutMs: 5000 }),
      { helo: 'h', mode: 'smtp', timeouts },
      socketDialer,
      log,
      ac.signal,
    )
    ac.abort(new Error('stop'))
    await assert.rejects(pending, /failed/)
    const done = new AbortController()
    done.abort(new Error('already'))
    await assert.rejects(
      SmtpClient.connect(target(s.port), { helo: 'h', mode: 'smtp', timeouts }, socketDialer, log, done.signal),
      /failed/,
    )
  })
})

describe('SmtpTransport edges', () => {
  it('reconnects when a pooled connection fails RSET', async () => {
    let conns = 0
    const port = await rawPeer((line) => {
      if (line.startsWith('EHLO')) {
        conns++
        return '250 hi\r\n'
      }
      if (/^(MAIL|RCPT)/.test(line)) return '250 ok\r\n'
      if (line === 'DATA') return '354 go\r\n'
      if (line === '.') return '250 queued\r\n'
      if (line === 'RSET') return null
      return ''
    })
    const pool = new ConnectionPool({ maxMessages: 10, idleMs: 1000, maxIdlePerKey: 1 })
    const t = new SmtpTransport({
      name: 'smtp',
      mode: 'smtp',
      helo: 'out.test',
      dns: zoneResolver({}),
      pool,
      timeouts: { ...timeouts, connectMs: 300 },
    })
    const store = memoryQueue()
    const host: MxHost = { exchange: '127.0.0.1', priority: 0, port, lmtp: false, fromDns: false, bindIp: '127.0.0.1' }
    for (let i = 0; i < 2; i++) {
      const [q] = await enqueue(store, { to: ['b@x.test'] })
      const r = await t.deliver(q as QueueItem, [host], null, await store.body((q as QueueItem).id), log)
      assert.equal(r.results[0]?.outcome, 'delivered')
    }
    assert.equal(conns, 2)
    const ac = new AbortController()
    ac.abort()
    const [q] = await enqueue(store, { to: ['b@x.test'] })
    const r = await t.deliver(q as QueueItem, [host], null, await store.body((q as QueueItem).id), log, ac.signal)
    assert.equal(r.results[0]?.outcome, 'deferred')
    await pool.close()
  })

  it('knows the domain of an address', () => {
    assert.equal(domainOf(envelopeAddress('a@B.test')), 'b.test')
    assert.equal(domainOf(envelopeAddress('')), '')
    assert.equal(typeof ('x' as ListenerName), 'string')
  })
})
