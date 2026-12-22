import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { getEventListeners } from 'node:events'
import net from 'node:net'
import tls from 'node:tls'
import v8 from 'node:v8'
import vm from 'node:vm'
import { describe, it, mock } from 'node:test'
import type { CertStore, SessionId } from '#core'
import { closedPort, waitFor } from '@haraka/testing'
import { assertLogIds, LogCapture, writerSource } from '../../../../../tools/log-ids/index.ts'
import { textLogger } from '../../../../../conformance/smtp/log.ts'
import {
  addressKey,
  ContextCache,
  createWireDriver,
  type DriverConnection,
  type ListenerSpec,
  listenOptions,
  normaliseIp,
  offersPqKeyExchange,
  type ProtocolHandler,
} from '../../src/wire/index.ts'
import { SocketConnection } from '../../src/wire/socket-driver.ts'
import {
  captureLog,
  cert,
  certStore,
  Client,
  driverOptions,
  drainedAfter,
  key,
  type LineEvent,
  LineEngine,
  tick,
} from './support.ts'

type Conn = DriverConnection<string>

/** Collects what a diagnostics channel publishes until `stop()`. */
const channel = <T>(name: string) => {
  const seen: T[] = []
  const fn = (m: unknown) => void seen.push(m as T)
  diagnostics_channel.subscribe(name, fn)
  return { seen, stop: () => diagnostics_channel.unsubscribe(name, fn) }
}

const reason = (conn: Conn | undefined) => (conn?.signal.reason as { code?: string } | undefined)?.code

interface Recorder {
  events: LineEvent[]
  conns: Conn[]
  closed: (Error | undefined)[]
}

function lineHandler(
  overrides: Partial<ProtocolHandler<string, LineEvent>> = {},
): ProtocolHandler<string, LineEvent> & Recorder {
  const rec: Recorder = { events: [], conns: [], closed: [] }
  return {
    ...rec,
    createEngine: () => new LineEngine(),
    onOpen: (conn) => {
      rec.conns.push(conn)
      conn.submit('HELLO')
    },
    onEvent: (ev, conn) => {
      rec.events.push(ev)
      if ('line' in ev) conn.submit(`echo ${ev.line}`)
    },
    onClose: (_conn, err) => {
      rec.closed.push(err)
    },
    ...overrides,
  }
}

async function listen(
  handler: ProtocolHandler<string, LineEvent>,
  opts = driverOptions(),
  extra: Partial<ListenerSpec<string, LineEvent>> = {},
) {
  const { log, lines } = captureLog()
  const listener = await createWireDriver().listen(
    { options: opts, handler, reusePort: true, backlog: 16, ...extra },
    log,
  )
  drainedAfter(listener)
  return { listener, lines, port: listener.info.port }
}

