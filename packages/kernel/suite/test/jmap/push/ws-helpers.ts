import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

import { type UpgradeOptions, upgradeWebSocket, type WebSocketConnection } from '../../../src/jmap/push/websocket.ts'

export interface FrameSpec {
  opcode: number
  payload?: Uint8Array | string
  fin?: boolean
  rsv?: number
  masked?: boolean
  /** Declared payload length, when it must differ from the real one. */
  length?: bigint
}

/** Encodes a client frame (RFC 6455 §5.2) independently of the code under test. */
export function encodeFrame(spec: FrameSpec): Buffer {
  const payload = typeof spec.payload === 'string' ? Buffer.from(spec.payload) : Buffer.from(spec.payload ?? [])
  const masked = spec.masked ?? true
  const length = spec.length ?? BigInt(payload.length)
  const head: number[] = [((spec.fin ?? true) ? 0x80 : 0) | ((spec.rsv ?? 0) << 4) | spec.opcode]
  const maskBit = masked ? 0x80 : 0
  if (length < 126n) head.push(maskBit | Number(length))
  else if (length < 0x10000n) head.push(maskBit | 126, Number(length >> 8n), Number(length & 0xffn))
  else {
    head.push(maskBit | 127)
    for (let i = 7; i >= 0; i--) head.push(Number((length >> BigInt(i * 8)) & 0xffn))
  }
  if (!masked) return Buffer.concat([Buffer.from(head), payload])
  const mask = randomBytes(4)
  const body = Buffer.from(payload.map((b, i) => b ^ (mask[i & 3] as number)))
  return Buffer.concat([Buffer.from(head), mask, body])
}

export function closePayload(code: number, reason = ''): Buffer {
  const b = Buffer.alloc(2 + Buffer.byteLength(reason))
  b.writeUInt16BE(code)
  b.write(reason, 2)
  return b
}

export interface ServerFrame {
  fin: boolean
  opcode: number
  payload: Buffer
}

export const KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

/** A raw RFC 6455 client over node:net that reads the HTTP response and then unmasked server frames. */
export class RawClient {
  readonly socket: Socket
  readonly ended: Promise<void>
  status = ''
  headers = new Map<string, string>()
  #buf = Buffer.alloc(0)
  #wake: (() => void) | undefined

  private constructor(socket: Socket) {
    this.socket = socket
    socket.on('data', (c: Buffer) => {
      this.#buf = Buffer.concat([this.#buf, c])
      this.#wake?.()
    })
    this.ended = new Promise((resolve) => socket.on('close', () => resolve()))
    socket.on('close', () => this.#wake?.())
    socket.on('error', () => {})
  }

  static async open(port: number, request: string, firstBytes: Buffer = Buffer.alloc(0)): Promise<RawClient> {
    const socket = connect(port, '127.0.0.1')
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const client = new RawClient(socket)
    socket.write(Buffer.concat([Buffer.from(request), firstBytes]))
    const head = await client.#until(() => {
      const end = client.#buf.indexOf('\r\n\r\n')
      return end < 0 ? undefined : end
    })
    if (head === undefined) throw new Error('connection closed before the HTTP response')
    const lines = client.#buf.subarray(0, head).toString().split('\r\n')
    client.status = lines.shift() as string
    for (const line of lines) {
      const colon = line.indexOf(':')
      client.headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim())
    }
    client.#buf = client.#buf.subarray(head + 4)
    return client
  }

  static async handshake(port: number, extra: Record<string, string> = {}, firstBytes?: Buffer): Promise<RawClient> {
    return RawClient.open(port, request(extra), firstBytes)
  }

  async #until<T>(take: () => T | undefined): Promise<T | undefined> {
    for (;;) {
      const v = take()
      if (v !== undefined) return v
      if (this.socket.destroyed || this.socket.readableEnded) return undefined
      await new Promise<void>((resolve) => {
        this.#wake = resolve
      })
    }
  }

  send(spec: FrameSpec | Buffer): void {
    this.socket.write(Buffer.isBuffer(spec) ? spec : encodeFrame(spec))
  }

  /** The next server frame, or undefined once the connection has ended. */
  nextFrame(): Promise<ServerFrame | undefined> {
    return this.#until(() => {
      const b = this.#buf
      if (b.length < 2) return undefined
      if ((b[1] as number) & 0x80) throw new Error('server frame is masked')
      let len = (b[1] as number) & 0x7f
      let off = 2
      if (len === 126) {
        if (b.length < 4) return undefined
        len = b.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (b.length < 10) return undefined
        len = Number(b.readBigUInt64BE(2))
        off = 10
      }
      if (b.length < off + len) return undefined
      this.#buf = b.subarray(off + len)
      return {
        fin: ((b[0] as number) & 0x80) !== 0,
        opcode: (b[0] as number) & 0x0f,
        payload: Buffer.from(b.subarray(off, off + len)),
      }
    })
  }

  /** Reads frames until a Close frame and returns its code (or 1005 for an empty body). */
  async closeCode(): Promise<number | undefined> {
    for (;;) {
      const f = await this.nextFrame()
      if (!f) return undefined
      if (f.opcode === 8) return f.payload.length === 0 ? 1005 : f.payload.readUInt16BE(0)
    }
  }
}

export function request(extra: Record<string, string> = {}, method = 'GET'): string {
  const headers: Record<string, string> = {
    Host: '127.0.0.1',
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': KEY,
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Protocol': 'jmap',
    ...extra,
  }
  const lines = [`${method} /jmap/ws HTTP/1.1`]
  for (const [k, v] of Object.entries(headers)) if (v !== '') lines.push(`${k}: ${v}`)
  return `${lines.join('\r\n')}\r\n\r\n`
}

export interface Harness {
  port: number
  server: Server
  /** Resolves with the next accepted connection. */
  next(): Promise<WebSocketConnection>
  /** Messages a connection received, recorded from the moment it was accepted. */
  messages(ws: WebSocketConnection): string[]
  close(): Promise<void>
}

/** A node:http server on 127.0.0.1 whose `upgrade` handler hands each accepted connection to the test. */
export async function startServer(opts: Partial<UpgradeOptions> = {}): Promise<Harness> {
  const server = createServer((_req, res) => res.writeHead(404).end())
  const queue: WebSocketConnection[] = []
  const waiting: ((ws: WebSocketConnection) => void)[] = []
  const sockets = new Set<Duplex>()
  const logs = new Map<WebSocketConnection, string[]>()
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    const ws = upgradeWebSocket(req, socket, head, { protocols: ['jmap'], ...opts })
    if (!ws) return
    const log: string[] = []
    logs.set(ws, log)
    ws.on('message', (t) => log.push(t))
    const waiter = waiting.shift()
    if (waiter) waiter(ws)
    else queue.push(ws)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    server,
    next: () => {
      const ws = queue.shift()
      return ws ? Promise.resolve(ws) : new Promise((resolve) => waiting.push(resolve))
    },
    messages: (ws) => logs.get(ws) as string[],
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/** Resolves with the arguments of the connection's single `close` event. */
export function closed(ws: WebSocketConnection): Promise<[number, string]> {
  return new Promise((resolve) => ws.on('close', (code, reason) => resolve([code, reason])))
}
