import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { deliver, kit } from '../mailauth/support/kit.ts'
import { clamavCheck, instream } from '../../src/clamav/index.ts'

/** EICAR, split so this file is not itself flagged. */
export const EICAR = `X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-${'STANDARD-ANTIVIRUS-TEST-FILE'}!$H+H*`

/**
 * A scripted clamd speaking INSTREAM: it checks the framing, then answers FOUND when the stream holds EICAR, OK
 * otherwise; `mode` makes it misbehave.
 */
async function fakeClamd(mode: 'ok' | 'error' | 'silent' | 'close' = 'ok', socketPath?: string) {
  const streams: Buffer[] = []
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      if (!buf.subarray(0, 10).equals(Buffer.from('zINSTREAM\0'))) return
      let at = 10
      const parts: Buffer[] = []
      while (at + 4 <= buf.length) {
        const len = buf.readUInt32BE(at)
        if (len === 0) {
          const data = Buffer.concat(parts)
          streams.push(data)
          if (mode === 'silent') return
          if (mode === 'close') return void socket.end()
          if (mode === 'error') return void socket.end('INSTREAM size limit exceeded. ERROR\0')
          return void socket.end(data.includes(Buffer.from(EICAR)) ? 'stream: Eicar-Signature FOUND\0' : 'stream: OK\0')
        }
        if (at + 4 + len > buf.length) return
        parts.push(buf.subarray(at + 4, at + 4 + len))
        at += 4 + len
      }
    })
    socket.on('error', () => undefined)
  })
  servers.push(server)
  await new Promise<void>((resolve) =>
    socketPath ? server.listen(socketPath, resolve) : server.listen(0, '127.0.0.1', resolve),
  )
  return { streams, port: socketPath ? 0 : (server.address() as net.AddressInfo).port }
}
const servers: net.Server[] = []
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clamav-test-'))
after(() => {
  for (const s of servers) s.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const cfg = (port: number, over = {}) => ({
  main: { host: '127.0.0.1', port, socket: null, timeout: 2000, max_size: 1 << 20, ...over },
})
const MSG = (body: string) => `From: <a@x.test>\r\nSubject: t\r\n\r\n${body}\r\n`

describe('clamav check (clamd INSTREAM)', () => {
  it('rejects EICAR with 554 5.7.1 and passes clean mail', async () => {
    const clamd = await fakeClamd()
    const k = kit({}, [{ definition: clamavCheck, config: cfg(clamd.port) }])
    const bad = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG(EICAR) })
    assert.deepEqual(bad.txn.results.get('clamav')?.virus, 'Eicar-Signature')
    assert.deepEqual(
      [bad.dataPost.decision?.action, (bad.dataPost.decision as { code?: number }).code],
      ['reject', 554],
    )
    const good = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG('hello') })
    assert.equal(good.txn.results.get('clamav')?.result, 'clean')
    assert.equal(good.dataPost.decision, undefined)
    assert.match(clamd.streams[1]?.toString() ?? '', /Subject: t/)
  })

  it('tempfails when clamd errs, is down, closes early or times out; skips a large message', async () => {
    for (const mode of ['error', 'close', 'silent'] as const) {
      const clamd = await fakeClamd(mode)
      const k = kit({}, [{ definition: clamavCheck, config: cfg(clamd.port, { timeout: 200 }) }])
      const r = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG('x') })
      assert.equal(r.txn.results.get('clamav')?.result, 'error', mode)
      assert.equal(r.dataPost.decision?.action, 'tempfail')
    }
    const down = kit({}, [{ definition: clamavCheck, config: cfg(1) }])
    assert.equal(
      (await deliver(down, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG('x') })).txn.results.get('clamav')?.result,
      'error',
    )
    const big = kit({}, [{ definition: clamavCheck, config: cfg(1, { max_size: 5 }) }])
    assert.equal(
      (await deliver(big, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG('x') })).txn.results.get('clamav')?.result,
      'skipped',
    )
  })

  it('streams a large message with backpressure, and gives up mid-stream on a timeout', async () => {
    const clamd = await fakeClamd()
    const chunk = new Uint8Array(1 << 20)
    const big = (n: number) =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (n-- > 0) c.enqueue(chunk)
          else c.close()
        },
      })
    assert.deepEqual(await instream({ host: '127.0.0.1', port: clamd.port }, big(16), 10_000), { result: 'clean' })
    assert.equal(clamd.streams[0]?.length, 16 << 20)
    const r = await instream({ host: '127.0.0.1', port: clamd.port }, big(64), 1)
    assert.equal(r.result, 'error')
  })

  it('talks to a unix socket, and stops on abort', async () => {
    const sock = path.join(dir, 'clamd.sock')
    await fakeClamd('ok', sock)
    const k = kit({}, [{ definition: clamavCheck, config: cfg(0, { socket: sock }) }])
    const r = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG(EICAR) })
    assert.equal(r.txn.results.get('clamav')?.result, 'virus')
    const silent = await fakeClamd('silent')
    const ac = new AbortController()
    const pending = instream({ host: '127.0.0.1', port: silent.port }, new Blob(['x']).stream(), 5000, ac.signal)
    ac.abort()
    assert.deepEqual(await pending, { result: 'error', error: 'aborted' })
    const failing = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error('read failed'))
      },
    })
    assert.deepEqual(await instream({ host: '127.0.0.1', port: silent.port }, failing, 5000), {
      result: 'error',
      error: 'read failed',
    })
  })

  it('releases the body when a scan ends while clamd is not reading, and honours an aborted signal at once', async () => {
    const stalled = net.createServer((socket) => {
      socket.pause()
      socket.on('error', () => undefined)
    })
    servers.push(stalled)
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve))
    const port = (stalled.address() as net.AddressInfo).port
    let cancelled = false
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(1 << 20))
      },
      cancel() {
        cancelled = true
      },
    })
    assert.equal((await instream({ host: '127.0.0.1', port }, endless, 100)).result, 'error')
    await waitFor(() => cancelled, 'the body stream to be cancelled')
    const started = Date.now()
    const r = await instream({ host: '127.0.0.1', port }, new Blob(['x']).stream(), 5000, AbortSignal.abort())
    assert.deepEqual(r, { result: 'error', error: 'aborted' })
    assert.ok(Date.now() - started < 1000)
  })

  it('rejects an oversized reply from clamd without buffering unboundedly', async () => {
    const rogue = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write('A'.repeat(128 * 1024))
        socket.end()
      })
      socket.on('error', () => undefined)
    })
    servers.push(rogue)
    await new Promise<void>((resolve) => rogue.listen(0, '127.0.0.1', resolve))
    const port = (rogue.address() as net.AddressInfo).port
    const r = await instream({ host: '127.0.0.1', port }, new Blob(['hi']).stream(), 5000)
    assert.equal(r.result, 'error')
    assert.match(r.result === 'error' ? r.error : '', /too large|limit/i)
  })
})
