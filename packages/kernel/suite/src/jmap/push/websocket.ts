import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { type IncomingHttpHeaders, type IncomingMessage, STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'

/** RFC 6455 §1.3. */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_MESSAGE_BYTES = 10 * 1024 * 1024
const CLOSE_TIMEOUT_MS = 5000

const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

/** RFC 6455 §7.4.1 status codes used here. */
export const CloseCode = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  unsupportedData: 1003,
  noStatus: 1005,
  abnormal: 1006,
  invalidPayload: 1007,
  policyViolation: 1008,
  tooBig: 1009,
  internalError: 1011,
} as const

export interface UpgradeOptions {
  /** Subprotocols the server supports. The first one the client offered is chosen, in the client's order. */
  protocols: readonly string[]
  maxMessageBytes?: number
  /** Sends a ping this often; a connection that has not answered the previous ping by then is dropped. */
  pingIntervalMs?: number
  /** Seam for the ping clock: calls `tick` every `ms` until the returned stop function runs. Default `setInterval`. */
  pingTimer?: (tick: () => void, ms: number) => () => void
  /** Refuse the handshake when no offered subprotocol is supported (RFC 8887 §4.2 needs "jmap"). */
  requireProtocol?: boolean
  /** How long to wait for the peer to finish the closing handshake before destroying the socket. Default 5 s. */
  closeTimeoutMs?: number
  /** Octets left unread by the peer past which a `send` fails the connection (1008). Default: no bound. */
  maxBufferedBytes?: number
}

export type Handshake =
  | { ok: true; protocol: string; headers: Record<string, string> }
  | { ok: false; status: 400 | 426; reason: string; headers: Record<string, string> }

export function acceptKey(key: string): string {
  return createHash('sha1')
    .update(key + GUID)
    .digest('base64')
}

function tokens(value: string | string[] | undefined): string[] {
  const joined = Array.isArray(value) ? value.join(',') : (value ?? '')
  return joined
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '')
}

function hasToken(value: string | string[] | undefined, token: string): boolean {
  return tokens(value).some((t) => t.toLowerCase() === token)
}

/**
 * Validates an opening handshake (RFC 6455 §4.2.1) and computes the response headers (§4.2.2). Takes Node's
 * lower-cased header object, so a WHATWG `Request` can be adapted with `Object.fromEntries(request.headers)`.
 */
export function handshakeHeaders(
  method: string | undefined,
  headers: IncomingHttpHeaders,
  opts: UpgradeOptions,
): Handshake {
  const refuse = (reason: string, status: 400 | 426 = 400, extra: Record<string, string> = {}): Handshake => ({
    ok: false,
    status,
    reason,
    headers: extra,
  })
  if (method !== 'GET') return refuse('method must be GET')
  if (!headers.host) return refuse('missing Host')
  if (!hasToken(headers.upgrade, 'websocket')) return refuse('Upgrade must be websocket')
  if (!hasToken(headers.connection, 'upgrade')) return refuse('Connection must include Upgrade')
  // §4.4: an unsupported version gets 426 and the versions the server speaks.
  if (headers['sec-websocket-version'] !== '13')
    return refuse('unsupported version', 426, { 'Sec-WebSocket-Version': '13' })
  const key = headers['sec-websocket-key']
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return refuse('invalid Sec-WebSocket-Key')
  const protocol = tokens(headers['sec-websocket-protocol']).find((p) => opts.protocols.includes(p)) ?? ''
  if (protocol === '' && opts.requireProtocol) return refuse('no supported subprotocol')
  const response: Record<string, string> = {
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Accept': acceptKey(key),
  }
  if (protocol !== '') response['Sec-WebSocket-Protocol'] = protocol
  return { ok: true, protocol, headers: response }
}

