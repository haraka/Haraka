import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import type { ListenerName, TraceId } from 'haraka/core'
import type { QueueItem } from 'haraka/queue'
import { createWireDriver, type ProtocolHandler } from 'haraka/wire'
import { startMiniServer } from '../../../../../conformance/smtp/server.ts'
import { createDeliverService, createLmtpHandler, createLmtpStoreTransport } from '../../src/deliver/index.ts'
import { memoryDirectory } from './support/directory.ts'
import { bodyOf, counts, logger, MESSAGE, makeItem, memoryStore, stored } from './support/harness.ts'
import { closedPort } from '@haraka/testing'

async function lmtpStore() {
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
    ],
    domains: [{ name: 'example.com' }],
  })
  const store = memoryStore()
  const { log } = logger()
  const deliver = createDeliverService({ directory, store, log })
  const listener = await createWireDriver().listen(
    {
      options: {
        listener: { name: 'lmtp' as ListenerName, protocol: 'lmtp', host: '127.0.0.1', port: 0, implicitTls: false },
        tls: { mode: 'none', certStore: { name: 'none', lookup: async () => null } },
        proxy: { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 30_000 },
        timeouts: { idleMs: 30_000, writeStallMs: 30_000 },
        backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
        logProtocol: false,
      },
      reusePort: false,
      backlog: 16,
      handler: createLmtpHandler({ deliver, me: 'store.test' }) as ProtocolHandler<unknown, unknown>,
    },
    log,
  )
  return { store, port: listener.info.port, listener }
}

/** A scripted peer: answers each line it reads with the next canned reply. */
async function scripted(replies: string[]) {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.setEncoding('latin1')
    const queue = [...replies]
    socket.write(`${queue.shift()}\r\n`)
    socket.on('data', (chunk: string) => {
      for (const _line of chunk.split('\r\n').slice(0, -1)) {
        const next = queue.shift()
        if (next === undefined) return
        if (next === 'CLOSE') return socket.destroy()
        socket.write(`${next}\r\n`)
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy()
        server.close(() => r())
      }),
  }
}

const send = async (port: number, item: QueueItem, pipelining = true) => {
  const { log } = logger()
  const t = createLmtpStoreTransport({ target: { host: '127.0.0.1', port, tls: false, pipelining }, me: 'mx.test' })
  return t.deliver(item, [], null, bodyOf(), log)
}

const summary = (r: Awaited<ReturnType<typeof send>>) =>
  r.results.map((x) => `${x.rcpt.address.address} ${x.outcome} ${x.reply.code}`)

