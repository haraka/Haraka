import { createHash, randomUUID } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import type { Writable } from 'node:stream'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { AbortError } from '#core'
import { Lru } from '#core/lru'
import { addressList, inAddressList, unmapIpv4 } from '#core/public-net'
import type {
  CertStore,
  DiagnosticChannels,
  ListenerInfo,
  LogContext,
  Logger,
  ProxyInfo,
  SessionId,
  TlsCredentials,
  TlsInfo,
} from '#core'
import type {
  ConnectTarget,
  DriverConnection,
  DriverOptions,
  ListenerSpec,
  ProtocolHandler,
  RunningListener,
  TlsOptions,
  WireDriver,
} from './driver.ts'
import type { ConnectionInfo, Engine, EngineAction, TimerName, TransportEvent } from './engine.ts'
import { parseProxy } from './proxy.ts'

const EMPTY = Buffer.alloc(0)
/** COMPRESS=DEFLATE decompression bomb guard defaults: 100:1 max expansion once 1 MiB has inflated. */
const DEFAULT_MAX_INFLATE_RATIO = 100
const DEFAULT_INFLATE_MIN_BYTES = 1 << 20
const INFLATE_CHUNK_SIZE = 16_384

/** Output waiting behind a stream or a barrier (a function run once earlier writes are flushed). */
type Queued = Uint8Array | ReadableStream<Uint8Array> | (() => void)

/** Between a SASL command and the server's final reply, client lines are SASL responses (secrets): traced as `***`. */
const SASL_START = /^(?:\S+ )?(?:AUTHENTICATE|AUTH)(?: |$)/i
/** IMAP `+`, SMTP `334`, ManageSieve's quoted challenge. */
const SASL_CHALLENGE = /^(?:\+|334)(?: |$)|^"/
/** A line whose arguments are secrets (IMAP LOGIN/AUTHENTICATE, SMTP AUTH, POP3 PASS): traced up to the verb. */
const CREDENTIALS = /^((?:\S+ )?(?:LOGIN|AUTHENTICATE|AUTH|PASS)) .*/i
/** `::ffff:192.0.2.1` → `192.0.2.1`. */
export const normaliseIp = (ip: string | undefined): string => unmapIpv4(ip ?? '')

const endpoint = (ip: string | undefined, port: number | undefined) => ({ ip: normaliseIp(ip), port: port ?? 0 })

/** `server.listen` options; SO_REUSEPORT load-balances workers on Linux (00 §3.2.6), macOS refuses it (ENOTSUP). */
export function listenOptions(
  address: { readonly host: string; readonly port: number },
  spec: { readonly reusePort: boolean; readonly backlog: number },
  platform: NodeJS.Platform = process.platform,
): net.ListenOptions {
  return {
    host: address.host,
    port: address.port,
    backlog: spec.backlog,
    ...(spec.reusePort && platform === 'linux' && { reusePort: true }),
  }
}

/** Set to `1` by the supervisor in workers that each bind every port themselves (Linux, `nodes > 0`). */
export const REUSEPORT_ENV = 'HARAKA_REUSEPORT'

export const workerReusePort = (env: NodeJS.ProcessEnv = process.env): boolean => env[REUSEPORT_ENV] === '1'

/**
 * Binds a TCP server and resolves with its port. Every TCP listener of the server binds here: under a reuseport
 * supervisor one listener without SO_REUSEPORT ends every worker after the first with EADDRINUSE.
 */
export async function listenTcp(
  server: net.Server,
  address: { readonly host: string; readonly port: number },
  spec: { readonly reusePort?: boolean; readonly backlog?: number } = {},
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(
      listenOptions(address, { reusePort: spec.reusePort ?? workerReusePort(), backlog: spec.backlog ?? 511 }),
      () => {
        server.off('error', reject)
        resolve()
      },
    )
  })
  return (server.address() as net.AddressInfo).port
}