function httpHead(status: number, headers: Record<string, string>): string {
  const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status]}`]
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
  return `${lines.join('\r\n')}\r\n\r\n`
}

/**
 * Completes the handshake on an http `upgrade` event. On a bad request it writes 400 or 426, closes the socket and
 * returns null.
 */
export function upgradeWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: UpgradeOptions,
): WebSocketConnection | null {
  const hs = handshakeHeaders(req.method, req.headers, opts)
  if (!hs.ok) {
    socket.end(httpHead(hs.status, { ...hs.headers, Connection: 'close', 'Content-Length': '0' }), () =>
      socket.destroy(),
    )
    return null
  }
  socket.write(httpHead(101, hs.headers))
  return new WebSocketConnection(socket, hs.protocol, head, opts)
}

/** RFC 6455 §7.4: codes an endpoint may put on the wire. 1005, 1006 and 1015 are for reporting only. */
function sendableCode(code: number): boolean {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999)
}

const intervalTimer = (tick: () => void, ms: number) => {
  const timer = setInterval(tick, ms)
  timer.unref()
  return () => clearInterval(timer)
}

/**
 * Server end of an RFC 6455 connection carrying text messages only, as RFC 8887 §4.2 requires: a binary message
 * fails the connection with 1003. Client frames must be masked (§5.1).
 *
 * `close` fires once, when the TCP connection is gone. Its code is the one from the peer's Close frame, else the one
 * this side sent, else 1006.
 */
export class WebSocketConnection extends EventEmitter<{
  message: [text: string]
  close: [code: number, reason: string]
  pong: []
}> {
  readonly protocol: string
  readonly #socket: Duplex
  readonly #maxMessageBytes: number
  readonly #closeTimeoutMs: number
  readonly #maxBufferedBytes: number
  readonly #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  #chunks: Buffer[] = []
  #buffered = 0
  #fragments: Buffer[] = []
  #fragmentBytes = 0
  #fragmenting = false
  #closeSent = false
  #reading = true
  #code: number = CloseCode.abnormal
  #reason = ''
  #ended = false
  #awaitingPong = false
  #stopPing: () => void = () => {}
  #closeTimer: NodeJS.Timeout | undefined

  constructor(socket: Duplex, protocol: string, head: Buffer, opts: Omit<UpgradeOptions, 'protocols'> = {}) {
    super()
    this.protocol = protocol
    this.#socket = socket
    this.#maxMessageBytes = opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    this.#closeTimeoutMs = opts.closeTimeoutMs ?? CLOSE_TIMEOUT_MS
    this.#maxBufferedBytes = opts.maxBufferedBytes ?? Number.POSITIVE_INFINITY
    socket.on('data', (chunk: Buffer) => this.#receive(chunk))
    // node:http servers allow half-open sockets, so a peer's FIN alone would never produce 'close'.
    socket.on('end', () => socket.end())
    socket.on('close', () => this.#finish())
    // An error is always followed by 'close', which reports 1006.
    socket.on('error', () => {})
    if (head.length > 0) {
      // Parsed on the next turn so the caller can attach listeners first; later data queues behind it.
      this.#chunks.push(head)
      this.#buffered = head.length
      setImmediate(() => this.#drain())
    }
    if (opts.pingIntervalMs) {
      this.#stopPing = (opts.pingTimer ?? intervalTimer)(() => this.#heartbeat(), opts.pingIntervalMs)
    }
  }

  /** True once a Close frame was sent or the connection dropped; `send` is then a no-op. */
  get closed(): boolean {
    return this.#closeSent || this.#ended
  }

  send(text: string): void {
    if (this.closed) return
    if (this.#socket.writableLength > this.#maxBufferedBytes) {
      this.#fail(CloseCode.policyViolation)
      return
    }
    this.#frame(OP_TEXT, Buffer.from(text, 'utf8'))
  }

  /** Starts the closing handshake (RFC 6455 §7.1.2); the socket is destroyed if the peer does not answer. */
  close(code: number = CloseCode.normal, reason = ''): void {
    if (!sendableCode(code)) throw new RangeError(`invalid close code ${code}`)
    if (Buffer.byteLength(reason) > 123) throw new RangeError('close reason longer than 123 bytes')
    if (this.closed) return
    this.#sendClose(code, reason)
  }

  #sendClose(code: number, reason: string): void {
    this.#closeSent = true
    this.#code = code
    this.#reason = reason
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code)
    payload.write(reason, 2)
    this.#frame(OP_CLOSE, payload)
    this.#closeTimer = setTimeout(() => this.#socket.destroy(), this.#closeTimeoutMs)
    this.#closeTimer.unref()
  }

  #frame(opcode: number, payload: Buffer): void {
    const len = payload.length
    const header = len < 126 ? Buffer.alloc(2) : len < 0x10000 ? Buffer.alloc(4) : Buffer.alloc(10)
    header[0] = 0x80 | opcode
    if (len < 126) header[1] = len
    else if (len < 0x10000) {
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    this.#socket.write(Buffer.concat([header, payload]))
  }

  #heartbeat(): void {
    if (this.#awaitingPong) {
      this.#socket.destroy()
      return
    }
    this.#awaitingPong = true
    this.#frame(OP_PING, Buffer.alloc(0))
  }

  /** §7.1.7 Fail the WebSocket Connection: send a Close frame and drop the TCP connection without waiting. */
  #fail(code: number): false {
    this.#reading = false
    if (!this.#closeSent) this.#sendClose(code, '')
    this.#socket.end()
    return false
  }

  #finish(): void {
    this.#ended = true
    this.#stopPing()
    clearTimeout(this.#closeTimer)
    this.emit('close', this.#code, this.#reason)
  }

  /** The first `n` buffered bytes as one contiguous buffer, joining chunks only once enough have arrived. */
  #peek(n: number): Buffer | undefined {
    if (this.#buffered < n) return undefined
    if ((this.#chunks[0] as Buffer).length < n) this.#chunks = [Buffer.concat(this.#chunks)]
    return this.#chunks[0]
  }

  #consume(n: number): void {
    const rest = (this.#chunks[0] as Buffer).subarray(n)
    if (rest.length === 0) this.#chunks.shift()
    else this.#chunks[0] = rest
    this.#buffered -= n
  }

  #receive(chunk: Buffer): void {
    if (!this.#reading) return
    this.#chunks.push(chunk)
    this.#buffered += chunk.length
    this.#drain()
  }

  #drain(): void {
    while (this.#reading && this.#parseFrame()) {}
  }

  /** Handles one frame if it is complete; returns false when more bytes are needed. */
  #parseFrame(): boolean {
    const start = this.#peek(2)
    if (!start) return false
    const b0 = start[0] as number
    const b1 = start[1] as number
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    // §5.2: no extension is negotiated, so RSV1-3 must be 0; every client frame must be masked.
    if (b0 & 0x70 || !(b1 & 0x80)) return this.#fail(CloseCode.protocolError)

    let length = b1 & 0x7f
    let offset = 2
    if (length === 126) {
      const ext = this.#peek(4)
      if (!ext) return false
      length = ext.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      const ext = this.#peek(10)
      if (!ext) return false
      const big = ext.readBigUInt64BE(2)
      length = big > BigInt(this.#maxMessageBytes) ? Number.POSITIVE_INFINITY : Number(big)
      offset = 10
    }

    const verdict = this.#checkHeader(fin, opcode, length)
    if (verdict !== 0) return this.#fail(verdict)

    const frame = this.#peek(offset + 4 + length)
    if (!frame) return false
    const mask = frame.subarray(offset, offset + 4)
    const payload = Buffer.from(frame.subarray(offset + 4, offset + 4 + length))
    for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (mask[i & 3] as number)
    this.#consume(offset + 4 + length)
    this.#handle(fin, opcode, payload)
    return true
  }

  /** Header checks that need no payload, so an oversized or invalid frame is refused before it is buffered. */
  #checkHeader(fin: boolean, opcode: number, length: number): number {
    if (opcode >= OP_CLOSE) {
      // §5.5: control frames are not fragmented and carry at most 125 bytes.
      if (opcode > OP_PONG || !fin || length > 125) return CloseCode.protocolError
      return 0
    }
    if (opcode > OP_BINARY) return CloseCode.protocolError
    if ((opcode === OP_CONTINUATION) !== this.#fragmenting) return CloseCode.protocolError
    if (opcode === OP_BINARY) return CloseCode.unsupportedData
    if (this.#fragmentBytes + length > this.#maxMessageBytes) return CloseCode.tooBig
    return 0
  }

  #handle(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OP_PING) {
      if (!this.#closeSent) this.#frame(OP_PONG, payload)
      return
    }
    if (opcode === OP_PONG) {
      this.#awaitingPong = false
      this.emit('pong')
      return
    }
    if (opcode === OP_CLOSE) {
      this.#handleClose(payload)
      return
    }
    this.#fragments.push(payload)
    this.#fragmentBytes += payload.length
    this.#fragmenting = !fin
    if (!fin) return
    const data = Buffer.concat(this.#fragments)
    this.#fragments = []
    this.#fragmentBytes = 0
    let text: string
    try {
      text = this.#decoder.decode(data)
    } catch {
      this.#fail(CloseCode.invalidPayload)
      return
    }
    if (!this.#closeSent) this.emit('message', text)
  }

  /** §5.5.1: echo the peer's code, then close TCP; the server closes first (§7.1.1). */
  #handleClose(payload: Buffer): void {
    if (payload.length === 1) {
      this.#fail(CloseCode.protocolError)
      return
    }
    const code = payload.length === 0 ? CloseCode.noStatus : payload.readUInt16BE(0)
    if (payload.length > 0 && !sendableCode(code)) {
      this.#fail(CloseCode.protocolError)
      return
    }
    let reason: string
    try {
      reason = this.#decoder.decode(payload.subarray(2))
    } catch {
      this.#fail(CloseCode.invalidPayload)
      return
    }
    this.#reading = false
    if (!this.#closeSent) {
      this.#closeSent = true
      const echo = Buffer.alloc(payload.length === 0 ? 0 : 2)
      if (payload.length > 0) echo.writeUInt16BE(code)
      this.#frame(OP_CLOSE, echo)
    }
    this.#code = code
    this.#reason = reason
    this.#socket.end()
    clearTimeout(this.#closeTimer)
    this.#closeTimer = setTimeout(() => this.#socket.destroy(), this.#closeTimeoutMs)
    this.#closeTimer.unref()
  }
}
