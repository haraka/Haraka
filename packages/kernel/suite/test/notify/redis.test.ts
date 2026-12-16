import net from 'node:net'
import { after, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import type { AccountId } from 'haraka/core'
import type { ChangeBeacon } from '#store'
import { encodeCommand } from 'haraka/redis'
import { waitFor } from '@haraka/testing'
import { notifierConformance } from '../../../../../conformance/store/notifier-kit.ts'
import { createRedisNotifier, isResyncBeacon } from '../../src/notify/index.ts'
import { toWire } from '../../src/notify/subscriptions.ts'
import { startValkey, type Valkey } from '../../../../../conformance/lib/valkey.ts'
import { startPeer } from './support.ts'

let started: Promise<Valkey> | undefined
const valkey = () => {
  started ??= startValkey('haraka-v4-t2s-valkey')
  return started
}
after(async () => (await started)?.stop())

const fast = { minDelayMs: 10, maxDelayMs: 100 }
const alice = 'alice' as AccountId

notifierConformance('redis (valkey)', async () => {
  const { port, password } = await valkey()
  return {
    publisher: createRedisNotifier({ url: `redis://default:${password}@127.0.0.1:${port}`, channelPrefix: 'kit:' }),
    subscriber: createRedisNotifier({ host: '127.0.0.1', port, password, channelPrefix: 'kit:' }),
    destroy: async () => {},
  }
})

describe('redis notifier', () => {
  it('reports error replies: a wrong password, a missing one', async () => {
    const { port } = await valkey()
    const errors: Error[] = []
    const wrong = createRedisNotifier({ port, password: 'wrong', onError: (err) => errors.push(err) })
    wrong.subscribe(alice, { type: 'account' }, () => undefined)
    await wrong.publish({ account: alice, mailbox: null, modseq: 1n, types: ['append'] })
    await waitFor(() => errors.length >= 3, 'error replies')
    assert.match(errors.map(String).join('\n'), /WRONGPASS|invalid username-password/)
    await wrong.close()
    const none = createRedisNotifier({ port })
    await none.publish({ account: alice, mailbox: null, modseq: 1n, types: ['append'] })
    await none.close()
  })

  it('drops and retries a connection on a protocol violation', async () => {
    const connections: net.Socket[] = []
    const server = net.createServer((socket) => {
      connections.push(socket)
      socket.write('?garbage\r\n')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const errors: Error[] = []
    const n = createRedisNotifier({
      port: (server.address() as net.AddressInfo).port,
      ...fast,
      onError: (e) => errors.push(e),
    })
    await waitFor(() => connections.length >= 4, 'reconnects')
    assert.match(String(errors[0]), /unexpected type byte/)
    await n.close()
    for (const s of connections) s.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  it('drops and retries a connection on an error reply', async () => {
    const connections: net.Socket[] = []
    const server = net.createServer((socket) => {
      connections.push(socket)
      socket.on('error', () => {})
      socket.on('data', () => socket.write('-LOADING Redis is loading the dataset in memory\r\n'))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const errors: Error[] = []
    const n = createRedisNotifier({
      port: (server.address() as net.AddressInfo).port,
      ...fast,
      onError: (e) => errors.push(e),
    })
    await waitFor(() => connections.length >= 4, 'reconnects')
    assert.match(String(errors[0]), /LOADING/)
    await n.close()
    for (const s of connections) s.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  it('reports and skips a malformed or misrouted message, keeping the subscription', async () => {
    const connections: net.Socket[] = []
    const bulk = (s: string) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`
    const push = (...parts: string[]) => `*${parts.length}\r\n${parts.map(bulk).join('')}`
    const beacon = (account: string) =>
      JSON.stringify(toWire({ account: account as AccountId, mailbox: null, modseq: 7n, types: ['append'] }))
    const server = net.createServer((socket) => {
      connections.push(socket)
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        if (!chunk.toString().includes('SUBSCRIBE')) return void socket.write('+PONG\r\n')
        socket.write(
          `*3\r\n${bulk('subscribe')}${bulk('kit:alice')}:1\r\n` +
            push('message', 'kit:alice', 'not json') +
            push('message', 'kit:alice', beacon('mallory')) +
            push('message', 'kit:alice', beacon('alice')),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const errors: Error[] = []
    const n = createRedisNotifier({
      port: (server.address() as net.AddressInfo).port,
      channelPrefix: 'kit:',
      ...fast,
      onError: (e) => errors.push(e),
    })
    const got: ChangeBeacon[] = []
    n.subscribe(alice, { type: 'account' }, (b) => void (isResyncBeacon(b) || got.push(b)))
    await waitFor(() => got.length === 1, 'the good beacon')
    assert.equal(got[0]?.modseq, 7n)
    assert.equal(errors.length, 2)
    assert.equal(connections.length, 2)
    await n.close()
    for (const s of connections) s.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  it('holds a PUBLISH until Redis answers AUTH: a port forward accepts connections while Redis is down', async () => {
    let up = false
    const early = new Set<net.Socket>()
    let wire = ''
    const server = net.createServer((socket) => {
      // the notifier may reset a connection the forward still holds; that is not the test's failure
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        // the forward takes the bytes, then closes without a reply
        if (!up) return void early.add(socket)
        wire += chunk.toString()
        socket.write('+OK\r\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    const n = createRedisNotifier({ port, password: 'p', channelPrefix: 'fw:', ...fast })
    const beacon: ChangeBeacon = { account: alice, mailbox: null, modseq: 1n, types: ['append'] }
    const publish = encodeCommand(['PUBLISH', 'fw:alice', JSON.stringify(toWire(beacon))])
    try {
      await waitFor(() => early.size === 2, 'AUTH on both connections')
      await n.publish(beacon)
      up = true
      for (const s of early) s.destroy()
      await waitFor(() => wire.includes(publish), 'the PUBLISH', { timeoutMs: 2000 })
    } finally {
      await n.close()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('drops a connection that stops answering, and resubscribes on a new one', async () => {
    const sockets: net.Socket[] = []
    let silent: net.Socket | undefined
    const server = net.createServer((socket) => {
      sockets.push(socket)
      socket.on('data', (chunk) => {
        if (socket === silent) return
        if (chunk.includes('PING')) socket.write('*2\r\n$4\r\npong\r\n$0\r\n\r\n')
        if (!chunk.includes('SUBSCRIBE')) return
        // the first subscriber connection confirms, then goes silent without closing, as a dropped proxy connection does
        silent ??= socket
        socket.write('*3\r\n$9\r\nsubscribe\r\n$8\r\nhb:alice\r\n:1\r\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    const n = createRedisNotifier({ port, channelPrefix: 'hb:', pingMs: 100, ...fast })
    const got: ChangeBeacon[] = []
    n.subscribe(alice, { type: 'account' }, (b) => got.push(b))
    try {
      await waitFor(() => got.length === 2, 'a resync on a new connection', { timeoutMs: 2000 })
      assert.ok(got.every(isResyncBeacon))
      assert.equal(silent?.destroyed, true)
      // the publisher and the new subscriber connection answer, so they stay
      await sleep(300)
      assert.equal(sockets.length, 3)
    } finally {
      await n.close()
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('survives a Redis restart: resubscribes, sends a resync beacon, delivers across processes', async () => {
    const v = await valkey()
    const options = { host: '127.0.0.1', port: v.port, password: v.password, channelPrefix: 'mp:', pingMs: 1000 }
    const subscriber = await startPeer('peer.ts', { driver: 'redis', options })
    const publisher = await startPeer('peer.ts', { driver: 'redis', options })
    const local = createRedisNotifier({ ...options, ...fast })
    const localGot: ChangeBeacon[] = []
    local.subscribe(alice, { type: 'account' }, (b) => localGot.push(b))
    const resyncs = () => subscriber.got.filter((b) => b.types.length === 0).length
    const seen = (modseq: string) => subscriber.got.some((b) => b.modseq === modseq)
    const pub = (modseq: string) =>
      publisher.send({ op: 'pub', beacon: { account: 'alice', mailbox: 'INBOX', modseq, types: ['append'] } })

    subscriber.send({ op: 'sub', account: 'alice' })
    await waitFor(() => resyncs() === 1 && localGot.length === 1, 'subscriptions active')
    pub('1')
    await waitFor(() => seen('1') && localGot.some((b) => b.modseq === 1n), 'beacon 1')

    await v.restart()
    await waitFor(() => resyncs() >= 2 && localGot.filter(isResyncBeacon).length >= 2, 'resync after the restart')
    // Docker's port forward can confirm a SUBSCRIBE on a connection and drop it later: that subscriber resyncs again
    // and misses what was published in between, so beacon 2 goes out until both have it
    await waitFor(
      () => {
        pub('2')
        return seen('2') && localGot.some((b) => b.modseq === 2n)
      },
      'beacon 2',
      { intervalMs: 50 },
    )

    await local.close()
    for (const p of [subscriber, publisher]) p.send({ op: 'close' })
    await Promise.all([subscriber, publisher].map((p) => new Promise((resolve) => p.child.once('exit', resolve))))
  })
})
