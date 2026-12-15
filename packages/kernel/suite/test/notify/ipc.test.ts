import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AccountId } from 'haraka/core'
import type { ChangeBeacon } from '#store'
import { waitFor } from '@haraka/testing'
import { killHard } from '../../../../../conformance/lib/spawn.ts'
import { notifierConformance } from '../../../../../conformance/store/notifier-kit.ts'
import {
  createInProcessNotifier,
  createIpcNotifier,
  createIpcNotifierHub,
  isResyncBeacon,
  MAX_PEER_BUFFER,
} from '../../src/notify/index.ts'
import { startPeer } from './support.ts'

const dirs: string[] = []
after(() => Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true }))))
async function socketPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-notify-'))
  dirs.push(dir)
  return path.join(dir, 'hub.sock')
}

const fast = { minDelayMs: 10, maxDelayMs: 40 }
const alice = 'alice' as AccountId
const beacon = (modseq: bigint): ChangeBeacon => ({ account: alice, mailbox: null, modseq, types: ['append'] })

notifierConformance('ipc hub', async () => {
  const sock = await socketPath()
  const hub = await createIpcNotifierHub({ socketPath: sock })
  return {
    publisher: createIpcNotifier({ socketPath: sock }),
    subscriber: createIpcNotifier({ socketPath: sock }),
    destroy: () => hub.close(),
  }
})

describe('ipc notifier', () => {
  it('re-exports the in-process notifier', () => {
    assert.equal(createInProcessNotifier().name, 'in-process')
  })

  it('passes every published beacon to onPublish, also without subscribers', async () => {
    const sock = await socketPath()
    const seen: ChangeBeacon[] = []
    const hub = await createIpcNotifierHub({ socketPath: sock, onPublish: (b) => seen.push(b) })
    const publisher = createIpcNotifier({ socketPath: sock })
    await publisher.publish(beacon(5n))
    await waitFor(() => seen.length === 1, 'onPublish')
    assert.deepEqual(seen, [beacon(5n)])
    await publisher.close()
    await hub.close()
  })

  it('drops a subscriber that stops reading once MAX_PEER_BUFFER bytes wait for it', async () => {
    const sock = await socketPath()
    let published = 0
    const hub = await createIpcNotifierHub({ socketPath: sock, onPublish: () => published++ })
    const stalled = net.connect(sock)
    await new Promise((resolve) => stalled.once('connect', resolve))
    let closed = false
    stalled.on('close', () => {
      closed = true
    })
    stalled.write(`${JSON.stringify({ t: 'sub', account: alice })}\n`)
    await sleep(20)
    stalled.pause()
    const publisher = createIpcNotifier({ socketPath: sock })
    const big = { ...beacon(1n), types: ['x'.repeat(4096)] } as unknown as ChangeBeacon
    const count = (2 * MAX_PEER_BUFFER) / 4096
    for (let i = 0; i < count; i++) await publisher.publish(big)
    await waitFor(() => published === count, 'the hub took every beacon')
    // a paused socket sees the hub's close only after reading what was queued
    stalled.resume()
    await waitFor(() => closed, 'the stalled subscriber dropped')
    await publisher.close()
    await hub.close()
  })

  it('refuses a live socket, replaces a stale file, fails on an unusable path', async () => {
    const sock = await socketPath()
    const hub = await createIpcNotifierHub({ socketPath: sock })
    await assert.rejects(createIpcNotifierHub({ socketPath: sock }), /is in use/)
    await hub.close()
    await fs.writeFile(sock, 'stale')
    const again = await createIpcNotifierHub({ socketPath: sock })
    assert.equal(again.socketPath, sock)
    assert.equal((await fs.stat(sock)).mode & 0o777, 0o600)
    await again.close()
    await assert.rejects(createIpcNotifierHub({ socketPath: path.join(sock, 'no', 'such', 'dir') }))
  })

  it('survives a hub restart: resubscribes, sends a resync beacon, delivers again', async () => {
    const sock = await socketPath()
    let hub = await createIpcNotifierHub({ socketPath: sock })
    const publisher = createIpcNotifier({ socketPath: sock, ...fast })
    const subscriber = createIpcNotifier({ socketPath: sock, ...fast })
    const got: ChangeBeacon[] = []
    subscriber.subscribe(alice, { type: 'account' }, (b) => got.push(b))
    await waitFor(() => got.length === 1, 'first resync')
    assert.ok(isResyncBeacon(got[0] as ChangeBeacon))
    await hub.close()
    // a publish while the hub is down is queued and never throws; it may still miss a subscriber whose subscription
    // reaches the new hub later, which is what the resync beacon covers
    await sleep(50)
    await publisher.publish(beacon(7n))
    hub = await createIpcNotifierHub({ socketPath: sock })
    await waitFor(() => got.filter(isResyncBeacon).length === 2, 'resync after reconnect')
    const timer = setInterval(() => void publisher.publish(beacon(8n)), 20)
    await waitFor(() => got.some((b) => b.modseq === 8n), 'a beacon after the restart')
    clearInterval(timer)
    await publisher.close()
    await subscriber.close()
    await hub.close()
  })

  it('ignores a confirmation or a beacon that arrives after the last local subscriber left', async () => {
    const sock = await socketPath()
    const hub = await createIpcNotifierHub({ socketPath: sock })
    const client = createIpcNotifier({ socketPath: sock })
    const acked = new Set<string>()
    /** subscribes and waits for the hub's confirmation; frames before it on this connection have arrived */
    const barrier = async (name: string) => {
      const off = client.subscribe(name as AccountId, { type: 'account' }, (b) => acked.add(b.account))
      await waitFor(() => acked.has(name), `${name} confirmed`)
      return off
    }
    await barrier('connected')
    const late: ChangeBeacon[] = []
    client.subscribe(alice, { type: 'account' }, (b) => late.push(b))()
    await barrier('after-confirmation')
    const offAlice = await barrier('alice')
    await client.publish(beacon(3n))
    offAlice()
    await barrier('after-beacon')
    assert.deepEqual(late, [])
    await client.close()
    await hub.close()
  })

  it('the hub drops a client that sends garbage; a client drops a hub that does', async () => {
    const sock = await socketPath()
    const hub = await createIpcNotifierHub({ socketPath: sock })
    const raw = net.connect(sock)
    const closed = new Promise((resolve) => raw.once('close', resolve))
    raw.write('{"t":"pub"}\n')
    await closed
    await hub.close()

    const connections: net.Socket[] = []
    const bad = net.createServer((socket) => {
      connections.push(socket)
      socket.write('not json\n')
    })
    await new Promise<void>((resolve) => bad.listen(sock, resolve))
    const client = createIpcNotifier({ socketPath: sock, ...fast })
    await waitFor(() => connections.length >= 2, 'a reconnect after the bad frame')
    await client.close()
    for (const s of connections) s.destroy()
    await new Promise((resolve) => bad.close(resolve))
  })
})

