import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import { describe, it } from 'node:test'
import zlib from 'node:zlib'
import { waitFor } from '@haraka/testing'
import {
  createWireDriver,
  type DriverConnection,
  type DriverOptions,
  type ProtocolHandler,
} from '../../src/wire/index.ts'
import {
  captureLog,
  cert,
  destroyedAfter,
  drainedAfter,
  driverOptions,
  type LineEvent,
  LineEngine,
  tick,
} from './support.ts'

interface Server {
  readonly port: number
  readonly events: LineEvent[]
  readonly engines: LineEngine[]
  readonly conns: DriverConnection<string>[]
  readonly lines: string[]
  close(): Promise<void>
}

async function serve(
  over: Partial<DriverOptions> = {},
  tlsMode: 'none' | 'starttls' | 'implicit' = 'none',
): Promise<Server> {
  const events: LineEvent[] = []
  const engines: LineEngine[] = []
  const conns: DriverConnection<string>[] = []
  const handler: ProtocolHandler<string, LineEvent> = {
    createEngine: () => {
      const e = new LineEngine()
      engines.push(e)
      return e
    },
    onOpen: (conn) => {
      conns.push(conn)
      conn.submit('HELLO')
    },
    onEvent: (ev, conn) => {
      events.push(ev)
      if ('line' in ev) conn.submit(`echo ${ev.line}`)
    },
  }
  const { log, lines } = captureLog()
  const listener = await createWireDriver().listen(
    { options: driverOptions(over, tlsMode), handler, reusePort: false, backlog: 16 },
    log,
  )
  drainedAfter(listener)
  return { port: listener.info.port, events, engines, conns, lines, close: () => listener.drain(100) }
}

/** A client that speaks plain text until `deflate()`, then RFC 4978 raw DEFLATE with a sync flush per send. */
class Peer {
  socket: net.Socket
  plain = ''
  text = ''
  /** Compressed bytes received. */
  received = 0
  /** The server finished its DEFLATE stream before closing. */
  ended = false
  closed: Promise<void>
  #z: { inflate: zlib.InflateRaw; deflate: zlib.DeflateRaw } | null = null

  constructor(socket: net.Socket) {
    this.socket = destroyedAfter(socket)
    this.closed = this.#listen(socket)
  }

  static async connect(p: number, implicitTls = false): Promise<Peer> {
    const socket = implicitTls
      ? tls.connect({ port: p, host: '127.0.0.1', servername: 'localhost', ca: [cert], rejectUnauthorized: false })
      : net.connect({ port: p, host: '127.0.0.1' })
    await new Promise((resolve, reject) => {
      socket.once(implicitTls ? 'secureConnect' : 'connect', resolve)
      socket.once('error', reject)
    })
    return new Peer(socket)
  }