/** The key one client's connections count under: the IPv4 address, or the /64 of an IPv6 address. */
export function addressKey(ip: string): string {
  if (!net.isIPv6(ip)) return ip
  const [head = '', tail] = ip.replace(/%.*/, '').split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const missing = 8 - left.length - right.length - (right.at(-1)?.includes('.') ? 1 : 0)
  const groups = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right]
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(':')}::/64`
}

/** Contexts one listener keeps; past it the least recently used is rebuilt on its next handshake. */
const MAX_CONTEXTS = 1000

/**
 * Secure contexts from a CertStore, by the certificate the store answers with, not by the server name: every name a
 * client sends that resolves to the same certificate (all unknown names get the default) shares one context, so
 * random SNI values neither build nor keep any. Cleared when the store reports a change.
 */
export class ContextCache {
  readonly #store: CertStore
  readonly #opts: TlsOptions
  readonly #byCert = new Lru<string, tls.SecureContext>(MAX_CONTEXTS)
  /** Content ids of the credentials objects seen: a store that hands out the same object is hashed once. */
  #ids = new WeakMap<TlsCredentials, string>()

  constructor(opts: TlsOptions) {
    this.#store = opts.certStore
    this.#opts = opts
    opts.certStore.watch?.(() => {
      this.#byCert.clear()
      this.#ids = new WeakMap()
    })
  }

  async get(servername: string | null): Promise<tls.SecureContext | null> {
    const c = await this.#store.lookup(servername)
    if (c === null) return null
    // by content: a store may hand out the same certificate in a new buffer on every lookup
    let id = this.#ids.get(c)
    if (id === undefined) {
      id = createHash('sha256').update(c.key).update('\0').update(c.cert).digest('base64')
      this.#ids.set(c, id)
    }
    let ctx = this.#byCert.get(id)
    if (ctx === undefined) {
      ctx = tls.createSecureContext({
        key: typeof c.key === 'string' ? c.key : Buffer.from(c.key),
        cert: typeof c.cert === 'string' ? c.cert : Buffer.from(c.cert),
        ...(this.#opts.minVersion && { minVersion: this.#opts.minVersion }),
        ...(this.#opts.ciphers && { ciphers: this.#opts.ciphers }),
        ...(this.#opts.ca && { ca: this.#opts.ca as (string | Buffer)[] }),
      })
      this.#byCert.set(id, ctx)
    }
    return ctx
  }
}

/** The DER certificates of a detailed peer certificate, leaf first, stopping at a self-issued one. */
export function peerChain(cert: tls.DetailedPeerCertificate | undefined): Uint8Array[] {
  const chain: Uint8Array[] = []
  for (let c = cert; c?.raw && chain.length < 16; c = c.issuerCertificate) {
    chain.push(new Uint8Array(c.raw))
    if (c.issuerCertificate === c) break
  }
  return chain
}

/** OpenSSL 3.5 added ML-KEM, which the X25519MLKEM768 hybrid needs; Node linked to an older system OpenSSL lacks it. */
export function offersPqKeyExchange(openssl = process.versions.openssl): boolean {
  const [major = 0, minor = 0] = openssl.split('.').map(Number)
  return major > 3 || (major === 3 && minor >= 5)
}

/** A subject attribute with one value: a repeated one (Node gives an array) names nobody. */
const single = (value: unknown): string => (typeof value === 'string' ? value : '')

export function tlsInfo(socket: tls.TLSSocket): TlsInfo {
  const cert = socket.getPeerCertificate(true)
  const authErr = socket.authorizationError as Error | string | null | undefined
  const email = single((cert?.subject as Record<string, unknown> | undefined)?.emailAddress)
  return {
    version: socket.getProtocol() as string,
    cipher: socket.getCipher().standardName,
    group: (socket.getEphemeralKeyInfo() as { name?: string } | null)?.name ?? null,
    sni: (socket as tls.TLSSocket & { servername?: string | false }).servername || null,
    alpn: socket.alpnProtocol || null,
    verified: socket.authorized,
    verifyError: authErr ? String(authErr) : null,
    peer: cert?.fingerprint256
      ? {
          subject: single(cert.subject?.CN),
          fingerprint256: cert.fingerprint256,
          ...(email && { emailAddress: email }),
        }
      : null,
    peerChain: peerChain(cert),
    // RFC 9266 tls-exporter: 32 bytes and this label; TLS 1.3 treats an empty context as none
    exportChannelBinding: () => socket.exportKeyingMaterial(32, 'EXPORTER-Channel-Binding', EMPTY),
  }
}

interface Side {
  readonly server: boolean
  readonly tls: TlsOptions
  readonly contexts: ContextCache | null
  readonly servername?: string
}

/**
 * One engine bound to one socket. Engine events reach the handler one at a time and in order; a handler that returns
 * a promise holds later events, while bytes keep being parsed (pipelining) up to the read high-water mark.
 */
export class SocketConnection<In, Ev> implements DriverConnection<In> {
  readonly id: SessionId
  readonly info: ConnectionInfo
  readonly signal: AbortSignal
  log: Logger
  readonly #baseLog: Logger
  readonly #abort = new AbortController()
  readonly #handler: ProtocolHandler<In, Ev>
  readonly #opts: DriverOptions
  readonly #side: Side
  readonly #engine: Engine<In, Ev>
  #socket: net.Socket
  #events: Ev[] = []
  #delivering = false
  #pauses = new Set<string>()
  #timers = new Map<TimerName, NodeJS.Timeout>()
  #stall: NodeJS.Timeout | null = null
  /** Destroys a socket whose peer never finishes the close; cleared at close, or it holds the connection for its delay. */
  #endTimer: NodeJS.Timeout | null = null
  #corked = false
  #busy = false
  #queued: Queued[] = []
  /** The write-stream being sent. */
  #reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  #inflate: zlib.InflateRaw | null = null
  #deflate: zlib.DeflateRaw | null = null
  #inflateLastBytes = 0
  #inflateIn = 0
  #inflateOut = 0
  #flushQueued = false
  #inflight = 0
  #afterFlush: (() => void) | null = null
  #closing = false
  #closed = false
  #error: Error | undefined
  readonly closed: Promise<void>
  #resolveClosed!: () => void

  constructor(
    socket: net.Socket,
    info: ConnectionInfo,
    handler: ProtocolHandler<In, Ev>,
    opts: DriverOptions,
    side: Side,
    log: Logger,
    id: SessionId,
  ) {
    this.id = id
    this.info = info
    this.signal = this.#abort.signal
    this.#baseLog = log
    this.log = log.child({ conn_id: id })
    this.#handler = handler
    this.#opts = opts
    this.#side = side
    this.#socket = socket
    this.closed = new Promise((resolve) => {
      this.#resolveClosed = resolve
    })
    this.#engine = handler.createEngine(info)
    this.#attach(socket)
    if (opts.backpressure.corkPerTurn) socket.setNoDelay(true)
    socket.setTimeout(opts.timeouts.idleMs, () => this.#transport({ type: 'timer', name: 'idle' }))
  }

  #attach(socket: net.Socket): void {
    socket.once('end', this.#onEnd)
    socket.on('data', this.#onData)
    socket.on('drain', this.#onDrain)
    socket.on('error', this.#onError)
    socket.once('close', this.#onClose)
  }

  #detach(socket: net.Socket): void {
    socket.off('end', this.#onEnd)
    socket.off('data', this.#onData)
    socket.off('drain', this.#onDrain)
    socket.off('error', this.#onError)
    socket.off('close', this.#onClose)
  }

  #feedInflate(inflate: zlib.InflateRaw, chunk: Uint8Array): void {
    if (!inflate.write(chunk)) {
      this.#pause('inflate')
      inflate.once('drain', () => {
        this.#pauses.delete('inflate')
        this.#updateReading()
      })
    }
  }

  readonly #onData = (chunk: Buffer) => {
    const inflate = this.#inflate
    if (this.#tracing) this.#traceIn(chunk, inflate !== null)
    if (!inflate) {
      this.#perform(this.#engine.push(chunk))
      this.#readPressure()
    } else this.#feedInflate(inflate, chunk)
  }

  readonly #onDrain = () => {
    if (this.#stall) clearTimeout(this.#stall)
    this.#stall = null
    if (this.#pauses.delete('write')) {
      this.#updateReading()
      if (this.#events.length && !this.#delivering) {
        this.#delivering = true
        this.#pump()
      }
    }
    this.#transport({ type: 'drained' })
  }

  readonly #onError = (err: Error) => {
    this.#error ??= err
    this.log.debug(`socket error: ${err.message}`)
  }

  /** The peer ended its side (TLS close_notify and FIN, or a plain FIN): it, not we, closed the connection. */
  #peerEnded = false
  readonly #onEnd = () => {
    this.#peerEnded = true
  }

  readonly #onClose = () => {
    this.#closed = true
    this.#pauses.delete('write')
    for (const t of this.#timers.values()) clearTimeout(t)
    this.#timers.clear()
    if (this.#stall) clearTimeout(this.#stall)
    if (this.#endTimer) clearTimeout(this.#endTimer)
    this.#inflate?.destroy()
    this.#deflate?.destroy()
    this.#abort.abort(new AbortError('ABORT_DISCONNECT', 'connection closed'))
    this.#cancelStreams(this.#abort.signal.reason)
    this.#perform(this.#engine.transport(this.#error ? { type: 'eof', error: this.#error } : { type: 'eof' }))
    const by = this.#error
      ? `on error: ${this.#error.message}`
      : this.#peerEnded && !this.#closing
        ? 'by the peer'
        : 'by us'
    this.log.debug(`closed ${by}`)
    this.#settle(this.#handler.onClose?.(this, this.#error), () => this.#resolveClosed())
  }

  /** Runs the handler's `onOpen`, then lets bytes flow. */
  async open(): Promise<void> {
    await this.#handler.onOpen?.(this)
    this.#socket.resume()
  }

  submit(input: In): void {
    if (this.#closed) return
    this.#perform(this.#engine.submit(input))
    this.#readPressure()
  }

  rebind(context: Partial<LogContext>): void {
    this.log = this.#baseLog.child({ conn_id: this.id, ...context })
  }

  close(reason: string): void {
    if (this.#closing || this.#closed) return
    this.log.debug(`closing: ${reason}`)
    this.#end()
  }

  /** Aborts with `code` and destroys the socket now (drain deadline, shutdown). */
  destroy(code: 'ABORT_DRAIN' | 'ABORT_SHUTDOWN'): void {
    this.#abort.abort(new AbortError(code, 'connection aborted'))
    this.#socket.destroy()
  }

  #transport(event: TransportEvent): void {
    if (this.#closed) return
    this.#perform(this.#engine.transport(event))
  }

  #perform(actions: readonly EngineAction<Ev>[]): void {
    for (const a of actions) {
      switch (a.type) {
        case 'event':
          this.#deliver(a.event)
          break
        case 'write':
          this.#write(a.bytes)
          break
        case 'write-stream':
          this.#writeStream(a.source)
          break
        case 'starttls':
        case 'compress':
          if (this.#inflate) {
            this.log.warn(`${a.type} on a compressed connection; closing`)
            this.#socket.destroy()
          } else if (a.type === 'compress') this.#compress(a.pending)
          else if (this.#socket instanceof tls.TLSSocket) {
            this.log.warn('starttls on a TLS connection; closing')
            this.#socket.destroy()
          } else this.#whenFlushed(() => this.#starttls())
          break
        case 'pause-reading':
          this.#pauses.add('engine')
          this.#updateReading()
          break
        case 'resume-reading':
          this.#pauses.delete('engine')
          this.#updateReading()
          break
        case 'set-timer': {
          clearTimeout(this.#timers.get(a.name))
          const name = a.name
          this.#timers.set(
            name,
            setTimeout(() => {
              this.#timers.delete(name)
              this.#transport({ type: 'timer', name })
            }, a.ms),
          )
          break
        }
        case 'clear-timer':
          clearTimeout(this.#timers.get(a.name))
          this.#timers.delete(a.name)
          break
        case 'close':
          this.#end()
          break
      }
    }
  }

  #deliver(event: Ev): void {
    this.#events.push(event)
    if (this.#delivering || (!this.#closed && this.#pauses.has('write'))) return
    this.#delivering = true
    this.#pump()
  }

  #pump(): void {
    while (this.#events.length) {
      // GHSA-5qcg-jg6h-833g / v3 #3658: stop answering buffered commands while the write buffer is backed up
      if (!this.#closed && this.#pauses.has('write')) {
        this.#delivering = false
        return
      }
      const event = this.#events.shift() as Ev
      let result: unknown
      try {
        result = this.#handler.onEvent(event, this)
      } catch (err) {
        this.#crash(err)
        continue
      }
      if (result && typeof (result as Promise<void>).then === 'function') {
        ;(result as Promise<void>).then(
          () => this.#pump(),
          (err: unknown) => {
            this.#crash(err)
            this.#pump()
          },
        )
        return
      }
    }
    this.#delivering = false
  }

  #settle(result: unknown, then: () => void): void {
    if (result && typeof (result as Promise<void>).then === 'function') {
      ;(result as Promise<void>).then(then, (err: unknown) => {
        this.#crash(err)
        then()
      })
    } else then()
  }

  /** A session that throws has lost its state: the connection cannot continue. */
  #crash(err: unknown): void {
    this.log.error('protocol handler failed', err instanceof Error ? err : new Error(String(err)))
    this.#socket.destroy()
  }

  /** The inflater keeps running while only its own input is backed up, or it would never drain. */
  #updateReading(): void {
    if (this.#pauses.size) this.#socket.pause()
    else this.#socket.resume()
    if (!this.#inflate) return
    if (this.#pauses.size > (this.#pauses.has('inflate') ? 1 : 0)) this.#inflate.pause()
    else this.#inflate.resume()
  }

  #readPressure(): void {
    const over = this.#engine.buffered > this.#opts.backpressure.readHighWaterMark
    if (over === this.#pauses.has('buffer')) return
    if (over) {
      this.#pause('buffer')
      return
    }
    this.#pauses.delete('buffer')
    this.#updateReading()
  }

  /** One publish per pause: a second write over the mark finds the reason already set. */
  #pause(reason: PauseReason): void {
    if (this.#pauses.has(reason)) return
    this.#pauses.add(reason)
    if (pauseChannel.hasSubscribers)
      pauseChannel.publish({ session: this.id, side: this.#side.server ? 'inbound' : 'outbound', reason })
    this.#updateReading()
  }

  /** Writes, streams and barriers run in engine order; a running stream or barrier queues what follows it. */
  #write(bytes: Uint8Array): void {
    if (this.#closed || this.#closing) return
    if (this.#busy) this.#queued.push(bytes)
    else this.#send(bytes)
  }

  /** Inside a SASL exchange: client responses are secrets. */
  #saslTrace = false

  get #tracing(): boolean {
    return this.#opts.logProtocol && this.log.isLevelEnabled('protocol')
  }

  #traceClientText(text: string): void {
    if (this.#saslTrace) {
      this.log.protocol('C: ***')
      return
    }
    if (SASL_START.test(text)) this.#saslTrace = true
    this.log.protocol(`C: ${text.replace(CREDENTIALS, '$1 ***')}`)
  }

  #traceServerText(line: string): void {
    if (/^334(?: |$)/.test(line)) this.#saslTrace = true
    else if (!SASL_CHALLENGE.test(line)) this.#saslTrace = false
    this.log.protocol(`S: ${line}`)
  }

  /**
   * Incoming bytes at the protocol level: text lines as `C:` on server (credentials masked) or `S:` on client,
   * compressed input as hex. The inflated text is traced as it comes out of the inflater.
   */
  #traceIn(bytes: Uint8Array, compressed: boolean): void {
    const buf = Buffer.from(bytes)
    if (compressed) {
      this.log.protocol(
        `C: [deflate ${buf.length} bytes] ${buf.subarray(0, 256).toString('hex')}${buf.length > 256 ? '…' : ''}`,
      )
      return
    }
    for (let start = 0; start < buf.length; ) {
      const lf = buf.indexOf(0x0a, start)
      const end = lf < 0 ? buf.length : lf
      const raw = buf.subarray(start, buf[end - 1] === 0x0d ? end - 1 : end)
      start = end + 1
      if (raw.length === 0) continue
      const text = raw.toString('utf8')
      // binary (compressed bytes a client sent behind COMPRESS) as hex
      if (raw.some((b) => b < 0x09 || (b > 0x0d && b < 0x20)) || !Buffer.from(text).equals(raw))
        this.log.protocol(`C: [binary] ${raw.subarray(0, 256).toString('hex')}`)
      else if (this.#side.server) this.#traceClientText(text)
      else this.#traceServerText(text)
    }
  }

  #send(bytes: Uint8Array): void {
    if (this.#tracing) {
      for (const line of Buffer.from(bytes).toString('utf8').split('\r\n').slice(0, -1)) {
        if (this.#side.server) this.#traceServerText(line)
        else this.#traceClientText(line)
      }
    }
    if (this.#opts.backpressure.corkPerTurn && !this.#corked && !this.#deflate) {
      this.#corked = true
      this.#socket.cork()
      process.nextTick(() => {
        this.#corked = false
        this.#socket.uncork()
      })
    }
    this.#inflight++
    this.#out(bytes, this.#written)
    if (this.#writable.writableLength > this.#opts.backpressure.writeHighWaterMark) {
      this.#pause('write')
      this.#stall ??= setTimeout(() => {
        this.log.notice('write stalled; closing')
        this.#socket.destroy()
      }, this.#opts.timeouts.writeStallMs)
    }
  }

  /** The socket, or the compressor in front of it. */
  get #writable(): Writable {
    return this.#deflate ?? this.#socket
  }

  /** RFC 4978 §4: a sync flush ends each turn's output so every response reaches the client without waiting. */
  #out(bytes: Uint8Array, cb?: () => void): boolean {
    const deflate = this.#deflate
    if (!deflate) return this.#socket.write(bytes, cb)
    if (!this.#flushQueued) {
      this.#flushQueued = true
      process.nextTick(() => {
        this.#flushQueued = false
        deflate.flush(zlib.constants.Z_SYNC_FLUSH)
      })
    }
    return deflate.write(bytes, cb)
  }

  readonly #written = () => {
    this.#inflight--
    this.#flushed()
  }

  #flushed(): void {
    if (this.#inflight > 0 || !this.#afterFlush) return
    const fn = this.#afterFlush
    this.#afterFlush = null
    this.#busy = false
    fn()
    this.#release()
  }

  /** Runs `fn` once every earlier write has reached the socket (STARTTLS reply first, then the handshake). */
  #whenFlushed(fn: () => void): void {
    if (this.#busy) {
      this.#queued.push(fn)
      return
    }
    this.#busy = true
    if (this.#corked) {
      this.#corked = false
      this.#socket.uncork()
    }
    this.#afterFlush = fn
    this.#flushed()
  }

  #release(): void {
    while (!this.#busy && this.#queued.length) {
      const next = this.#queued.shift() as Queued
      if (next instanceof Uint8Array) this.#send(next)
      else if (typeof next === 'function') this.#whenFlushed(next)
      else this.#stream(next)
    }
  }

  #writeStream(source: ReadableStream<Uint8Array>): void {
    if (this.#busy) this.#queued.push(source)
    else this.#stream(source)
  }

  #stream(source: ReadableStream<Uint8Array>): void {
    this.#busy = true
    const reader = source.getReader()
    this.#reader = reader
    const run = async () => {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        if (this.#closed || this.#socket.destroyed) return reader.cancel()
        if (!this.#out(r.value)) await this.#drainedOrClosed()
      }
      this.#reader = null
      this.#busy = false
      this.#release()
    }
    run().catch((err: unknown) => this.#crash(err))
  }

  /**
   * A closed connection reads no more of its write-streams: the one in flight may wait on its source for ever, and
   * those queued behind it never start. Each is cancelled, so its source (a blob or file) closes.
   */
  #cancelStreams(reason: unknown): void {
    void this.#reader?.cancel(reason).catch(() => undefined)
    this.#reader = null
    for (const q of this.#queued) if (q instanceof ReadableStream) void q.cancel(reason).catch(() => undefined)
    this.#queued = []
  }

  /** A socket destroyed mid-stream never emits 'drain'; returning from the loop cancels the source. */
  #drainedOrClosed(): Promise<void> {
    const socket = this.#socket
    const writable = this.#writable
    return new Promise((resolve) => {
      const done = () => {
        writable.off('drain', done)
        socket.off('close', done)
        resolve()
      }
      writable.once('drain', done)
      socket.once('close', done)
    })
  }

  #end(): void {
    this.#closing = true
    this.#whenFlushed(() => {
      this.#writable.end()
      this.#endTimer = setTimeout(() => this.#socket.destroy(), this.#opts.timeouts.writeStallMs).unref()
    })
  }

  /** Inflate starts now, with the compressed bytes the engine already read behind the command. */
  #compress(pending: Uint8Array | undefined): void {
    const maxRatio = this.#opts.backpressure.maxInflateRatio ?? DEFAULT_MAX_INFLATE_RATIO
    const minBytes = this.#opts.backpressure.inflateMinBytes ?? DEFAULT_INFLATE_MIN_BYTES
    const windowCap = minBytes * 4
    const inflate = zlib.createInflateRaw({ chunkSize: INFLATE_CHUNK_SIZE })
    this.#inflate = inflate
    this.#inflateLastBytes = 0
    this.#inflateIn = 0
    this.#inflateOut = 0
    inflate.on('data', (chunk: Buffer) => {
      if (this.#closed) return
      const consumed = inflate.bytesWritten - this.#inflateLastBytes
      this.#inflateLastBytes = inflate.bytesWritten
      this.#inflateIn += consumed
      this.#inflateOut += chunk.byteLength
      if (maxRatio > 0 && this.#inflateOut >= minBytes && this.#inflateOut > Math.max(1, this.#inflateIn) * maxRatio) {
        const ratio = Math.round(this.#inflateOut / Math.max(1, this.#inflateIn))
        this.log.warn(
          `decompression bomb detected (${this.#inflateIn}B -> ${this.#inflateOut}B, ratio ${ratio}:1 > ${maxRatio}:1); closing`,
        )
        inflate.destroy()
        this.#socket.destroy()
        return
      }
      // Keep the ratio check responsive over long connections so early incompressible traffic cannot mask a later bomb
      if (this.#inflateOut >= windowCap) {
        this.#inflateIn = Math.max(1, this.#inflateIn >>> 1)
        this.#inflateOut >>>= 1
      }
      if (this.#tracing) this.#traceIn(chunk, false)
      this.#perform(this.#engine.push(chunk))
      this.#readPressure()
    })
    inflate.on('error', (err: Error) => {
      this.log.info(`inflate failed: ${err.message}`)
      this.#socket.destroy()
    })
    if (pending) {
      if (this.#tracing) this.#traceIn(pending, true)
      this.#feedInflate(inflate, pending)
    }
    this.#whenFlushed(() => {
      const deflate = zlib.createDeflateRaw()
      this.#socket.off('drain', this.#onDrain)
      deflate.on('drain', this.#onDrain)
      deflate.pipe(this.#socket)
      this.#deflate = deflate
      this.log.debug('COMPRESS=DEFLATE active')
      this.#transport({ type: 'compressed' })
    })
  }

  #starttls(): void {
    if (this.#closed) return
    const raw = this.#socket
    this.#detach(raw)
    raw.pause()
    raw.setTimeout(0)
    const fail = (error: Error) => {
      this.log.info(`TLS handshake failed: ${error.message}`)
      this.#transport({ type: 'tls-failed', error })
      this.#socket.destroy()
    }
    upgrade(raw, this.#side, this.#opts.tls.handshakeTimeoutMs).then(
      (secure) => {
        this.#socket = secure
        this.#attach(secure)
        secure.setTimeout(this.#opts.timeouts.idleMs, () => this.#transport({ type: 'timer', name: 'idle' }))
        const info = tlsInfo(secure)
        this.log.info(`TLS ${info.version} ${info.cipher}`)
        this.#transport({ type: 'tls-established', tls: info })
      },
      (err: Error) => {
        fail(err)
        // `fail` destroyed `raw`, which was detached for the handshake: its close event never reaches `#onClose`
        this.#onClose()
      },
    )
  }
}

/** `node:diagnostics_channel` names and messages of the wire driver (core `DiagnosticChannels` style). */
export interface WireChannels {
  /** A finished handshake: the version and the key-exchange group (X25519MLKEM768 once OpenSSL 3.5 offers it). */
  'haraka:tls:handshake': {
    readonly side: 'inbound' | 'outbound'
    readonly version: string
    readonly group: string
    readonly durationMs: number
  }
  /** A handshake that failed: the error code, `timeout`, or `closed` (the peer left first). */
  'haraka:tls:handshake:failed': {
    readonly side: 'inbound' | 'outbound'
    readonly error: string
    readonly durationMs: number
  }
  /**
   * The driver paused a socket under backpressure (an engine's own `pause-reading` is not here): `buffer` (unparsed
   * input over the read mark), `write` (output queued over the write mark) or `inflate` (COMPRESS=DEFLATE input).
   */
  'haraka:connection:pause': {
    readonly session: SessionId
    readonly side: 'inbound' | 'outbound'
    readonly reason: 'buffer' | 'write' | 'inflate'
  }
}

type PauseReason = WireChannels['haraka:connection:pause']['reason']

const handshakeChannel = diagnostics_channel.channel('haraka:tls:handshake')
const handshakeFailedChannel = diagnostics_channel.channel('haraka:tls:handshake:failed')
const refusedChannel = diagnostics_channel.channel('haraka:listener:refused')
const pauseChannel = diagnostics_channel.channel('haraka:connection:pause')

const handshakeFailed = (side: 'inbound' | 'outbound', err: Error | string, started: number) => {
  if (!started) return
  handshakeFailedChannel.publish({
    side,
    error: typeof err === 'string' ? err : ((err as { code?: string }).code ?? 'error'),
    durationMs: performance.now() - started,
  })
}

/**
 * Node asks a server socket's `server` for the OCSP response to staple (`OCSPRequest`), and reads the context a client
 * without SNI gets from its `_sharedCreds`, as a tls.Server holds it.
 */
function ocspServer(staple: NonNullable<TlsOptions['ocsp']>, defaultContext: tls.SecureContext): net.Server {
  const server = Object.assign(new EventEmitter(), { _sharedCreds: defaultContext })
  server.on('OCSPRequest', ocspListener(staple))
  return server as unknown as net.Server
}

/** A tls.Server `OCSPRequest` listener: the handshake goes on without a staple when `staple` finds none or fails. */
export function ocspListener(staple: NonNullable<TlsOptions['ocsp']>) {
  return (cert: Buffer, issuer: Buffer | null, done: (err: null, response?: Buffer) => void): void => {
    staple(cert, issuer).then(
      (res) => done(null, res ? Buffer.from(res) : undefined),
      () => done(null),
    )
  }
}

/**
 * Wraps `raw` in TLS as server or client and resolves after the handshake. `raw` must be paused: a flowing socket
 * without a 'data' listener drops what arrives while the certificate loads (a ClientHello), and the handshake times
 * out. Bytes a paused socket buffered are handed to the TLS layer when it starts reading.
 */
export async function upgrade(raw: net.Socket, side: Side, handshakeTimeoutMs = 10_000): Promise<tls.TLSSocket> {
  const opts = side.tls
  const started = handshakeChannel.hasSubscribers || handshakeFailedChannel.hasSubscribers ? performance.now() : 0
  const sideName = side.server ? 'inbound' : 'outbound'
  const alpn = opts.alpn ? { ALPNProtocols: [...opts.alpn] } : {}
  let secure: tls.TLSSocket
  if (side.server) {
    const contexts = side.contexts as ContextCache
    const secureContext = await contexts.get(null)
    if (!secureContext) throw new Error('no default certificate')
    secure = new tls.TLSSocket(raw, {
      isServer: true,
      secureContext,
      requestCert: opts.requestClientCert ?? false,
      rejectUnauthorized: false,
      ...alpn,
      ...(opts.ocsp && { server: ocspServer(opts.ocsp, secureContext) }),
      SNICallback: (name, cb) => {
        contexts.get(name).then(
          (ctx) => cb(null, ctx ?? secureContext),
          (err: Error) => cb(err),
        )
      },
    })
  } else {
    secure = tls.connect({
      socket: raw,
      // `host` names the certificate check (RFC 6125, an IP too); SNI carries host names only (RFC 6066 §3)
      ...(side.servername && { host: side.servername }),
      ...(side.servername && !net.isIP(side.servername) && { servername: side.servername }),
      rejectUnauthorized: false,
      ...(opts.ca && { ca: opts.ca as (string | Buffer)[] }),
      ...(opts.clientCert && {
        key: opts.clientCert.key as string | Buffer,
        cert: opts.clientCert.cert as string | Buffer,
      }),
      ...(opts.minVersion && { minVersion: opts.minVersion }),
      ...alpn,
    })
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      secure.destroy()
      handshakeFailed(sideName, 'timeout', started)
      // read > 0 and wrote 0: the server never answered the ClientHello
      reject(
        new Error(
          raw.bytesRead === 0
            ? 'TLS handshake timeout: the client sent nothing (it expects a greeting: set up for STARTTLS or plain text, or iOS Mail on an implicit-TLS port other than 993)'
            : `TLS handshake timeout (read ${raw.bytesRead} bytes, wrote ${raw.bytesWritten})`,
        ),
      )
    }, handshakeTimeoutMs)
    const readyEvent = side.server ? 'secure' : 'secureConnect'
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      secure.off('error', onError)
      secure.off('close', onClose)
      secure.off(readyEvent, onReady)
      fn()
    }
    const onError = (err: Error) =>
      finish(() => {
        handshakeFailed(sideName, err, started)
        reject(err)
      })
    const onClose = () =>
      finish(() => {
        handshakeFailed(sideName, 'closed', started)
        reject(new Error('TLS socket closed before handshake completed'))
      })
    const onReady = () =>
      finish(() => {
        if (started)
          handshakeChannel.publish({
            side: sideName,
            version: secure.getProtocol() as string,
            group: (secure.getEphemeralKeyInfo() as { name?: string } | null)?.name ?? 'unknown',
            durationMs: performance.now() - started,
          })
        resolve(secure)
      })
    secure.once('error', onError)
    secure.once('close', onClose)
    secure.once(readyEvent, onReady)
  })
}