describe('ipc notifier across processes', () => {
  it('a hub and a peer exit when the test process goes away', async () => {
    const sock = await socketPath()
    const hub = await startPeer('hub.ts', { socketPath: sock })
    const peer = await startPeer('peer.ts', { driver: 'ipc', options: { socketPath: sock } })
    for (const p of [peer, hub]) {
      // what a child sees when a failed or killed test run ends without closing it
      p.child.disconnect()
      await waitFor(() => p.child.exitCode !== null, 'exit')
    }
  })

  it('delivers between processes and across a kill -9 of the hub', async () => {
    const sock = await socketPath()
    const config = { driver: 'ipc', options: { socketPath: sock } }
    let hub = await startPeer('hub.ts', { socketPath: sock })
    const subscriber = await startPeer('peer.ts', config)
    const publisher = await startPeer('peer.ts', config)
    const resyncs = () => subscriber.got.filter((b) => b.types.length === 0).length
    const seen = (modseq: string) => subscriber.got.some((b) => b.modseq === modseq)
    const pub = (modseq: string) =>
      publisher.send({ op: 'pub', beacon: { account: 'alice', mailbox: 'INBOX', modseq, types: ['append'] } })

    subscriber.send({ op: 'sub', account: 'alice' })
    await waitFor(() => resyncs() === 1, 'subscription active')
    pub('1')
    await waitFor(() => seen('1'), 'beacon 1')

    await killHard(hub.child)
    hub = await startPeer('hub.ts', { socketPath: sock })
    await waitFor(() => resyncs() === 2, 'resync after the hub restart')
    pub('2')
    await waitFor(() => seen('2'), 'beacon 2')

    for (const p of [subscriber, publisher]) p.send({ op: 'close' })
    await Promise.all([subscriber, publisher].map((p) => new Promise((resolve) => p.child.once('exit', resolve))))
    await killHard(hub.child)
  })
})