  #listen(s: net.Socket): Promise<void> {
    s.on('data', (d: Buffer) => {
      if (!this.#z) {
        this.plain += d.toString('latin1')
        return
      }
      this.received += d.length
      this.#z.inflate.write(d)
    })
    s.on('error', () => {})
    return new Promise((resolve) => s.once('close', () => resolve()))
  }

  async starttls(): Promise<void> {
    const secure = tls.connect({ socket: this.socket, servername: 'localhost', ca: [cert], rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    this.socket = destroyedAfter(secure)
    this.closed = this.#listen(secure)
  }

  deflate(): void {
    const inflate = zlib.createInflateRaw()
    const deflate = zlib.createDeflateRaw()
    inflate.on('data', (d: Buffer) => {
      this.text += d.toString('latin1')
    })
    inflate.on('end', () => {
      this.ended = true
    })
    inflate.on('error', () => {})
    this.closed = this.closed.then(
      () =>
        new Promise<void>((resolve) => {
          inflate.once('close', resolve)
          inflate.end()
        }),
    )
    deflate.on('data', (d: Buffer) => this.socket.write(d))
    this.#z = { inflate, deflate }
  }

  send(text: string | Buffer): this {
    if (!this.#z) this.socket.write(text)
    else {
      this.#z.deflate.write(text)
      this.#z.deflate.flush(zlib.constants.Z_SYNC_FLUSH)
    }
    return this
  }

  async until(want: string | ((text: string) => boolean), timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    const field = () => (this.#z ? this.text : this.plain)
    const ok = () => (typeof want === 'string' ? field().includes(want) : want(field()))
    while (!ok()) {
      if (Date.now() > deadline)
        throw new Error(`timeout waiting for ${want}; got ${JSON.stringify(field().slice(-200))}`)
      await tick(5)
    }
  }

  /** Sends COMPRESS ON in plain text and switches once the server's DEFLATE line is read. */
  async compress(): Promise<void> {
    this.send('COMPRESS ON\r\n')
    await this.until('DEFLATE\r\n')
    this.deflate()
  }
}

const transports = (s: Server, type: string) => s.events.filter((e) => 'transport' in e && e.transport === type).length

describe('wire driver: COMPRESS=DEFLATE (RFC 4978)', () => {
  it('deflates both directions after the reply, flushing every turn, through streams and the close', async () => {
    const s = await serve()
    const c = await Peer.connect(s.port)
    await c.until('HELLO\r\n')
    await c.compress()
    c.send('one\r\ntwo\r\n')
    await c.until('echo two\r\n')
    assert.equal(c.text, 'echo one\r\necho two\r\n')
    assert.equal(transports(s, 'compressed'), 1)
    c.send('STREAM\r\nSTREAM\r\n')
    await c.until((t) => t.endsWith('AFTER\r\nBEFORE\r\ns1-s2\r\nAFTER\r\n'))
    assert.match(c.text, /two\r\nBEFORE\r\ns1-s2\r\nAFTER\r\nBEFORE/)
    const before = c.received
    c.send('BIG 200000\r\n')
    await c.until((t) => t.endsWith(`${'x'.repeat(200_000)}\r\n`))
    assert.ok(c.received - before < 2000, `200 kB of x took ${c.received - before} bytes`)
    c.send('CLOSE\r\n')
    await c.closed
    assert.match(c.text, /BYE\r\n$/)
    assert.equal(c.ended, true)
    await s.close()
  })

  it('compresses write-stream sources and keeps write backpressure behind the compressor', async () => {
    const s = await serve({
      backpressure: { readHighWaterMark: 1 << 16, writeHighWaterMark: 1 << 16, corkPerTurn: false },
    })
    const c = await Peer.connect(s.port)
    await c.compress()
    c.send('BIGSTREAM\r\n')
    await c.until((t) => t.endsWith('\r\nAFTER\r\n'))
    assert.equal(c.text.length, 3_000_000 + 9)
    c.send('BIG 3000000\r\n')
    await c.until((t) => t.length === 3_000_009 + 3_000_002)
    await waitFor(() => transports(s, 'drained') >= 1, 'a drained event')
    c.socket.destroy()
    await s.close()
  })

  it('bounds inflated input while reading is paused, then resumes', async () => {
    const s = await serve()
    const c = await Peer.connect(s.port)
    await c.compress()
    c.send('HOLD\r\n')
    await c.until('HOLDING\r\n')
    const lines = Array.from({ length: 4000 }, () => crypto.randomBytes(256).toString('base64'))
    c.send(`${lines.join('\r\n')}\r\n`)
    await tick(200)
    const engine = s.engines[0] as LineEngine
    assert.ok(engine.buffered < 1 << 18, `buffered ${engine.buffered} while held`)
    s.conns[0]?.submit('RELEASE')
    await c.until(`echo ${lines.at(-1)}\r\n`)
    assert.equal(c.text.split('\r\n').filter((l) => l.startsWith('echo ')).length, lines.length)
    c.socket.destroy()
    await s.close()
  })

  it('works after STARTTLS and over implicit TLS', async () => {
    const s = await serve({}, 'starttls')
    const c = await Peer.connect(s.port)
    c.send('STARTTLS\r\n')
    await c.until('GO\r\n')
    await c.starttls()
    await c.compress()
    c.send('secret\r\n')
    await c.until('echo secret\r\n')
    c.socket.destroy()
    await s.close()

    const i = await serve({}, 'implicit')
    const d = await Peer.connect(i.port, true)
    await d.until('HELLO\r\n')
    await d.compress()
    d.send('CLOSE\r\n')
    await d.closed
    assert.equal(d.text, 'BYE\r\n')
    await i.close()
  })

  it('closes on a corrupt stream, a second COMPRESS, or STARTTLS under compression', async () => {
    for (const next of [Buffer.from([0xff, 0xff, 0xff, 0xff]), 'COMPRESS ON\r\n', 'STARTTLS\r\n']) {
      const s = await serve({}, 'starttls')
      const c = await Peer.connect(s.port)
      await c.compress()
      if (Buffer.isBuffer(next)) c.socket.write(next)
      else c.send(next)
      await c.closed
      await tick(20)
      const want = Buffer.isBuffer(next) ? /inflate failed/ : /on a compressed connection; closing/
      assert.ok(
        s.lines.some((l) => want.test(l) && l.includes(`[${s.conns[0]?.id}]`)),
        s.lines.join('\n'),
      )
      await s.close()
    }
  })

  it('compresses after a close that follows COMPRESS in the same turn', async () => {
    const s = await serve()
    const c = await Peer.connect(s.port)
    await c.until('HELLO\r\n')
    c.deflate()
    c.socket.write('COMPRESS\r\n')
    await c.closed
    assert.equal(c.ended, true)
    await s.close()
  })

  it('keeps engine order across streams and barriers', async () => {
    const s = await serve()
    const c = await Peer.connect(s.port)
    c.send('STREAM\r\nSTREAM\r\nCLOSE\r\n')
    await c.closed
    assert.equal(c.plain, 'HELLO\r\nBEFORE\r\ns1-s2\r\nAFTER\r\nBEFORE\r\ns1-s2\r\nAFTER\r\nBYE\r\n')

    const d = await Peer.connect(s.port)
    d.send('STREAM\r\nCOMPRESS ON\r\n')
    await d.until('DEFLATE\r\n')
    assert.equal(d.plain, 'HELLO\r\nBEFORE\r\ns1-s2\r\nAFTER\r\nDEFLATE\r\n')
    d.deflate()
    d.send('CLOSE\r\n')
    await d.closed
    assert.equal(d.text, 'BYE\r\n')
    assert.equal(d.ended, true)
    await s.close()
  })
  it('aborts a raw-DEFLATE decompression bomb with bounded memory while allowing legitimate compressible traffic', async () => {
    // 1. Decompression bomb: ~50 KiB compressed zeros -> 50 MiB uncompressed (production 1 MiB readHighWaterMark)
    const bomb = zlib.deflateRawSync(Buffer.alloc(50 * 1024 * 1024), { level: 9 })
    assert.ok(bomb.length < 64 * 1024, `expected compact bomb, got ${bomb.length} bytes`)
    const s = await serve({
      backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
    })
    let inflatedBytes = 0
    const origPush = LineEngine.prototype.push
    LineEngine.prototype.push = function (bytes: Uint8Array) {
      inflatedBytes += bytes.byteLength
      return origPush.call(this, bytes)
    }
    try {
      const c = await Peer.connect(s.port)
      await c.until('HELLO\r\n')
      await c.compress()
      c.socket.write(bomb)
      await c.closed
      await tick(20)
      assert.ok(inflatedBytes < 2 * 1024 * 1024, `decompression bomb inflated ${inflatedBytes} bytes before aborting`)
      assert.ok(
        s.lines.some((l) => /decompression bomb/i.test(l) && l.includes(`[${s.conns[0]?.id}]`)),
        s.lines.join('\n'),
      )
    } finally {
      LineEngine.prototype.push = origPush
      await s.close()
    }

    // 2. Legitimate highly-compressible IMAP-style traffic (200 KiB repeated ASCII text) succeeds
    const s2 = await serve({
      backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
    })
    const c2 = await Peer.connect(s2.port)
    try {
      await c2.until('HELLO\r\n')
      await c2.compress()
      const line = 'hello world '.repeat(20)
      const payload = `${line}\r\n`.repeat(850) // ~205 KiB repeated ASCII
      assert.ok(payload.length > 200 * 1024)
      c2.send(payload)
      c2.send('DONE\r\n')
      await c2.until('echo DONE\r\n')
      assert.equal(c2.text.split('\r\n').filter((l) => l === `echo ${line}`).length, 850)
      c2.send('CLOSE\r\n')
      await c2.closed
    } finally {
      c2.socket.destroy()
      await s2.close()
    }
  })

  it('aborts a decompression bomb hidden in pending bytes behind COMPRESS and slides the ratio window', async () => {
    const lineBomb = zlib.deflateRawSync(Buffer.from(`${'0'.repeat(1022)}\r\n`.repeat(20 * 1024)), { level: 9 })
    const s = await serve({
      backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
    })
    const c = await Peer.connect(s.port)
    try {
      await c.until('HELLO\r\n')
      // Send COMPRESS PENDING followed immediately by the bomb in the same TCP write (pending bytes path)
      c.socket.write(Buffer.concat([Buffer.from('COMPRESS PENDING\r\n'), lineBomb]))
      await c.closed
      await tick(20)
      assert.ok(
        s.lines.some((l) => /decompression bomb/i.test(l) && l.includes(`[${s.conns[0]?.id}]`)),
        s.lines.join('\n'),
      )
    } finally {
      c.socket.destroy()
      await s.close()
    }

    // Sliding window: early incompressible traffic cannot mask a later bomb
    const s2 = await serve({
      backpressure: {
        readHighWaterMark: 1 << 20,
        writeHighWaterMark: 1 << 20,
        corkPerTurn: true,
        inflateMinBytes: 64 * 1024,
        maxInflateRatio: 50,
      },
    })
    const c2 = await Peer.connect(s2.port)
    try {
      await c2.until('HELLO\r\n')
      await c2.compress()
      // Send > 256 KiB (windowCap = 4 * 64 KiB) of incompressible random base64 lines first
      const randomLines = Array.from({ length: 400 }, () => crypto.randomBytes(512).toString('base64'))
      c2.send(`${randomLines.join('\r\n')}\r\n`)
      await c2.until(`echo ${randomLines.at(-1)}\r\n`)
      // Now send a bomb — the halved window still catches it
      c2.socket.write(lineBomb)
      await c2.closed
      await tick(20)
      assert.ok(
        s2.lines.some((l) => /decompression bomb/i.test(l) && l.includes(`[${s2.conns[0]?.id}]`)),
        s2.lines.join('\n'),
      )
    } finally {
      c2.socket.destroy()
      await s2.close()
    }
  })
})
