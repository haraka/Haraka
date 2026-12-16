import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { afterEach } from 'node:test'
import type { CertStore, ListenerName, Logger } from '#core'
import type { DriverOptions, Engine, EngineAction, RunningListener, TransportEvent } from '../../src/wire/index.ts'
import { textLogger } from '../../../../../conformance/smtp/log.ts'

const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
export const key = fs.readFileSync(path.join(fixtures, 'key.pem'))

// What the running test opened: a failing test skips its own close, and an open listener or socket keeps the file
// from exiting under `npm run ci`
const listeners = new Set<RunningListener>()
const sockets = new Set<net.Socket>()
afterEach(async () => {
  for (const s of sockets) s.destroy()
  sockets.clear()
  for (const l of listeners) await l.drain(0)
  listeners.clear()
})

/** `listener`, drained after the running test. */
export function drainedAfter(listener: RunningListener): RunningListener {
  listeners.add(listener)
  return listener
}

/** `socket`, destroyed after the running test. */
export function destroyedAfter<S extends net.Socket>(socket: S): S {
  sockets.add(socket)
  return socket
}
export const cert = fs.readFileSync(path.join(fixtures, 'cert.pem'))

export const certStore = (names: Record<string, boolean> = {}, onWatch?: (fire: () => void) => void): CertStore => ({
  name: 'fixture',
  lookup: async (servername) =>
    servername === 'missing.test' && !names[servername] ? null : { key, cert, names: ['localhost'], notAfter: 0 },
  ...(onWatch && { watch: (cb: (names: readonly string[]) => void) => onWatch(() => cb(['x'])) }),
})

export type LineEvent = { line: string } | { transport: string; name?: string; error?: string }

/**
 * A line engine that turns command words into driver actions, so each action can be tested over real sockets.
 * Everything else becomes a `{ line }` event; `submit(text)` writes `text\r\n`.
 */
export class LineEngine implements Engine<string, LineEvent> {
  #buf = ''
  #hold = false
  /** State of the last ENDLESS source. */
  endless = { pulls: 0, cancelled: false }
  /**
   * HANG (once per engine): its source waiting for data, and the cancels of that source and the one queued behind it
   * (both sources then fail to cancel).
   */
  hung = {
    waiting: Promise.withResolvers<void>(),
    cancelled: [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()] as const,
  }
  get buffered() {
    return this.#buf.length
  }
  push(bytes: Uint8Array): EngineAction<LineEvent>[] {
    this.#buf += Buffer.from(bytes).toString('latin1')
    return this.#parse()
  }
  #parse(): EngineAction<LineEvent>[] {
    const out: EngineAction<LineEvent>[] = []
    for (let nl = this.#buf.indexOf('\n'); nl >= 0 && !this.#hold; nl = this.#buf.indexOf('\n')) {
      const line = this.#buf.slice(0, nl).replace(/\r$/, '')
      this.#buf = this.#buf.slice(nl + 1)
      out.push(...this.#command(line))
    }
    return out
  }
  #command(line: string): EngineAction<LineEvent>[] {
    const [word, arg] = line.split(' ')
    const w = (text: string): EngineAction<LineEvent> => ({ type: 'write', bytes: Buffer.from(`${text}\r\n`) })
    switch (word) {
      case 'HOLD':
        this.#hold = true
        return [w('HOLDING')]
      case 'GO':
        return [{ type: 'starttls' }]
      case 'STARTTLS':
        return [w('GO'), { type: 'starttls' }]
      case 'TIMER':
        return [{ type: 'set-timer', name: 't', ms: Number(arg) }]
      case 'CLEAR':
        return [{ type: 'clear-timer', name: 't' }]
      case 'PAUSE':
        return [{ type: 'pause-reading' }, w('PAUSED')]
      case 'STREAM':
        return [
          w('BEFORE'),
          {
            type: 'write-stream',
            source: new ReadableStream({
              start(c) {
                c.enqueue(Buffer.from('s1-'))
                c.enqueue(Buffer.from('s2\r\n'))
                c.close()
              },
            }),
          },
          w('AFTER'),
        ]
      case 'BIGSTREAM':
        return [
          {
            type: 'write-stream',
            source: new ReadableStream({
              start(c) {
                c.enqueue(Buffer.alloc(3_000_000, 0x79))
                c.enqueue(Buffer.from('\r\n'))
                c.close()
              },
            }),
          },
          w('AFTER'),
        ]
      case 'SLOWSTREAM': {
        let n = 0
        return [
          {
            type: 'write-stream',
            source: new ReadableStream({
              async pull(c) {
                await new Promise((r) => setTimeout(r, 40))
                c.enqueue(Buffer.from(`slow-${++n}\r\n`))
                if (n === 4) c.close()
              },
            }),
          },
        ]
      }
      case 'ENDLESS': {
        const state = { pulls: 0, cancelled: false }
        this.endless = state
        const chunk = Buffer.alloc(64 * 1024, 0x7a)
        return [
          {
            type: 'write-stream',
            source: new ReadableStream({
              pull(c) {
                state.pulls++
                c.enqueue(chunk)
              },
              cancel() {
                state.cancelled = true
              },
            }),
          },
        ]
      }
      case 'HANG': {
        const state = this.hung
        return [
          {
            type: 'write-stream',
            source: new ReadableStream({
              pull: () => {
                state.waiting.resolve()
                return new Promise<void>(() => {})
              },
              cancel: (reason) => {
                state.cancelled[0].resolve(reason)
                // a source that fails to close: its cancel rejects, which the driver must swallow
                throw new Error('source already gone')
              },
            }),
          },
          w('QUEUED'),
          {
            type: 'write-stream',
            source: new ReadableStream({
              cancel: (reason) => {
                state.cancelled[1].resolve(reason)
                throw new Error('source already gone')
              },
            }),
          },
        ]
      }
      case 'BADSTREAM':
        return [
          {
            type: 'write-stream',
            source: new ReadableStream({
              pull(c) {
                c.error(new Error('blob store down'))
              },
            }),
          },
        ]
      case 'BIG':
        return [w('x'.repeat(Number(arg)))]
      case 'CLOSE':
        return [w('BYE'), { type: 'close' }]
      case 'COMPRESS': {
        if (arg === undefined) return [{ type: 'compress', algorithm: 'deflate' }, { type: 'close' }]
        if (arg === 'PENDING') {
          const pending = Buffer.from(this.#buf, 'latin1')
          this.#buf = ''
          return [w('DEFLATE'), { type: 'compress', algorithm: 'deflate', pending }]
        }
        return [w('DEFLATE'), { type: 'compress', algorithm: 'deflate' }]
      }
      default:
        return [{ type: 'event', event: { line } }]
    }
  }
  submit(input: string): EngineAction<LineEvent>[] {
    if (input === 'RESUME') return [{ type: 'resume-reading' }]
    if (input === 'RELEASE') {
      this.#hold = false
      return this.#parse()
    }
    return [{ type: 'write', bytes: Buffer.from(`${input}\r\n`) }]
  }
  transport(event: TransportEvent): EngineAction<LineEvent>[] {
    const ev: LineEvent = { transport: event.type }
    if (event.type === 'timer') Object.assign(ev, { name: event.name })
    if ((event.type === 'eof' || event.type === 'tls-failed') && event.error)
      Object.assign(ev, { error: event.error.message })
    return [{ type: 'event', event: ev }]
  }
}