describe('wire driver: plain TCP', () => {
  it('greets, delivers engine events in order, writes replies, closes on request', async () => {
    const h = lineHandler()
    const { listener, port, lines } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO\r\n')
    c.send('one\r\ntwo\r\n')
    await c.until('echo two\r\n')
    assert.equal(c.data, 'HELLO\r\necho one\r\necho two\r\n')
    c.send('CLOSE\r\n')
    await c.closed
    assert.match(c.data, /BYE\r\n$/)
    await waitFor(() => h.closed.length === 1, 'the server side to close')
    assert.deepEqual(h.events.at(-1), { transport: 'eof' })
    assert.equal(h.conns[0]?.signal.aborted, true)
    assert.equal(reason(h.conns[0]), 'ABORT_DISCONNECT')
    assert.match(lines.join('\n'), /\[INFO\] \[worker:1\] \[core\] listening on 127.0.0.1:/)
    assert.ok(lines.some((l) => l.includes(`[${h.conns[0]?.id}]`) && l.includes('connect ip=127.0.0.1')))
    await listener.drain(100)
  })

  it('drops a socket whose peer is already gone before any handler sees it', async () => {
    const spy = mock.method(net, 'createServer')
    const h = lineHandler()
    const { listener, port, lines } = await listen(h)
    const server = spy.mock.calls[0]?.result as net.Server
    spy.mock.restore()
    const gone = new net.Socket()
    server.emit('connection', gone)
    await waitFor(() => gone.destroyed, 'the socket to be dropped')
    await tick()
    assert.equal(h.conns.length, 0)
    assert.equal(listener.connections, 0)
    assert.ok(!lines.some((l) => l.includes('connect ip=')))
    const c = await Client.connect(port)
    await c.until('HELLO\r\n')
    c.send('CLOSE\r\n')
    await c.closed
    await listener.drain(100)
  })

  it('lets a closed connection go: no timer holds it after the close', async () => {
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc') as () => void
    let ref: WeakRef<Conn> | undefined
    const h = lineHandler({
      onOpen: (conn) => {
        ref = new WeakRef(conn)
        conn.submit('HELLO')
      },
    })
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO\r\n')
    c.send('CLOSE\r\n')
    await c.closed
    await waitFor(() => {
      gc()
      return ref?.deref() === undefined
    }, 'the closed connection to be collected')
    await listener.drain(100)
  })

  it('waits for a handler promise before the next event, while parsing on', async () => {
    const order: string[] = []
    let release: () => void = () => {}
    const h = lineHandler({
      onEvent: (ev, conn) => {
        if (!('line' in ev)) return
        order.push(ev.line)
        if (ev.line === 'slow')
          return new Promise<void>((resolve) => {
            release = () => {
              conn.submit('slow done')
              resolve()
            }
          })
        conn.submit(`echo ${ev.line}`)
      },
    })
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    c.send('slow\r\nfast\r\n')
    await waitFor(() => order.length > 0, 'the slow line')
    await tick(50)
    assert.deepEqual(order, ['slow'])
    release()
    await c.until('echo fast')
    assert.equal(c.data, 'HELLO\r\nslow done\r\necho fast\r\n')
    c.socket.destroy()
    await listener.drain(100)
  })

  it('closes a connection whose handler throws or rejects', async () => {
    for (const fail of [
      () => {
        throw new Error('boom')
      },
      () => Promise.reject(new Error('async boom')),
      () => Promise.reject('not an error'),
    ]) {
      const h = lineHandler({ onEvent: (ev) => ('line' in ev ? fail() : undefined) })
      const { listener, port, lines } = await listen(h)
      const c = await Client.connect(port)
      c.send('x\r\n')
      await c.closed
      await tick()
      assert.ok(lines.some((l) => /\[ERROR\] \[[0-9A-F-]{36}\] \[core\] protocol handler failed/.test(l)))
      await listener.drain(100)
    }
  })

  it('runs engine timers and the idle timeout', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, driverOptions({ timeouts: { idleMs: 150, writeStallMs: 1000 } }))
    const c = await Client.connect(port)
    const fired = (name: string) => h.events.filter((e) => 'name' in e && e.name === name).length
    c.send('TIMER 20\r\n')
    await waitFor(() => fired('t') === 1, 'timer t')
    c.send('TIMER 30\r\nTIMER 40\r\nCLEAR\r\nsync\r\n')
    await c.until('echo sync')
    // the idle timeout (150 ms) runs out after the cleared 40 ms timer would have fired
    await waitFor(() => fired('idle') > 0, 'the idle timeout')
    assert.equal(fired('t'), 1, 'cleared and replaced timers do not fire')
    c.socket.destroy()
    await listener.drain(100)
  })

  it('pauses reading on request and on the read high-water mark', async () => {
    const h = lineHandler({
      onEvent: (ev, conn) => {
        if (!('line' in ev)) return
        h.events.push(ev)
        if (ev.line === 'wake') return
        conn.submit(`echo ${ev.line}`)
      },
    })
    const pauses = channel<Record<string, unknown>>('haraka:connection:pause')
    const { listener, port } = await listen(
      h,
      driverOptions({ backpressure: { readHighWaterMark: 4, writeHighWaterMark: 1 << 20, corkPerTurn: false } }),
    )
    const c = await Client.connect(port)
    c.send('PAUSE\r\n')
    await c.until('PAUSED')
    c.send('a\r\n')
    await tick(50)
    assert.doesNotMatch(c.data, /echo a/)
    h.conns[0]?.submit('RESUME')
    await c.until('echo a')
    c.send('HOLD\r\n')
    await c.until('HOLDING')
    c.send('held one\r\nheld two\r\n')
    await tick(30)
    c.send('later\r\n')
    await tick(30)
    h.conns[0]?.submit('RELEASE')
    await c.until('echo later')
    assert.match(c.data, /echo held one\r\necho held two\r\necho later/)
    c.socket.destroy()
    await listener.drain(100)
    assert.deepEqual(
      pauses.seen.map((p) => [p.side, p.reason]),
      [['inbound', 'buffer']],
    )
    pauses.stop()
  })

  it('streams write-stream sources with later writes queued behind', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    c.send('STREAM\r\n')
    await c.until('AFTER\r\n')
    assert.equal(c.data, 'HELLO\r\nBEFORE\r\ns1-s2\r\nAFTER\r\n')
    c.send('COMPRESS\r\n')
    await c.closed
    await listener.drain(100)
  })

  it('logs protocol writes with the connection id; rebind changes the context', async () => {
    const source = writerSource()
    const capture = new LogCapture([source])
    const log = textLogger(source.write, { scope: 'worker:1' }, 'protocol')
    const h = lineHandler()
    const listener = await createWireDriver({ newId: () => 'SESSION-1' as SessionId }).listen(
      { options: driverOptions({ logProtocol: true }), handler: h, reusePort: false, backlog: 8 },
      log,
    )
    drainedAfter(listener)
    capture.sessionStart('SESSION-1')
    const c = await Client.connect(listener.info.port)
    await c.until('HELLO')
    capture.txnStart('SESSION-1', 1)
    h.conns[0]?.rebind({ txn_id: 'SESSION-1.1' as never })
    h.conns[0]?.log.info('in transaction')
    c.send('x\r\n')
    await c.until('echo x')
    h.conns[0]?.close('test over')
    h.conns[0]?.close('again')
    await c.closed
    await listener.drain(100)
    capture.stop()
    assertLogIds(capture)
    assert.ok(capture.lines.includes('[PROTOCOL] [SESSION-1] [core] S: HELLO'))
    assert.ok(capture.lines.includes('[INFO] [SESSION-1.1] [core] in transaction'))
    assert.ok(capture.lines.includes('[PROTOCOL] [SESSION-1.1] [core] S: echo x'))
  })

  it('pauses on the write high-water mark and closes a stalled reader', async () => {
    const h = lineHandler()
    const opts = driverOptions({
      backpressure: { readHighWaterMark: 1 << 16, writeHighWaterMark: 1024, corkPerTurn: true },
      timeouts: { idleMs: 5000, writeStallMs: 300 },
    })
    const { listener, port, lines } = await listen(h, opts)
    const pauses = channel<Record<string, unknown>>('haraka:connection:pause')
    try {
      const c = await Client.connect(port)
      await c.until('HELLO')
      c.socket.pause()
      // more than loopback can buffer: send and receive buffers autotune to 4 MiB each on macOS, and to 4 and 6 MiB
      // on Linux, so a smaller reply can drain into the kernel and never stall
      c.send('BIG 32000000\r\n')
      await waitFor(() => lines.some((l) => l.includes('write stalled')), 'the write stall')
      // one pause per reason per connection, however many writes went over the mark
      assert.deepEqual(
        pauses.seen.map((p) => [p.side, p.reason]),
        [['inbound', 'write']],
      )
      c.socket.destroy()
      const c2 = await Client.connect(port)
      c2.send('BIG 200000\r\n')
      await c2.until((d) => d.endsWith(`${'x'.repeat(200_000)}\r\n`))
      await waitFor(() => h.events.some((e) => 'transport' in e && e.transport === 'drained'), 'a drained event')
      c2.socket.destroy()
    } finally {
      await listener.drain(100)
      pauses.stop()
    }
  })

  it('drains: stops accepting, aborts sessions after the deadline', async () => {
    const h = lineHandler({ onClose: async () => {} })
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO')
    assert.equal(listener.connections, 1)
    await listener.drain(50)
    await c.closed
    assert.equal(listener.connections, 0)
    assert.equal(reason(h.conns[0]), 'ABORT_DRAIN')
    await assert.rejects(Client.connect(port))
  })

  it('reports a closed-socket error and a failing onClose', async () => {
    const h = lineHandler({ onClose: () => Promise.reject(new Error('cleanup failed')) })
    const { listener, port, lines } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO')
    c.socket.resetAndDestroy()
    await waitFor(() => lines.some((l) => l.includes('protocol handler failed')), 'the onClose failure')
    await listener.drain(100)
  })

  it('refuses to listen on a busy port', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h)
    const opts = driverOptions()
    // on Linux a second SO_REUSEPORT socket shares the port instead of failing
    await assert.rejects(
      listen(h, { ...opts, listener: { ...opts.listener, port } }, { reusePort: false }),
      /EADDRINUSE/,
    )
    await listener.drain(0)
  })
})