export interface WireDriverOptions {
  /** Session ids; v3's uppercase UUID by default (log parsers depend on it, 01 §10 C4). */
  readonly newId?: () => SessionId
}

const defaultId = () => randomUUID().toUpperCase() as SessionId

interface Accepted {
  readonly socket: net.Socket
  readonly proxy: ProxyInfo | null
  readonly remote: { readonly ip: string; readonly port: number }
  readonly local: { readonly ip: string; readonly port: number }
}

/** Reads a PROXY header from a trusted peer; bytes after it are put back on the socket. */
export function readProxyHeader(socket: net.Socket, opts: DriverOptions['proxy']): Promise<Accepted> {
  return new Promise((resolve, reject) => {
    let buf: Buffer = EMPTY
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      fn()
    }
    const onClose = () => finish(() => reject(new Error('closed before the PROXY header')))
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      const parsed = parseProxy(buf, opts.versions)
      if (parsed.status === 'incomplete') return
      if (parsed.status === 'error') return finish(() => reject(new Error(`PROXY: ${parsed.reason}`)))
      socket.pause()
      if (parsed.consumed < buf.length) socket.unshift(buf.subarray(parsed.consumed))
      const h = parsed.header
      finish(() =>
        resolve({
          socket,
          proxy: {
            version: h.version,
            proxyIp: endpoint(socket.remoteAddress, socket.remotePort).ip,
            proxyPort: endpoint(socket.remoteAddress, socket.remotePort).port,
            tlvs: h.tlvs,
          },
          remote: h.source ?? endpoint(socket.remoteAddress, socket.remotePort),
          local: h.destination ?? endpoint(socket.localAddress, socket.localPort),
        }),
      )
    }
    const timer = setTimeout(() => finish(() => reject(new Error('PROXY header timeout'))), opts.headerTimeoutMs)
    socket.on('data', onData)
    socket.once('close', onClose)
  })
}

