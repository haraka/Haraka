import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { after, before, describe, it } from 'node:test'
import zlib from 'node:zlib'
import type { ListenerName } from 'haraka/core'
import { waitFor } from '@haraka/testing'
import type { DriverOptions } from 'haraka/wire'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const listener = (): Partial<DriverOptions> => ({
  listener: { name: 'imap' as ListenerName, protocol: 'imap', host: '127.0.0.1', port: 0, implicitTls: false },
})

/**
 * Sits between a plain-text RawImap and the server and takes over the server leg: `starttls()` wraps it in TLS and
 * `compress()` switches it to RFC 4978 raw DEFLATE, so the server under test sees a real TLS and DEFLATE client.
 */
class ServerLeg {
  readonly port: number
  /** Bytes from the server after `compress()`, before and after inflating. */
  received = 0
  inflated = 0
  /** The server ended its DEFLATE stream before the connection closed. */
  ended = false
  #up!: net.Socket
  #down!: net.Socket
  #z: { inflate: zlib.InflateRaw; deflate: zlib.DeflateRaw } | null = null

  private constructor(p: number) {
    this.port = p
  }

  static async open(target: number): Promise<ServerLeg> {
    const server = net.createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const leg = new ServerLeg((server.address() as net.AddressInfo).port)
    server.once('connection', (down) => {
      server.close()
      leg.#down = down
      down.on('error', () => {})
      down.on('data', (d: Buffer) => leg.#toServer(d))
      down.on('close', () => leg.#up.destroy())
      leg.#attach(net.connect(target, '127.0.0.1'))
    })
    return leg
  }

  #attach(up: net.Socket): void {
    this.#up = up
    up.on('error', () => {})
    up.on('data', (d: Buffer) => {
      if (!this.#z) return this.#down.write(d)
      this.received += d.length
      this.#z.inflate.write(d)
    })
    up.on('close', () => {
      this.#z?.inflate.end()
      this.#z?.inflate.once('close', () => this.#down.destroy())
      if (!this.#z) this.#down.destroy()
    })
  }

  #toServer(d: Buffer): void {
    if (!this.#z) this.#up.write(d)
    else {
      this.#z.deflate.write(d)
      this.#z.deflate.flush(zlib.constants.Z_SYNC_FLUSH)
    }
  }

  async starttls(): Promise<void> {
    const raw = this.#up
    raw.removeAllListeners('data')
    raw.removeAllListeners('close')
    const secure = tls.connect({ socket: raw, servername: 'localhost', rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    this.#attach(secure)
  }

  compress(): void {
    const inflate = zlib.createInflateRaw()
    const deflate = zlib.createDeflateRaw()
    inflate.on('data', (d: Buffer) => {
      this.inflated += d.length
      this.#down.write(d)
    })
    inflate.on('end', () => {
      this.ended = true
    })
    inflate.on('error', () => {})
    deflate.on('data', (d: Buffer) => this.#up.write(d))
    this.#z = { inflate, deflate }
  }
}

/** Login, COMPRESS DEFLATE, and the client side of the switch. */
async function compressed(server: TestServer): Promise<{ c: RawImap; leg: ServerLeg }> {
  const leg = await ServerLeg.open(server.port)
  const c = new RawImap(leg.port)
  await c.greeting
  assert.match((await c.run('LOGIN alice pw')).at(-1) as string, /OK \[CAPABILITY [^\]]* COMPRESS=DEFLATE/)
  assert.match((await c.run('COMPRESS DEFLATE')).at(-1) as string, /^T\d+ OK/)
  leg.compress()
  return { c, leg }
}

const WORDS = 'the quick brown fox jumps over lazy dog mail server message header body folder inbox draft sent'.split(
  ' ',
)

/** About `size` bytes of 76-column text, like a long plain-text mail. */
function prose(size: number): string {
  const lines: string[] = []
  let total = 0
  while (total < size) {
    let line = ''
    while (line.length < 70) line += `${WORDS[crypto.randomInt(WORDS.length)]} `
    lines.push(line.trimEnd())
    total += line.length + 1
  }
  return lines.join('\r\n')
}

/** About `size` bytes of base64 attachment (random, so it barely compresses). */
const attachment = (size: number) =>
  (
    crypto
      .randomBytes((size * 3) / 4)
      .toString('base64')
      .match(/.{1,76}/g) as string[]
  ).join('\r\n')

const message = (subject: string, body: string) =>
  `From: a@example.com\r\nTo: alice@example.com\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\n\r\n${body}\r\n`

describe('imap COMPRESS=DEFLATE (RFC 4978) over the wire driver', () => {
  let server: TestServer
  before(async () => {
    server = await startImap({ driver: listener() })
  })
  after(() => server.close())

  it('advertises COMPRESS=DEFLATE after login until it is active, then refuses a second COMPRESS', async () => {
    const { c, leg } = await compressed(server)
    const caps = await c.run('CAPABILITY')
    assert.doesNotMatch(caps[0] as string, /COMPRESS=DEFLATE/)
    assert.match(caps[0] as string, /^\* CAPABILITY /)
    assert.match((await c.run('COMPRESS DEFLATE')).at(-1) as string, /^T\d+ NO \[COMPRESSIONACTIVE\]/)
    assert.match((await c.run('LOGOUT'))[0] as string, /^\* BYE/)
    await c.closed
    assert.equal(leg.ended, true)
  })

  it('selects, appends and fetches 1 MB bodies deflated', async (t) => {
    const { c, leg } = await compressed(server)
    assert.ok((await c.run('SELECT INBOX')).at(-1)?.match(/OK \[READ-WRITE\]/))
    const bodies = { prose: message('prose', prose(1 << 20)), attachment: message('attachment', attachment(1 << 20)) }
    for (const [name, body] of Object.entries(bodies)) {
      const app = await c.run('APPEND INBOX', body)
      assert.match(app.at(-1) as string, /OK \[APPENDUID \d+ (\d+)\]/)
      const uid = (app.at(-1) as string).match(/APPENDUID \d+ (\d+)/)?.[1]
      const before = { received: leg.received, inflated: leg.inflated, cpu: process.cpuUsage(), at: performance.now() }
      const f = await c.run(`UID FETCH ${uid} BODY.PEEK[]`)
      const ms = performance.now() - before.at
      const cpu = process.cpuUsage(before.cpu)
      assert.ok((f[0] as string).endsWith(`${body})`), `${name} body round-trips`)
      const wire = leg.received - before.received
      const plain = leg.inflated - before.inflated
      t.diagnostic(
        `${name}: FETCH ${plain} B as ${wire} B (ratio ${(plain / wire).toFixed(2)}), ${ms.toFixed(1)} ms, ` +
          `cpu ${((cpu.user + cpu.system) / 1000).toFixed(1)} ms (server and client, one process)`,
      )
      assert.ok(wire < plain, `${name} shrinks`)
    }
    c.close()
  })

  it('inflates a command the client sent right behind COMPRESS, in the same read (iOS Mail)', async () => {
    const socket = net.connect(server.port, '127.0.0.1')
    let plain = ''
    let compressed: zlib.InflateRaw | null = null
    socket.on('data', (d: Buffer) => {
      if (compressed) return void compressed.write(d)
      plain += d.toString('latin1')
      const ok = plain.indexOf('b OK')
      if (ok < 0) return
      const end = plain.indexOf('\r\n', ok) + 2
      compressed = zlib.createInflateRaw()
      compressed.on('data', (z: Buffer) => {
        plain += z.toString('latin1')
      })
      compressed.write(Buffer.from(plain.slice(end), 'latin1'))
      plain = plain.slice(0, end)
    })
    const until = (text: string) => waitFor(() => plain.includes(text), JSON.stringify(text))
    await until('* OK')
    socket.write('a LOGIN alice pw\r\n')
    await until('a OK')
    const behind = zlib.deflateRawSync('c NOOP\r\n', { finishFlush: zlib.constants.Z_SYNC_FLUSH })
    socket.write(Buffer.concat([Buffer.from('b COMPRESS DEFLATE\r\n'), behind]))
    await until('c OK')
    socket.destroy()
  })

  it('pushes an IDLE update promptly: each response is sync-flushed', async (t) => {
    const { c } = await compressed(server)
    await c.run('SELECT INBOX')
    c.socket.write('I1 IDLE\r\n')
    assert.match((await c.waitLine(2000)) as string, /^\+ /)
    const other = new RawImap(server.port)
    await other.greeting
    await other.run('LOGIN alice pw')
    const at = performance.now()
    await other.run('APPEND INBOX', message('idle', 'ping'))
    const update = await c.waitLine(10_000)
    t.diagnostic(`IDLE update ${(performance.now() - at).toFixed(1)} ms after the APPEND was sent`)
    assert.match(update as string, /^\* \d+ EXISTS$/)
    c.socket.write('DONE\r\n')
    let done = await c.waitLine(1000)
    while (done?.startsWith('*')) done = await c.waitLine(1000)
    assert.match(done as string, /^I1 OK/)
    other.close()
    c.close()
  })
})

describe('imap COMPRESS=DEFLATE after STARTTLS', () => {
  const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
  const cert = {
    key: fs.readFileSync(path.join(fixtures, 'key.pem')),
    cert: fs.readFileSync(path.join(fixtures, 'cert.pem')),
  }
  let server: TestServer
  before(async () => {
    server = await startImap({
      settings: { starttls: true, loginRequiresTls: true },
      driver: {
        ...listener(),
        tls: {
          mode: 'starttls',
          certStore: { name: 'fixture', lookup: async () => ({ ...cert, names: ['localhost'], notAfter: 0 }) },
          handshakeTimeoutMs: 2000,
        },
      },
    })
  })
  after(() => server.close())

  it('negotiates TLS, logs in, compresses and fetches', async () => {
    const leg = await ServerLeg.open(server.port)
    const c = new RawImap(leg.port)
    assert.match(await c.greeting, /STARTTLS/)
    assert.match((await c.run('STARTTLS')).at(-1) as string, /^T\d+ OK/)
    await leg.starttls()
    assert.match((await c.run('LOGIN alice pw')).at(-1) as string, /OK/)
    assert.match((await c.run('COMPRESS DEFLATE')).at(-1) as string, /^T\d+ OK/)
    leg.compress()
    const body = message('tls', prose(200_000))
    await c.run('APPEND INBOX', body)
    await c.run('SELECT INBOX')
    const f = await c.run('FETCH 1 BODY.PEEK[]')
    assert.ok((f[0] as string).endsWith(`${body})`))
    assert.ok(leg.received < leg.inflated / 2)
    assert.match((await c.run('LOGOUT'))[0] as string, /^\* BYE/)
    await c.closed
    assert.equal(leg.ended, true)
  })
})