describe('wire driver: TLS', () => {
  it('upgrades on STARTTLS after the reply is flushed', async () => {
    const h = lineHandler()
    const handshakes = channel<Record<string, unknown>>('haraka:tls:handshake')
    const { listener, port } = await listen(h, driverOptions({}, 'starttls'))
    const c = await Client.connect(port)
    c.send('STARTTLS\r\n')
    await c.until('GO\r\n')
    const secure = tls.connect({ socket: c.socket, servername: 'localhost', ca: [cert], rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    c.swap(secure)
    c.send('after\r\n')
    await c.until('echo after')
    assert.ok(h.events.some((e) => 'transport' in e && e.transport === 'tls-established'))
    // the handshake event carries the version and the key-exchange group
    assert.equal(handshakes.seen.length, 1)
    assert.equal(handshakes.seen[0]?.side, 'inbound')
    assert.match(String(handshakes.seen[0]?.version), /^TLSv1\.\d/)
    assert.equal(typeof handshakes.seen[0]?.group, 'string')
    assert.ok((handshakes.seen[0]?.durationMs as number) >= 0)
    handshakes.stop()
    secure.destroy()
    await listener.drain(100)
  })

  it('closes a connection whose engine asks for STARTTLS inside TLS', async () => {
    const h = lineHandler()
    const { listener, port, lines } = await listen(h, driverOptions({}, 'starttls'))
    const c = await Client.connect(port)
    c.send('STARTTLS\r\n')
    await c.until('GO\r\n')
    const secure = tls.connect({ socket: c.socket, servername: 'localhost', ca: [cert], rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    c.swap(secure)
    c.send('STARTTLS\r\n')
    await c.closed
    await waitFor(() => h.closed.length === 1, 'the server side to close')
    assert.ok(!h.events.some((e) => 'transport' in e && e.transport === 'tls-failed'))
    assert.match(lines.join('\n'), /starttls on a TLS connection; closing/)
    await listener.drain(100)
  })

  it('reports a failed handshake', async () => {
    const h = lineHandler()
    const failures = channel<Record<string, unknown>>('haraka:tls:handshake:failed')
    const { listener, port } = await listen(h, driverOptions({}, 'starttls'))
    const c = await Client.connect(port)
    c.send('STARTTLS\r\n')
    await c.until('GO\r\n')
    c.send('this is not a TLS hello\r\n')
    await c.closed
    await tick(30)
    assert.ok(h.events.some((e) => 'transport' in e && e.transport === 'tls-failed'))
    assert.deepEqual(
      failures.seen.map((f) => [f.side, typeof f.error, (f.durationMs as number) >= 0]),
      [['inbound', 'string', true]],
    )
    failures.stop()
    await listener.drain(100)
  })

  it('a peer that leaves as its handshake ends still closes the session, so a drain completes', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, driverOptions({}, 'starttls'))
    const c = await Client.connect(port)
    c.send('STARTTLS\r\n')
    await c.until('GO\r\n')
    const secure = tls.connect({ socket: c.socket, servername: 'localhost', ca: [cert], rejectUnauthorized: false })
    // TLS 1.3: the client finishes first; a server that reads the FIN with the client's Finished sees a failed handshake
    await new Promise((resolve, reject) => {
      secure.once('secureConnect', resolve)
      secure.once('error', reject)
    })
    secure.destroy()
    const drained = await Promise.race([
      listener.drain(2000).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 3000)),
    ])
    assert.equal(drained, true, 'drain hung on the session whose socket closed during the handshake')
    assert.equal(listener.connections, 0)
    assert.equal(h.closed.length, 1)
    assert.ok(h.events.some((e) => 'transport' in e && e.transport === 'eof'))
  })

  it('fails STARTTLS without a default certificate', async () => {
    const h = lineHandler()
    const store = { name: 'empty', lookup: async () => null }
    const opts = driverOptions({}, 'starttls')
    const { listener, port } = await listen(h, { ...opts, tls: { ...opts.tls, certStore: store } })
    const c = await Client.connect(port)
    c.send('STARTTLS\r\n')
    await c.closed
    await tick(30)
    const failed = h.events.find((e) => 'transport' in e && e.transport === 'tls-failed') as { error?: string }
    assert.match(failed.error ?? '', /no default certificate/)
    await listener.drain(100)
  })

  it('runs the idle timeout on the upgraded socket', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(
      h,
      driverOptions({ timeouts: { idleMs: 150, writeStallMs: 1000 } }, 'starttls'),
    )
    const c = await Client.connect(port)
    c.send('STARTTLS\r\n')
    await c.until('GO\r\n')
    const secure = tls.connect({ socket: c.socket, servername: 'localhost', ca: [cert], rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    c.swap(secure)
    await waitFor(() => h.events.some((e) => 'name' in e && e.name === 'idle'), 'the idle timeout after STARTTLS')
    secure.destroy()
    await listener.drain(100)
  })

  it('fails the handshake of a name whose certificate lookup fails', async () => {
    const h = lineHandler()
    const store = {
      name: 'broken',
      lookup: async (name: string | null) => {
        if (name === 'broken.test') throw new Error('store down')
        return { key, cert, names: [], notAfter: 0 }
      },
    }
    const opts = driverOptions({}, 'implicit')
    const { listener, port, lines } = await listen(h, { ...opts, tls: { ...opts.tls, certStore: store } })
    const secure = tls.connect({ port, host: '127.0.0.1', servername: 'broken.test', rejectUnauthorized: false })
    await assert.rejects(
      new Promise((resolve, reject) => {
        secure.once('secureConnect', resolve)
        secure.once('error', reject)
      }),
    )
    await waitFor(() => lines.some((l) => l.includes('refused 127.0.0.1')), 'the refused handshake to be logged')
    assert.equal(h.conns.length, 0)
    secure.destroy()
    await listener.drain(100)
  })

  it('serves implicit TLS with SNI, and connect() reaches it', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, driverOptions({}, 'implicit'))
    const secure = tls.connect({ port, host: '127.0.0.1', servername: 'missing.test', rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    const c = new Client(secure)
    await c.until('HELLO')
    assert.ok(h.conns[0]?.info.tls?.version.startsWith('TLS'))
    secure.destroy()

    const client = lineHandler({ onOpen: () => {} })
    const { log } = captureLog()
    const conn = await createWireDriver().connect(
      {
        host: '127.0.0.1',
        port,
        tls: { mode: 'implicit', certStore: certStore(), ca: [cert], minVersion: 'TLSv1.2', alpn: ['smtp'] },
      },
      client,
      log,
    )
    assert.ok(conn.info.tls)
    assert.deepEqual(await waitFor(() => client.events[0], 'the greeting'), { line: 'HELLO' })
    conn.close('done')
    await listener.drain(100)
  })

  it('connect() sends servername as SNI, checks the certificate against it, and binds localAddress', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, driverOptions({}, 'implicit'))
    const { log } = captureLog()
    const dial = (servername: string) =>
      createWireDriver().connect(
        {
          host: '127.0.0.1',
          port,
          servername,
          localAddress: '127.0.0.1',
          tls: { mode: 'implicit', certStore: certStore(), ca: [cert] },
        },
        lineHandler({ onOpen: () => {} }),
        log,
      )
    const good = await dial('bench.local')
    assert.equal((await waitFor(() => h.conns[0], 'the server connection')).info.tls?.sni, 'bench.local')
    assert.equal(good.info.tls?.verified, true)
    assert.equal(good.info.local.ip, '127.0.0.1')
    good.close('done')
    const wrong = await dial('other.test')
    assert.equal(wrong.info.tls?.verified, false)
    assert.equal(wrong.info.tls?.verifyError, 'ERR_TLS_CERT_ALTNAME_INVALID')
    wrong.close('done')
    await assert.rejects(
      createWireDriver().connect({ host: '127.0.0.1', port, localAddress: '192.0.2.1' }, lineHandler(), log),
      // EADDRNOTAVAIL, or ENETUNREACH where net.ipv4.ip_nonlocal_bind lets the bind succeed
      /192\.0\.2\.1/,
    )
    await listener.drain(100)
  })

  it('clears the handshake timer and releases the connection slot when a peer closes mid-handshake', async () => {
    const h = lineHandler()
    const opts = driverOptions({}, 'implicit')
    const { listener, port } = await listen(h, {
      ...opts,
      tls: { ...opts.tls, handshakeTimeoutMs: 10_000 },
      connections: { max: 1, perIp: 1 },
    })
    const raw = net.connect(port, '127.0.0.1')
    await new Promise<void>((r) => raw.once('connect', r))
    raw.destroy()
    await waitFor(() => listener.connections === 0, 'the slot to be released')
    await listener.drain(100)
  })

  it('times out a handshake that never starts', async () => {
    const h = lineHandler()
    const opts = driverOptions({}, 'implicit')
    const { listener, port, lines } = await listen(h, { ...opts, tls: { ...opts.tls, handshakeTimeoutMs: 100 } })
    const c = await Client.connect(port)
    await c.closed
    assert.ok(lines.some((l) => l.includes('TLS handshake timeout')))
    await listener.drain(100)
  })

  it('caches secure contexts per name and drops them when the store changes', async () => {
    let fire = () => {}
    const store = certStore({}, (f) => {
      fire = f
    })
    const cache = new ContextCache({
      mode: 'starttls',
      certStore: store,
      minVersion: 'TLSv1.2',
      ciphers: 'HIGH',
      ca: [cert],
    })
    const a = await cache.get('a.test')
    assert.equal(await cache.get('a.test'), a)
    assert.equal(await cache.get('missing.test'), null)
    fire()
    assert.notEqual(await cache.get('a.test'), a)
    const bin = new ContextCache({
      mode: 'starttls',
      certStore: {
        name: 'bin',
        lookup: async () => ({
          key: new Uint8Array(Buffer.from(String(cert))),
          cert: new Uint8Array(cert),
          names: [],
          notAfter: 0,
        }),
      },
    })
    await assert.rejects(bin.get(null))
  })

  it('shares one context among the names a store answers with the same certificate, so random SNI adds none', async () => {
    const cache = new ContextCache({ mode: 'implicit', certStore: certStore() })
    const first = await cache.get('a1.test')
    for (let i = 2; i < 50; i++) assert.equal(await cache.get(`a${i}.test`), first)
    assert.equal(await cache.get(null), first)
  })

  it('shares one context when a store hands out the same certificate in a new buffer each time', async () => {
    const fresh: CertStore = {
      name: 'fresh',
      lookup: async () => ({ key: Buffer.from(key), cert: Buffer.from(cert), names: ['localhost'], notAfter: 0 }),
    }
    const cache = new ContextCache({ mode: 'implicit', certStore: fresh })
    const first = await cache.get('a.test')
    assert.equal(await cache.get('b.test'), first)
    assert.equal(await cache.get(null), first)
  })
})