export function driverOptions(
  over: Partial<DriverOptions> = {},
  tlsMode: 'none' | 'starttls' | 'implicit' = 'none',
): DriverOptions {
  return {
    listener: {
      name: 'test' as ListenerName,
      protocol: 'smtp',
      host: '127.0.0.1',
      port: 0,
      implicitTls: tlsMode === 'implicit',
    },
    tls: { mode: tlsMode, certStore: certStore(), handshakeTimeoutMs: 2000 },
    proxy: { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 1000 },
    timeouts: { idleMs: 5000, writeStallMs: 2000 },
    backpressure: { readHighWaterMark: 1 << 16, writeHighWaterMark: 1 << 20, corkPerTurn: true },
    logProtocol: false,
    ...over,
  }
}

export function captureLog(level: Parameters<typeof textLogger>[2] = 'debug'): { log: Logger; lines: string[] } {
  const lines: string[] = []
  return { log: textLogger((l) => lines.push(l.trimEnd()), { scope: 'worker:1' }, level), lines }
}

/** A raw client socket with helpers to read until a pattern shows up. */
export class Client {
  socket: net.Socket
  data = ''
  closed: Promise<void>
  constructor(socket: net.Socket) {
    this.socket = destroyedAfter(socket)
    this.#listen(socket)
    this.closed = new Promise((resolve) => socket.once('close', () => resolve()))
  }
  #listen(s: net.Socket) {
    s.on('data', (d) => {
      this.data += d.toString('latin1')
    })
    s.on('error', () => {})
  }
  static connect(port: number): Promise<Client> {
    return new Promise((resolve, reject) => {
      const s = net.connect({ port, host: '127.0.0.1' })
      s.once('connect', () => resolve(new Client(s)))
      s.once('error', reject)
    })
  }
  swap(s: net.Socket) {
    this.socket = destroyedAfter(s)
    this.#listen(s)
    this.closed = new Promise((resolve) => s.once('close', () => resolve()))
  }
  send(text: string | Buffer) {
    this.socket.write(text)
    return this
  }
  /** A RegExp is not accepted: a pattern like /y{3000000}/ backtracks quadratically over a partial read and hangs. */
  async until(pattern: string | ((data: string) => boolean), timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs
    const test = () => (typeof pattern === 'string' ? this.data.includes(pattern) : pattern(this.data))
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${pattern}; got ${JSON.stringify(this.data)}`)
      await new Promise((r) => setTimeout(r, 5))
    }
    return this.data
  }
}

export const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
