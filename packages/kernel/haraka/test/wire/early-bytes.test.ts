import assert from 'node:assert/strict'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { describe, it } from 'node:test'
import type { CertStore } from '#core'
import { waitFor } from '@haraka/testing'
import { createWireDriver, type ProtocolHandler } from '../../src/wire/index.ts'
import { captureLog, cert, Client, drainedAfter, driverOptions, key, type LineEvent, LineEngine } from './support.ts'

// Bytes a client sends while the server is still setting up a layer (TLS, inflate) belong to that layer: an iPhone's
// ClientHello lost this way left IMAPS in "TLS handshake timeout".

/** A certificate store that answers after `ms`, as a store doing I/O does. */
const slowStore = (ms: number): CertStore => ({
  name: 'slow',
  lookup: () =>
    new Promise((resolve) => setTimeout(() => resolve({ key, cert, names: ['localhost'], notAfter: 0 }), ms)),
})

function handler(): ProtocolHandler<string, LineEvent> {
  return {
    createEngine: () => new LineEngine(),
    onOpen: (conn) => conn.submit('HELLO'),
    onEvent: (ev, conn) => {
      if ('line' in ev) conn.submit(`echo ${ev.line}`)
    },
  }
}

async function listen(mode: 'implicit' | 'starttls', store: CertStore) {
  const opts = driverOptions({}, mode)
  const { log } = captureLog()
  const listener = await createWireDriver().listen(
    { options: { ...opts, tls: { ...opts.tls, certStore: store } }, handler: handler(), reusePort: false, backlog: 16 },
    log,
  )
  return { listener: drainedAfter(listener), port: listener.info.port }
}

describe('bytes that arrive before the next layer is attached', () => {
  it('implicit TLS: a ClientHello sent while the certificate is still loading', async () => {
    const { listener, port } = await listen('implicit', slowStore(100))
    const secure = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
    const c = new Client(secure)
    await c.until('HELLO')
    secure.destroy()
    await listener.drain(100)
  })

  it('STARTTLS: a ClientHello sent while the certificate is still loading', async () => {
    const { listener, port } = await listen('starttls', slowStore(100))
    const c = await Client.connect(port)
    await c.until('HELLO')
    c.socket.write('STARTTLS\r\n')
    await c.until('GO')
    const secure = tls.connect({ socket: c.socket, rejectUnauthorized: false })
    const s = new Client(secure)
    secure.write('ping\r\n')
    await s.until('echo ping')
    secure.destroy()
    await listener.drain(100)
  })

  it('COMPRESS: a compressed command sent right behind the OK', async () => {
    const { listener, port } = await listen('starttls', slowStore(0))
    const c = await Client.connect(port)
    await c.until('HELLO')
    const deflate = zlib.createDeflateRaw()
    const inflate = zlib.createInflateRaw()
    let plain = ''
    inflate.on('data', (d: Buffer) => {
      plain += d.toString()
    })
    c.socket.on('data', (d: Buffer) => {
      const text = d.toString('latin1')
      const at = text.indexOf('DEFLATE\r\n')
      if (at >= 0 && d.length > at + 9) inflate.write(d.subarray(at + 9))
      else if (c.data.includes('DEFLATE\r\n') && at < 0) inflate.write(d)
    })
    c.socket.write('COMPRESS 1\r\n')
    await c.until('DEFLATE')
    deflate.on('data', (d: Buffer) => c.socket.write(d))
    deflate.write('ping\r\n')
    deflate.flush(zlib.constants.Z_SYNC_FLUSH)
    await waitFor(() => plain.includes('echo ping'), 'the inflated echo')
    c.socket.destroy()
    await listener.drain(100)
  })
})

describe('protocol trace', () => {
  it('logs client lines with credentials masked, and compressed input as hex then inflated', async () => {
    const { log, lines } = captureLog('protocol')
    const listener = await createWireDriver().listen(
      {
        options: { ...driverOptions(), logProtocol: true },
        handler: {
          ...handler(),
          onEvent: (ev, conn) => {
            if (!('line' in ev)) return
            if (ev.line === 'AUTH LOGIN') conn.submit('334 UGFzc3dvcmQ6')
            else if (ev.line === 'c2VjcmV0') conn.submit('235 ok')
            else conn.submit(`echo ${ev.line}`)
          },
        },
        reusePort: false,
        backlog: 16,
      },
      log,
    )
    drainedAfter(listener)
    const c = await Client.connect(listener.info.port)
    await c.until('HELLO')
    c.socket.write('a LOGIN alice secret-pw\r\nPASS other-secret\r\n\x01\x02\r\n')
    await c.until('echo PASS')
    // a SASL exchange: the responses until the server's final reply are secrets
    c.socket.write('AUTH LOGIN\r\n')
    await c.until('334 ')
    c.socket.write('c2VjcmV0\r\n')
    await c.until('235 ')
    c.socket.write('QUIT\r\n')
    await c.until('echo QUIT')
    c.socket.write('COMPRESS 1\r\n')
    await c.until('DEFLATE')
    c.socket.write(zlib.deflateRawSync('zipped\r\n', { finishFlush: zlib.constants.Z_SYNC_FLUSH }))
    await waitFor(() => lines.some((l) => l.includes('C: zipped')), 'the inflated trace')
    const client = lines.filter((l) => l.includes(' C: ')).join('\n')
    assert.match(client, /C: a LOGIN \*\*\*/)
    assert.match(client, /C: PASS \*\*\*/)
    assert.doesNotMatch(client, /secret|c2VjcmV0/)
    assert.match(client, /C: AUTH \*\*\*\n.*C: \*\*\*\n.*C: QUIT/)
    assert.match(client, /C: \[binary\] 0102/)
    assert.match(client, /C: \[deflate \d+ bytes\] [0-9a-f]+/)
    assert.match(client, /C: zipped/)
    c.socket.end()
    const ours = await Client.connect(listener.info.port)
    await ours.until('HELLO')
    ours.socket.write('CLOSE\r\n')
    await ours.closed
    await waitFor(() => lines.filter((l) => / closed /.test(l)).length === 2, 'both closes')
    assert.ok(lines.some((l) => l.endsWith('closed by the peer')))
    assert.ok(lines.some((l) => l.endsWith('closed by us')))
    await listener.drain(100)
  })
})

describe('handshake timeouts say what arrived', () => {
  it('names a silent client and counts the bytes of a stalled ClientHello', async () => {
    const opts = driverOptions({}, 'implicit')
    const { log, lines } = captureLog()
    const listener = await createWireDriver().listen(
      {
        // long enough for the partial ClientHello to arrive first, even under load
        options: { ...opts, tls: { ...opts.tls, handshakeTimeoutMs: 1000 } },
        handler: handler(),
        reusePort: false,
        backlog: 8,
      },
      log,
    )
    drainedAfter(listener)
    const silent = await Client.connect(listener.info.port)
    const partial = await Client.connect(listener.info.port)
    partial.socket.write(Buffer.from([0x16, 0x03, 0x01]))
    await Promise.all([silent.closed, partial.closed])
    assert.ok(lines.some((l) => l.includes('the client sent nothing')))
    assert.ok(lines.some((l) => l.includes('TLS handshake timeout (read 3 bytes, wrote 0)')))
    await listener.drain(100)
  })
})