describe('wire driver: outbound connect and STARTTLS', () => {
  it('connects, upgrades as a client, and honours an abort signal', async () => {
    const server = lineHandler()
    const handshakes = channel<Record<string, unknown>>('haraka:tls:handshake')
    const { listener, port } = await listen(server, driverOptions({}, 'starttls'))
    const seen: LineEvent[] = []
    const client = {
      ...lineHandler({ onOpen: () => {} }),
      events: seen,
      onEvent: (ev: LineEvent) => void seen.push(ev),
    }
    const { log } = captureLog()
    const ac = new AbortController()
    const conn = await createWireDriver().connect(
      { host: '127.0.0.1', servername: 'localhost', port, tls: { mode: 'starttls', certStore: certStore() } },
      client,
      log,
      ac.signal,
    )
    conn.submit('STARTTLS')
    // both sides of the one handshake publish: the server's and the client's (TLS 1.3: the server finishes last)
    const established = (events: LineEvent[]) =>
      events.some((e) => 'transport' in e && e.transport === 'tls-established')
    await waitFor(() => established(client.events) && established(server.events), 'STARTTLS on both sides')
    assert.deepEqual(handshakes.seen.map((h) => h.side).sort(), ['inbound', 'outbound'])
    handshakes.stop()
    ac.abort()
    assert.equal(reason(conn), 'ABORT_SHUTDOWN')
    await listener.drain(100)
    const other = await listen(lineHandler())
    const plain = await createWireDriver().connect(
      { host: '127.0.0.1', port: other.port },
      lineHandler({ onOpen: () => {} }),
      log,
    )
    assert.equal(plain.info.tls, null)
    plain.close('done')
    await other.listener.drain(100)
  })

  it('leaves no abort listener on the caller’s signal once a connect failed or its connection closed', async () => {
    const { log } = captureLog()
    const ac = new AbortController()
    const refused = { host: '127.0.0.1', port: await closedPort() }
    await assert.rejects(createWireDriver().connect(refused, lineHandler(), log, ac.signal), /ECONNREFUSED/)
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0)
    const { listener, port } = await listen(lineHandler())
    const conn = await createWireDriver().connect(
      { host: '127.0.0.1', port },
      lineHandler({ onOpen: () => {} }),
      log,
      ac.signal,
    )
    conn.close('done')
    await waitFor(() => getEventListeners(ac.signal, 'abort').length === 0, 'the abort listener to go')
    await listener.drain(100)
  })

  it('rejects an aborted or refused connect', async () => {
    const { log } = captureLog()
    await assert.rejects(
      createWireDriver().connect({ host: '127.0.0.1', port: 1 }, lineHandler(), log, AbortSignal.abort()),
      /aborted/i,
    )
    await assert.rejects(
      createWireDriver().connect({ host: '127.0.0.1', port: await closedPort() }, lineHandler(), log),
      /ECONNREFUSED/,
    )
    const ac = new AbortController()
    const hang = net.createServer().listen(0)
    try {
      await new Promise((r) => hang.once('listening', r))
      const p = createWireDriver().connect({ host: '10.255.255.1', port: 9 }, lineHandler(), log, ac.signal)
      ac.abort(new Error('gave up'))
      await assert.rejects(p, /gave up/)
    } finally {
      hang.close()
    }
  })
})