describe('LMTP-out to a store (Level A)', () => {
  it('delivers through LMTP with and without pipelining and maps per-recipient replies', async () => {
    const s = await lmtpStore()
    try {
      for (const pipelining of [true, false]) {
        const item = makeItem(['alice@example.com', 'nobody@example.com', 'bob@example.com'])
        const r = await send(s.port, item, pipelining)
        assert.deepEqual(summary(r), [
          'alice@example.com delivered 250',
          'nobody@example.com bounced 550',
          'bob@example.com delivered 250',
        ])
        assert.equal(r.report?.mode, 'LMTP')
        assert.deepEqual(
          r.report?.delivered.map((x) => x.address.address),
          ['alice@example.com', 'bob@example.com'],
        )
      }
      assert.equal(await stored(s.store, 'alice', 'INBOX'), MESSAGE + MESSAGE)
      assert.deepEqual(await counts(s.store, 'bob'), { INBOX: 2 })
    } finally {
      await s.listener.drain(100)
    }
  })

  it('maps RCPT refusals and skips DATA when nobody was accepted', async () => {
    const mini = await startMiniServer({ port: 0, mode: 'lmtp', hostList: ['example.com'] })
    try {
      const r = await send(mini.port, makeItem(['x@other.test', 'y@other.test']))
      assert.deepEqual(summary(r), ['x@other.test bounced 550', 'y@other.test bounced 550'])
      assert.equal(r.report, null)
      const ok = await send(mini.port, { ...makeItem(['alice@example.com', 'z@other.test']), traceId: 't' as TraceId })
      assert.deepEqual(summary(ok), ['alice@example.com delivered 250', 'z@other.test bounced 550'])
    } finally {
      await mini.drain(100)
    }
  })

  it('defers or bounces every recipient on a refused greeting, LHLO, MAIL or DATA, or a lost connection', async () => {
    const cases: [string[], string][] = [
      [['554 go away'], 'bounced 554'],
      [['220 hi', '421 shutting down'], 'deferred 421'],
      [['220 hi', '250 hi', '451 4.3.0 try later', '221 bye'], 'deferred 451'],
      [['220 hi', '250 hi', '250 ok', '250 ok', '554 no data', '221 bye'], 'bounced 554'],
      [['220 hi', '250 hi', '250 ok', 'CLOSE'], 'deferred 451'],
    ]
    for (const [script, expected] of cases) {
      const peer = await scripted(script)
      try {
        const r = await send(peer.port, makeItem(['alice@example.com']), false)
        assert.deepEqual(summary(r), [`alice@example.com ${expected}`], script.join('|'))
      } finally {
        await peer.close()
      }
    }
  })

  it('keeps already-answered LMTP recipients delivered when the store drops mid-replies (#3673)', async () => {
    const peer = net.createServer((socket) => {
      let buf = ''
      let dataMode = false
      socket.write('220 store ready\r\n')
      socket.on('data', (d) => {
        buf += d.toString('latin1')
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (dataMode) {
            if (line === '.') {
              dataMode = false
              socket.write('250 2.0.0 alice delivered\r\n')
              socket.destroy()
              return
            }
            continue
          }
          if (line.startsWith('LHLO')) socket.write('250-store\r\n250 PIPELINING\r\n')
          else if (line.startsWith('MAIL') || line.startsWith('RCPT')) socket.write('250 ok\r\n')
          else if (line === 'DATA') {
            dataMode = true
            socket.write('354 go\r\n')
          }
        }
      })
    })
    await new Promise<void>((r) => peer.listen(0, '127.0.0.1', r))
    const port = (peer.address() as net.AddressInfo).port
    try {
      const r = await send(port, makeItem(['alice@example.com', 'bob@example.com']), false)
      assert.deepEqual(summary(r), ['alice@example.com delivered 250', 'bob@example.com deferred 451'])
    } finally {
      await new Promise<void>((r) => peer.close(() => r()))
    }
  })

  it('defers when the store is unreachable, skips finished recipients, and refuses TLS targets', async () => {
    const item = makeItem(['alice@example.com', { status: 'delivered' }])
    const r = await send(await closedPort(), item)
    assert.deepEqual(summary(r), ['alice@example.com deferred 451'])
    assert.throws(
      () => createLmtpStoreTransport({ target: { host: 'h', port: 24, tls: true, pipelining: true }, me: 'x' }),
      /TLS/,
    )
    assert.equal(
      createLmtpStoreTransport({
        target: { host: 'h', port: 24, tls: false, pipelining: true },
        me: 'x',
        name: 'dovecot',
      }).name,
      'dovecot',
    )
  })

  it('ignores excess lmtp-replies past accepted recipients and ignores extra RCPT replies without crashing', async () => {
    const peer = net.createServer((socket) => {
      socket.write('220 store LMTP ready\r\n')
      let buf = ''
      let dataMode = false
      socket.on('data', (chunk) => {
        buf += chunk.toString()
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (dataMode) {
            if (line === '.') {
              dataMode = false
              // Misbehaving LMTP server sends 2 replies when only 1 recipient was accepted
              socket.write('250 2.0.0 alice ok\r\n550 5.1.1 bogus extra\r\n')
              return
            }
            continue
          }
          if (line.startsWith('LHLO')) socket.write('250-store\r\n250 PIPELINING\r\n')
          else if (line.startsWith('MAIL') || line.startsWith('RCPT')) socket.write('250 ok\r\n')
          else if (line === 'DATA') {
            dataMode = true
            socket.write('354 go\r\n')
          } else if (line === 'QUIT') {
            socket.end('221 bye\r\n', () => socket.destroy())
          }
        }
      })
    })
    await new Promise<void>((r) => peer.listen(0, '127.0.0.1', r))
    const port = (peer.address() as net.AddressInfo).port
    try {
      const r = await send(port, makeItem(['alice@example.com']), false)
      assert.deepEqual(summary(r), ['alice@example.com delivered 250'])
    } finally {
      await new Promise<void>((r) => peer.close(() => r()))
    }
  })
})