/** A connection over a `ConnectionLimits` cap. */
class OverLimit extends Error {}

class Listener<In, Ev> implements RunningListener {
  readonly info: ListenerInfo
  readonly #server: net.Server
  readonly #sessions = new Set<SocketConnection<In, Ev>>()
  readonly #perAddress = new Map<string, number>()
  #pending = 0

  constructor(server: net.Server, info: ListenerInfo) {
    this.#server = server
    this.info = info
  }

  get connections(): number {
    return this.#sessions.size + this.#pending
  }

  /** `key`: the address `admit` counted the connection under. */
  track(conn: SocketConnection<In, Ev>, key: string): void {
    this.#sessions.add(conn)
    conn.closed.then(() => {
      this.#sessions.delete(conn)
      this.release(key)
    })
  }

  accepting(delta: number): void {
    this.#pending += delta
  }

  /** Counts one more connection from `key`; throws `OverLimit` (counting nothing) past `max` (0: no cap). */
  admit(key: string, max: number): void {
    const n = (this.#perAddress.get(key) ?? 0) + 1
    if (max > 0 && n > max) throw new OverLimit(`${n - 1} connections from ${key} (max ${max})`)
    this.#perAddress.set(key, n)
  }

  release(key: string): void {
    const n = (this.#perAddress.get(key) ?? 1) - 1
    if (n > 0) this.#perAddress.set(key, n)
    else this.#perAddress.delete(key)
  }

  async drain(deadlineMs: number): Promise<void> {
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()))
    const timer = setTimeout(() => {
      for (const conn of this.#sessions) conn.destroy('ABORT_DRAIN')
    }, deadlineMs)
    while (this.#sessions.size) await Promise.race([...this.#sessions].map((c) => c.closed))
    clearTimeout(timer)
    await closed
  }
}

/** Binds sans-IO engines to `node:net`/`node:tls` sockets (00 §3.2.1, 08 WP9). */
export function createWireDriver(driverOpts: WireDriverOptions = {}): WireDriver {
  const newId = driverOpts.newId ?? defaultId

  return {
    async listen<In, Ev>(spec: ListenerSpec<In, Ev>, log: Logger): Promise<RunningListener> {
      const { options, handler } = spec
      const contexts = options.tls.mode === 'none' ? null : new ContextCache(options.tls)
      const trusted = addressList(options.proxy.trusted)
      const side: Side = { server: true, tls: options.tls, contexts }
      const server = net.createServer({ pauseOnConnect: true })
      const listener = new Listener<In, Ev>(server, options.listener)

      const accept = async (socket: net.Socket): Promise<void> => {
        const peer = normaliseIp(socket.remoteAddress)
        let accepted: Accepted = {
          socket,
          proxy: null,
          remote: endpoint(socket.remoteAddress, socket.remotePort),
          local: endpoint(socket.localAddress, socket.localPort),
        }
        if (options.proxy.enabled) {
          if (!inAddressList(trusted, peer)) throw new Error(`PROXY: ${peer} is not a trusted proxy`)
          socket.resume()
          accepted = await readProxyHeader(socket, options.proxy)
        }
        // counted before the TLS handshake, the costly part of a flood
        const key = addressKey(accepted.remote.ip)
        listener.admit(key, options.connections?.perIp ?? 0)
        let tracked = false
        try {
          let s: net.Socket = socket
          let tlsState: TlsInfo | null = null
          if (options.tls.mode === 'implicit') {
            // still paused: the ClientHello waits for the TLS layer (see upgrade)
            const secure = await upgrade(socket, side, options.tls.handshakeTimeoutMs)
            tlsState = tlsInfo(secure)
            s = secure
          }
          const info: ConnectionInfo = {
            remote: accepted.remote,
            local: accepted.local,
            proxy: accepted.proxy,
            tls: tlsState,
          }
          const id = newId()
          const conn = new SocketConnection(s, info, handler, options, side, log, id)
          listener.track(conn, key)
          tracked = true
          conn.log.info(
            `connect ip=${info.remote.ip} port=${info.remote.port} local=${info.local.ip}:${info.local.port}`,
          )
          await conn.open()
          s.resume()
        } catch (err) {
          if (!tracked) listener.release(key)
          throw err
        }
      }

      /** Over a cap: the protocol's refusal in plaintext (implicit TLS has no plaintext), then close. */
      const refuse = (socket: net.Socket, why: string, reason: string) => {
        log.info(`refused ${normaliseIp(socket.remoteAddress)}: ${why}`)
        if (refusedChannel.hasSubscribers)
          refusedChannel.publish({
            protocol: options.listener.protocol,
            reason,
          } satisfies DiagnosticChannels['haraka:listener:refused'])
        if (options.tls.mode === 'implicit' || !handler.refuse) {
          socket.destroy()
          return
        }
        // reading lets the peer's FIN through, so the socket closes as soon as both sides ended
        socket.resume()
        socket.end(handler.refuse())
        const timer = setTimeout(() => socket.destroy(), options.timeouts.writeStallMs).unref()
        socket.once('close', () => clearTimeout(timer))
      }

      server.on('connection', (socket) => {
        socket.on('error', () => {})
        // A peer that reset before accept has no address to name, count or check against a DNSBL.
        if (socket.remoteAddress === undefined) {
          socket.destroy()
          return
        }
        const max = options.connections?.max ?? 0
        if (max > 0 && listener.connections >= max) {
          refuse(socket, `${listener.connections} connections on the listener (max ${max})`, 'max_connections')
          return
        }
        listener.accepting(1)
        accept(socket).then(
          () => listener.accepting(-1),
          (err: Error) => {
            listener.accepting(-1)
            if (err instanceof OverLimit) refuse(socket, err.message, 'max_connections_per_ip')
            else {
              log.info(`refused ${normaliseIp(socket.remoteAddress)}: ${err.message}`)
              socket.destroy()
            }
          },
        )
      })

      const port = await listenTcp(server, options.listener, spec)
      Object.assign(listener, { info: { ...options.listener, port } })
      log.info(`listening on ${options.listener.host}:${port}`)
      return listener
    },

    async connect<In, Ev>(
      target: ConnectTarget,
      handler: ProtocolHandler<In, Ev>,
      log: Logger,
      signal?: AbortSignal,
    ): Promise<DriverConnection<In>> {
      signal?.throwIfAborted()
      const tlsOpts: TlsOptions = target.tls ?? NO_TLS
      const side: Side = { server: false, tls: tlsOpts, contexts: null, servername: target.servername ?? target.host }
      const raw = await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect({
          host: target.host,
          port: target.port,
          ...(target.localAddress && { localAddress: target.localAddress }),
        })
        const onAbort = () => socket.destroy(signal?.reason as Error)
        signal?.addEventListener('abort', onAbort, { once: true })
        socket.once('connect', () => {
          signal?.removeEventListener('abort', onAbort)
          socket.off('error', onError)
          resolve(socket)
        })
        const onError = (err: Error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
        socket.once('error', onError)
      })
      let s: net.Socket = raw
      let tlsState: TlsInfo | null = null
      if (tlsOpts.mode === 'implicit') {
        const secure = await upgrade(raw, side, tlsOpts.handshakeTimeoutMs)
        tlsState = tlsInfo(secure)
        s = secure
      }
      const info: ConnectionInfo = {
        remote: endpoint(raw.remoteAddress, raw.remotePort),
        local: endpoint(raw.localAddress, raw.localPort),
        proxy: null,
        tls: tlsState,
      }
      const options: DriverOptions = {
        listener: { name: 'outbound' as ListenerInfo['name'], protocol: 'smtp', host: '', port: 0, implicitTls: false },
        tls: tlsOpts,
        proxy: { enabled: false, versions: [], trusted: [], headerTimeoutMs: 0 },
        timeouts: { idleMs: 300_000, writeStallMs: 60_000 },
        backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
        logProtocol: false,
      }
      const conn = new SocketConnection(s, info, handler, options, side, log, newId())
      const onAbort = () => conn.destroy('ABORT_SHUTDOWN')
      signal?.addEventListener('abort', onAbort, { once: true })
      // the caller's signal can outlive this connection, and its listener would hold it
      void conn.closed.then(() => signal?.removeEventListener('abort', onAbort))
      conn.log.info(`connected to ${target.host}:${target.port}`)
      await conn.open()
      return conn
    },
  }
}

/** Outbound plaintext: the cert store is never consulted (client certificates are not offered). */
const NO_TLS: TlsOptions = { mode: 'none', certStore: { name: 'none', lookup: () => Promise.resolve(null) } }