describe('wire driver: PROXY protocol', () => {
  const proxyOpts = (trusted: string[], headerTimeoutMs = 500) =>
    driverOptions({ proxy: { enabled: true, versions: [1, 2], trusted, headerTimeoutMs } })

  it('takes the client address from a trusted proxy and passes the rest on', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, proxyOpts(['127.0.0.0/8', '::1']))
    const c = await Client.connect(port)
    c.send('PROXY TCP4 192.0.2.9 198.51.100.1 4321 25\r\nfirst\r\n')
    await c.until('echo first')
    assert.deepEqual(h.conns[0]?.info.remote, { ip: '192.0.2.9', port: 4321 })
    assert.deepEqual(h.conns[0]?.info.local, { ip: '198.51.100.1', port: 25 })
    assert.equal(h.conns[0]?.info.proxy?.proxyIp, '127.0.0.1')
    c.socket.destroy()
    const u = await Client.connect(port)
    u.send('PROXY UNKNOWN\r\n')
    await u.until('HELLO')
    assert.equal(h.conns[1]?.info.remote.ip, '127.0.0.1')
    u.socket.destroy()
    await listener.drain(100)
  })

  it('closes untrusted peers, bad headers, slow headers, and early hang-ups', async () => {
    const h = lineHandler()
    const untrusted = await listen(h, proxyOpts(['10.0.0.0/8']))
    const c = await Client.connect(untrusted.port)
    await c.closed
    assert.ok(untrusted.lines.some((l) => l.includes('not a trusted proxy')))
    await untrusted.listener.drain(100)

    // a header timeout far beyond the time the bad and early-closing peers take, even under load
    const t = await listen(h, proxyOpts(['127.0.0.1'], 30_000))
    const bad = await Client.connect(t.port)
    bad.send('EHLO x\r\n')
    await bad.closed
    const gone = await Client.connect(t.port)
    gone.send('PROX')
    gone.socket.end()
    await gone.closed
    await waitFor(() => t.lines.some((l) => l.includes('closed before the PROXY header')), 'the early hang-up')
    assert.ok(t.lines.some((l) => l.includes('PROXY: not a PROXY header')))
    await t.listener.drain(100)

    const timed = await listen(h, proxyOpts(['127.0.0.1'], 100))
    const slow = await Client.connect(timed.port)
    slow.send('PROXY TCP4')
    await slow.closed
    assert.ok(timed.lines.some((l) => l.includes('PROXY header timeout')))
    assert.equal(h.conns.length, 0)
    await timed.listener.drain(100)
  })
})

