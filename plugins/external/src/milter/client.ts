import type net from 'node:net'
import { connectSocket, type SocketTarget } from '../socket.ts'
import {
  ALL_ACTIONS,
  type CommandCode,
  Command,
  decodeOptionNegotiation,
  encodeOptionNegotiation,
  encodePacket,
  type Negotiated,
  OFFERED_PROTOCOL,
  type Packet,
  PacketReader,
  ProtocolError,
  Response,
} from './protocol.ts'

/** A reply that ends a command: everything but progress and end-of-message modifications. */
export type MilterReply = Packet

const MODIFICATIONS = new Set<string>([
  Response.addRcpt,
  Response.delRcpt,
  Response.addRcptPar,
  Response.replaceBody,
  Response.changeFrom,
  Response.addHeader,
  Response.insertHeader,
  Response.changeHeader,
  Response.quarantine,
])

/** Modification bytes one end-of-message reply may carry: a replaced body of a large message, and headers. */
export const MAX_MODIFICATION_BYTES = 64 << 20

interface Waiter {
  readonly collect: boolean
  readonly packets: Packet[]
  /** Data bytes of the modifications collected so far. */
  bytes: number
  resolve(p: Packet[]): void
  reject(err: Error): void
}

/**
 * One milter connection for one SMTP session (milters keep per-connection state). Commands are strictly one at a
 * time. A timeout, a protocol error or a closed socket kills the connection: every later call rejects.
 */
export class MilterConnection {
  #negotiated: Negotiated = { version: 0, actions: 0, protocol: 0, macros: {} }
  readonly #socket: net.Socket
  readonly #reader = new PacketReader()
  readonly #timeoutMs: number
  #waiter: Waiter | null = null
  #timer: NodeJS.Timeout | undefined
  #dead: Error | null = null

  private constructor(socket: net.Socket, timeoutMs: number) {
    this.#socket = socket
    this.#timeoutMs = timeoutMs
    this.#attach()
  }

  /** Connects and negotiates options (SMFIC_OPTNEG). */
  static async open(target: SocketTarget, timeoutMs: number, signal?: AbortSignal): Promise<MilterConnection> {
    const conn = new MilterConnection(await connectSocket(target, timeoutMs, signal), timeoutMs)
    try {
      const [reply] = await conn.#request(encodeOptionNegotiation(ALL_ACTIONS, OFFERED_PROTOCOL), false, signal)
      if (reply?.code !== Response.optionNegotiation)
        throw new ProtocolError(`expected option negotiation, got '${reply?.code}'`)
      conn.#negotiated = decodeOptionNegotiation(reply.data, ALL_ACTIONS, OFFERED_PROTOCOL)
      return conn
    } catch (err) {
      conn.#kill(err as Error)
      throw err
    }
  }

  get negotiated(): Negotiated {
    return this.#negotiated
  }

  get alive(): boolean {
    return this.#dead === null
  }

  #attach(): void {
    this.#socket.on('data', (chunk: Buffer) => {
      let packets: Packet[]
      try {
        packets = this.#reader.push(chunk)
      } catch (err) {
        return this.#kill(err as Error)
      }
      for (const p of packets) this.#packet(p)
    })
    const end = (err: Error | boolean) =>
      this.#kill(err instanceof Error ? err : new Error('milter closed the connection'))
    this.#socket.on('error', end).on('close', end)
  }

  #packet(p: Packet) {
    const w = this.#waiter
    if (w === null) return this.#kill(new ProtocolError(`unexpected reply '${p.code}'`))
    if (p.code === Response.progress) return this.#arm()
    if (w.collect && MODIFICATIONS.has(p.code)) {
      w.bytes += p.data.length
      if (w.bytes > MAX_MODIFICATION_BYTES)
        return this.#kill(new ProtocolError(`modifications over ${MAX_MODIFICATION_BYTES} bytes`))
      w.packets.push(p)
      return this.#arm()
    }
    this.#settle()
    w.packets.push(p)
    w.resolve(w.packets)
  }

  #arm(): void {
    clearTimeout(this.#timer)
    this.#timer = setTimeout(
      () => this.#kill(new Error(`milter timed out after ${this.#timeoutMs} ms`)),
      this.#timeoutMs,
    )
  }

  #settle(): void {
    clearTimeout(this.#timer)
    this.#waiter = null
  }

  #kill(err: Error): void {
    if (this.#dead !== null) return
    this.#dead = err
    this.#socket.destroy()
    const w = this.#waiter
    this.#settle()
    w?.reject(err)
  }

  #request(packet: Buffer, collect: boolean, signal?: AbortSignal): Promise<Packet[]> {
    if (this.#dead !== null) return Promise.reject(this.#dead)
    if (this.#waiter !== null) return Promise.reject(new Error('milter command already in flight'))
    return new Promise<Packet[]>((resolve, reject) => {
      const onAbort = () => this.#kill(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      if (signal?.aborted) {
        onAbort()
        return reject(this.#dead)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const done = () => signal?.removeEventListener('abort', onAbort)
      this.#waiter = {
        collect,
        packets: [],
        bytes: 0,
        resolve: (p) => {
          done()
          resolve(p)
        },
        reject: (e) => {
          done()
          reject(e)
        },
      }
      this.#arm()
      this.#socket.write(packet)
    })
  }

  /** Sends a command and waits for its reply. */
  async command(code: CommandCode, data?: Uint8Array, signal?: AbortSignal): Promise<MilterReply> {
    const [reply] = await this.#request(encodePacket(code, data), false, signal)
    return reply as MilterReply
  }

  /** Sends a command that has no reply (macros, a no-reply step, abort). */
  post(code: CommandCode, data?: Uint8Array): void {
    if (this.#dead !== null) throw this.#dead
    if (this.#waiter !== null) throw new Error('milter command already in flight')
    this.#socket.write(encodePacket(code, data))
  }

  /** SMFIC_BODYEOB: the modifications in order, then the final reply. */
  async endOfMessage(signal?: AbortSignal): Promise<{ modifications: Packet[]; reply: MilterReply }> {
    const packets = await this.#request(encodePacket(Command.bodyEnd), true, signal)
    return { modifications: packets.slice(0, -1), reply: packets[packets.length - 1] as MilterReply }
  }

  /** SMFIC_QUIT and close; safe on a dead connection. */
  quit() {
    if (this.#dead !== null) return
    if (this.#waiter !== null) return this.#kill(new Error('closed'))
    this.#dead = new Error('closed')
    this.#socket.end(encodePacket(Command.quit), () => this.#socket.destroy())
  }
}