describe('wire driver: connection caps', () => {
  const capped = (connections: { max: number; perIp: number }, over: Parameters<typeof driverOptions>[0] = {}) =>
    driverOptions({ connections, ...over })

  it('refuses past the per-address cap with the protocol refusal, and counts the slot free again on close', async () => {
    const h = lineHandler({ refuse: () => Buffer.from('BUSY\r\n') })
    const refused = channel<Record<string, unknown>>('haraka:listener:refused')
    const { listener, port, lines } = await listen(h, capped({ max: 0, perIp: 2 }))
    const a = await Client.connect(port)
    const b = await Client.connect(port)
    await a.until('HELLO')
    await b.until('HELLO')
    const c = await Client.connect(port)
    await c.closed
    assert.equal(c.data, 'BUSY\r\n')
    assert.ok(lines.some((l) => l.includes('refused 127.0.0.1: 2 connections from 127.0.0.1 (max 2)')))
    assert.deepEqual(refused.seen, [{ protocol: 'smtp', reason: 'max_connections_per_ip' }])
    refused.stop()
    a.socket.destroy()
    await waitFor(() => listener.connections === 1, 'the slot to be released')
    const d = await Client.connect(port)
    await d.until('HELLO')
    assert.equal(h.conns.length, 3)
    b.socket.destroy()
    d.socket.destroy()
    await listener.drain(100)
  })

  it('destroys a refused socket whose peer never finishes the close', async () => {
    const h = lineHandler({ refuse: () => Buffer.from('BUSY\r\n') })
    const { listener, port } = await listen(
      h,
      capped({ max: 0, perIp: 1 }, { timeouts: { idleMs: 5000, writeStallMs: 50 } }),
    )
    const a = await Client.connect(port)
    await a.until('HELLO')
    const halfOpen = new Client(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }))
    await halfOpen.until('BUSY\r\n')
    let gone = false
    void halfOpen.closed.then(() => {
      gone = true
    })
    // our FIN alone does not close a half-open peer; what it writes after the destroy is reset
    await waitFor(() => {
      if (!gone) halfOpen.send('x')
      return gone
    }, 'the refused socket to be destroyed')
    a.socket.destroy()
    await listener.drain(100)
  })

  it('caps the listener, counting connections still in setup, and closes silently without a refusal', async () => {
    const h = lineHandler()
    const proxy = { enabled: true, versions: [1, 2] as (1 | 2)[], trusted: ['127.0.0.1'], headerTimeoutMs: 2000 }
    const { listener, port, lines } = await listen(h, capped({ max: 1, perIp: 0 }, { proxy }))
    const setup = await Client.connect(port)
    await tick(20)
    const c = await Client.connect(port)
    await c.closed
    assert.equal(c.data, '')
    assert.ok(lines.some((l) => l.includes('1 connections on the listener (max 1)')))
    setup.send('PROXY TCP6 2001:db8:1:2::7 2001:db8::1 4321 25\r\n')
    await setup.until('HELLO')
    assert.equal(h.conns[0]?.info.remote.ip, '2001:db8:1:2::7')
    setup.socket.destroy()
    await listener.drain(100)
  })

  it('counts PROXY clients by their own address, IPv6 by /64, and frees a slot when TLS setup fails', async () => {
    const h = lineHandler({ refuse: () => Buffer.from('BUSY\r\n') })
    const proxy = { enabled: true, versions: [1, 2] as (1 | 2)[], trusted: ['127.0.0.1'], headerTimeoutMs: 2000 }
    const { listener, port } = await listen(h, capped({ max: 0, perIp: 1 }, { proxy }))
    const via = async (src: string) => {
      const c = await Client.connect(port)
      c.send(`PROXY TCP6 ${src} 2001:db8::1 4321 25\r\n`)
      return c
    }
    const first = await via('2001:db8:1:2::7')
    await first.until('HELLO')
    const sameNet = await via('2001:db8:1:2:ffff::9')
    await sameNet.closed
    assert.equal(sameNet.data, 'BUSY\r\n')
    const otherNet = await via('2001:db8:1:3::7')
    await otherNet.until('HELLO')
    first.socket.destroy()
    otherNet.socket.destroy()
    await listener.drain(100)

    const implicit = await listen(lineHandler(), driverOptions({ connections: { max: 0, perIp: 1 } }, 'implicit'))
    const junk = await Client.connect(implicit.port)
    junk.send('not a ClientHello\r\n')
    await junk.closed
    const tlsOk = tls.connect({ port: implicit.port, host: '127.0.0.1', rejectUnauthorized: false })
    await new Promise((r) => tlsOk.once('secureConnect', r))
    tlsOk.destroy()
    await implicit.listener.drain(100)
  })

  it('keys addresses: IPv4 as is, IPv6 by its /64', () => {
    assert.equal(addressKey('192.0.2.7'), '192.0.2.7')
    assert.equal(addressKey('2001:db8:1:2::7'), '2001:db8:1:2::/64')
    assert.equal(addressKey('2001:DB8:0001:0002:0:0:0:1'), '2001:db8:1:2::/64')
    assert.equal(addressKey('::1'), '0:0:0:0::/64')
    assert.equal(addressKey('fe80::1%en0'), 'fe80:0:0:0::/64')
    assert.equal(addressKey('::ffff:192.0.2.1'), '0:0:0:0::/64')
    assert.equal(addressKey('2001:db8::'), '2001:db8:0:0::/64')
  })
})

describe('wire driver: edges', () => {
  it('clears pending timers at close and ignores input after close', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    c.send('TIMER 10000\r\nCLOSE\r\n')
    await waitFor(() => h.closed.length === 1, 'the server side to close')
    h.conns[0]?.submit('late')
    h.conns[0]?.close('late')
    assert.equal(h.events.filter((e) => 'name' in e && e.name === 't').length, 0)
    await listener.drain(100)
  })

  it('applies backpressure inside a write-stream and stops a stream when the peer leaves', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    c.socket.pause()
    c.send('BIGSTREAM\r\n')
    await tick(50)
    c.socket.resume()
    await c.until((d) => d.endsWith(`${'y'.repeat(3_000_000)}\r\nAFTER\r\n`), 5000)
    c.send('SLOWSTREAM\r\n')
    await c.until('slow-1')
    c.socket.destroy()
    await tick(150)
    await listener.drain(100)
  })

  it('cancels a stream blocked on drain when the peer leaves', async () => {
    let engine = new LineEngine()
    const h = lineHandler({ createEngine: () => (engine = new LineEngine()) })
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO')
    c.socket.pause()
    c.send('ENDLESS\r\n')
    let seen = -1
    await waitFor(
      () => {
        const stalled = engine.endless.pulls > 0 && engine.endless.pulls === seen
        seen = engine.endless.pulls
        return stalled
      },
      'the stream to block on drain',
      { intervalMs: 100 },
    )
    c.socket.destroy()
    await waitFor(() => engine.endless.cancelled, 'the stream to be cancelled')
    await listener.drain(100)
  })

  it('cancels the write-stream waiting on its source and those queued behind it when the peer leaves', async () => {
    let engine = new LineEngine()
    const h = lineHandler({ createEngine: () => (engine = new LineEngine()) })
    const { listener, port } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO')
    c.send('HANG\r\n')
    await engine.hung.waiting.promise
    c.socket.destroy()
    const [inFlight, queued] = await Promise.all(engine.hung.cancelled.map((d) => d.promise))
    assert.equal((inFlight as { code?: string }).code, 'ABORT_DISCONNECT')
    assert.equal((queued as { code?: string }).code, 'ABORT_DISCONNECT')
    await listener.drain(100)
  })

  it('a write-stream whose source fails ends the connection', async () => {
    const h = lineHandler()
    const { listener, port, lines } = await listen(h)
    const c = await Client.connect(port)
    await c.until('HELLO')
    c.send('BADSTREAM\r\n')
    await c.closed
    await waitFor(() => h.closed.length === 1, 'the server side to close')
    assert.ok(lines.some((l) => l.includes('protocol handler failed')))
    await listener.drain(100)
  })

  it('destroys a socket whose peer never finishes the close', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, driverOptions({ timeouts: { idleMs: 5000, writeStallMs: 50 } }))
    // a half-open peer reads our FIN but never sends its own
    const c = new Client(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }))
    await c.until('HELLO')
    c.send('CLOSE\r\n')
    await c.until('BYE\r\n')
    await waitFor(() => h.closed.length === 1, 'the server side to close')
    c.socket.destroy()
    await listener.drain(100)
  })

  it('reads a PROXY header that arrives in pieces', async () => {
    const h = lineHandler()
    const opts = driverOptions({
      proxy: { enabled: true, versions: [1], trusted: ['127.0.0.1'], headerTimeoutMs: 500 },
    })
    const { listener, port } = await listen(h, opts)
    const c = await Client.connect(port)
    c.send('PROXY TCP4 192.0.2.9 ')
    await tick(20)
    c.send('198.51.100.1 4321 25\r\n')
    await c.until('HELLO')
    assert.equal(h.conns[0]?.info.remote.ip, '192.0.2.9')
    c.socket.destroy()
    await listener.drain(100)
  })

  it('records the client certificate and exports the RFC 9266 channel binding', async () => {
    const h = lineHandler()
    const opts = driverOptions({}, 'implicit')
    const strings = {
      name: 'pem',
      lookup: async () => ({ key: String(key), cert: String(cert), names: [], notAfter: 0 }),
    }
    const { listener, port } = await listen(h, {
      ...opts,
      tls: { ...opts.tls, certStore: strings, requestClientCert: true },
    })
    const secure = tls.connect({ port, host: '127.0.0.1', key, cert, rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    const c = new Client(secure)
    await c.until('HELLO')
    const info = h.conns[0]?.info.tls
    assert.match(info?.peer?.fingerprint256 ?? '', /^[0-9A-F:]+$/)
    assert.equal(info?.verified, false)
    assert.equal(info?.exportChannelBinding().length, 32)
    secure.destroy()
    await listener.drain(100)
  })

  it('knows which OpenSSL releases offer the post-quantum hybrid', () => {
    assert.deepEqual(
      ['3.0.13+quic', '3.4.1', '3.5.0', '3.5.9', '4.0.0'].map((v) => offersPqKeyExchange(v)),
      [false, false, true, true, true],
    )
    assert.equal(offersPqKeyExchange(), true)
  })

  it('negotiates the X25519MLKEM768 post-quantum hybrid key exchange', async () => {
    const h = lineHandler()
    const { listener, port } = await listen(h, driverOptions({}, 'implicit'))
    const secure = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    assert.equal((secure.getEphemeralKeyInfo() as { name?: string }).name, 'X25519MLKEM768')
    secure.destroy()
    await listener.drain(100)
  })
})

describe('wire helpers', () => {
  it('waits on a large, partly-arrived reply in linear time', async () => {
    const { listener, port } = await listen(lineHandler())
    const c = await Client.connect(port)
    c.data = 'y'.repeat(2_999_999)
    await assert.rejects(
      c.until((d) => d.endsWith(`${'y'.repeat(3_000_000)}\r\nAFTER\r\n`), 200),
      /timeout waiting/,
    )
    c.socket.destroy()
    await listener.drain(100)
  })

  it('sets SO_REUSEPORT only on Linux', () => {
    const l = driverOptions().listener
    assert.equal(listenOptions(l, { reusePort: true, backlog: 5 }, 'linux').reusePort, true)
    assert.equal(listenOptions(l, { reusePort: true, backlog: 5 }, 'darwin').reusePort, undefined)
    assert.equal(listenOptions(l, { reusePort: false, backlog: 5 }, 'linux').reusePort, undefined)
  })

  it('GHSA-f5h8-5vvh-r42w: normalises mapped IPv4 and keys zoned IPv6', () => {
    assert.equal(normaliseIp('::ffff:192.0.2.1'), '192.0.2.1')
    assert.equal(normaliseIp('::FFFF:192.0.2.1'), '192.0.2.1')
    assert.equal(normaliseIp('::ffff:c000:201'), '192.0.2.1')
    assert.equal(normaliseIp('::1'), '::1')
    assert.equal(normaliseIp(undefined), '')
    assert.equal(addressKey('fe80::1%eth0.1'), 'fe80:0:0:0::/64')
    assert.equal(addressKey('fe80::1%en0-1'), 'fe80:0:0:0::/64')
  })

  it('GHSA-5qcg-jg6h-833g: bounds unread replies by pausing event delivery on write backpressure', async () => {
    let delivered = 0
    const chunkSize = 262_144
    const chunk = 'r'.repeat(chunkSize)
    const h = lineHandler({
      async onEvent(ev, conn) {
        if ('line' in ev) {
          delivered++
          await Promise.resolve()
          conn.submit(chunk)
        }
      },
    })
    const opts = driverOptions({
      backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1024, corkPerTurn: false },
      timeouts: { idleMs: 5000, writeStallMs: 5000 },
    })
    const { listener, port } = await listen(h, opts)
    const c = await Client.connect(port)
    try {
      await c.until('HELLO')
      c.socket.pause()
      // Pipeline 40 commands in one chunk: each reply writes 256 KiB (10 MiB total), saturating kernel + Node buffers
      c.send('PING\r\n'.repeat(40))
      let prev = -1
      const pausedAt = await waitFor(
        async () => {
          // setImmediate runs after the poll phase: socket I/O that was ready has been handled before the count is read
          await new Promise((r) => setImmediate(r))
          const stalled = delivered > 0 && delivered === prev
          prev = delivered
          return stalled && delivered
        },
        'event delivery to stop',
        { intervalMs: 50 },
      )
      assert.ok(pausedAt < 40, `expected event delivery paused under write backpressure, got ${pausedAt}`)
      await tick(60)
      assert.equal(delivered, pausedAt, 'no more commands answered until the client reads')
      c.socket.resume()
      await c.until((d) => d.length >= 40 * chunkSize, 5000)
      assert.equal(delivered, 40)
    } finally {
      c.socket.destroy()
      await listener.drain(100)
    }
  })

  it('redacts non-base64 SASL steps on server and upstream AUTH credentials on client (#3668, #3657)', async () => {
    const serverLines: string[] = []
    const log = textLogger((l) => serverLines.push(l), { scope: 'worker:1' }, 'protocol')
    const h = lineHandler({
      onEvent(ev, conn) {
        if ('line' in ev) {
          if (ev.line.startsWith('AUTH LOGIN')) conn.submit('334 VXNlcm5hbWU6')
          else if (ev.line === 'user!secret') conn.submit('334 UGFzc3dvcmQ6')
          else if (ev.line === 'pass!secret') conn.submit('235 ok')
          else conn.submit('250 ok')
        }
      },
    })
    const listener = await createWireDriver({ newId: () => 'AUTH-1' as SessionId }).listen(
      { options: driverOptions({ logProtocol: true }), handler: h, reusePort: false, backlog: 8 },
      log,
    )
    const c = await Client.connect(listener.info.port)
    try {
      await c.until('HELLO')
      c.send('AUTH LOGIN\r\n')
      await c.until('334 VXNlcm5hbWU6')
      c.send('user!secret\r\n')
      await c.until('334 UGFzc3dvcmQ6')
      c.send('pass!secret\r\n')
      await c.until('235 ok')
      c.send('NOOP\r\n')
      await c.until('250 ok')
    } finally {
      c.socket.destroy()
      await listener.drain(100)
    }
    const joined = serverLines.join('\n')
    assert.ok(!joined.includes('user!secret'), joined)
    assert.ok(!joined.includes('pass!secret'), joined)
    assert.ok(joined.includes('C: ***'), joined)
    assert.ok(joined.includes('C: NOOP'), joined)

    // Client-side SocketConnection with logProtocol: true redacts outbound AUTH PLAIN and AUTH LOGIN steps
    const clientLines: string[] = []
    const clientLog = textLogger((l) => clientLines.push(l), { scope: 'worker:1' }, 'protocol')
    const server = net.createServer((socket) => {
      let buf = ''
      socket.write('220 upstream\r\n')
      socket.on('data', (d) => {
        buf += d.toString('latin1')
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (line === 'AUTH LOGIN') socket.write('334 VXNlcm5hbWU6\r\n')
          else if (line === 'dXNlcg==') socket.write('334 UGFzc3dvcmQ6\r\n')
          else if (line === 'cGFzcw==') socket.write('235 ok\r\n')
          else socket.write('250 ok\r\n')
        }
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const rawPort = (server.address() as net.AddressInfo).port
    const raw = net.connect(rawPort, '127.0.0.1')
    await new Promise<void>((r) => raw.once('connect', r))
    const got: string[] = []
    const clientConn = new SocketConnection(
      raw,
      { remote: { ip: '127.0.0.1', port: rawPort }, local: { ip: '127.0.0.1', port: 0 }, proxy: null, tls: null },
      lineHandler({
        onOpen: () => {},
        onEvent(ev) {
          if ('line' in ev) got.push(ev.line)
        },
      }),
      driverOptions({ logProtocol: true }),
      { server: false, tls: driverOptions().tls, contexts: null, servername: '127.0.0.1' },
      clientLog,
      'CLIENT-1' as SessionId,
    )
    // the client's trace state follows the upstream replies: each step waits for the reply to the one before
    const replies = (n: number) => waitFor(() => got.length >= n, `upstream reply ${n}`)
    try {
      await clientConn.open()
      await replies(1)
      clientConn.submit('AUTH PLAIN AGFAYg==')
      await replies(2)
      clientConn.submit('AUTH LOGIN')
      await replies(3)
      clientConn.submit('dXNlcg==')
      await replies(4)
      clientConn.submit('cGFzcw==')
      await replies(5)
      clientConn.submit('NOOP')
      await replies(6)
    } finally {
      clientConn.close('done')
      raw.destroy()
      await new Promise<void>((r) => server.close(() => r()))
    }
    const clientJoined = clientLines.join('\n')
    assert.ok(!clientJoined.includes('AGFAYg=='), clientJoined)
    assert.ok(!clientJoined.includes('dXNlcg=='), clientJoined)
    assert.ok(!clientJoined.includes('cGFzcw=='), clientJoined)
    assert.ok(clientJoined.includes('C: AUTH ***'), clientJoined)
    assert.ok(clientJoined.includes('C: ***'), clientJoined)
    assert.ok(clientJoined.includes('C: NOOP'), clientJoined)
  })
})
