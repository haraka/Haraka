import net from 'node:net'
import {
  Action,
  Command,
  cstrings,
  encodePacket,
  type Packet,
  PacketReader,
  Protocol,
  Response,
  splitCstrings,
} from '../../../src/external/milter/protocol.ts'

export interface Seen {
  readonly code: string
  readonly data: Buffer
  readonly strings: string[]
}

/** What the scripted milter sends back for one command; `undefined`: the default (continue, or nothing). */
export type Script = (cmd: Seen, conn: Seen[]) => Buffer[] | 'hang' | 'close' | undefined

export interface FakeMilterOptions {
  readonly version?: number
  readonly actions?: number
  readonly protocol?: number
  /** v6 macro lists by stage index. */
  readonly macros?: Readonly<Record<number, string>>
  readonly script?: Script
  /** Raw bytes instead of a negotiation reply. */
  readonly negotiation?: Buffer
  readonly path?: string
}

const NO_REPLY = new Set<string>([Command.macro, Command.abort, Command.quit, Command.quitNewConnection])

const NR_FLAG: Readonly<Record<string, number>> = {
  [Command.connect]: Protocol.noReplyConnect,
  [Command.helo]: Protocol.noReplyHelo,
  [Command.mail]: Protocol.noReplyMail,
  [Command.rcpt]: Protocol.noReplyRcpt,
  [Command.data]: Protocol.noReplyData,
  [Command.header]: Protocol.noReplyHeader,
  [Command.endOfHeaders]: Protocol.noReplyEndOfHeaders,
  [Command.body]: Protocol.noReplyBody,
}

export const reply = (code: string, ...strings: string[]): Buffer =>
  encodePacket(code, strings.length ? cstrings(...strings) : undefined)

export const indexed = (code: string, index: number, ...strings: string[]): Buffer => {
  const n = Buffer.alloc(4)
  n.writeUInt32BE(index, 0)
  return encodePacket(code, Buffer.concat([n, cstrings(...strings)]))
}

/** A scripted milter (the filter side of the protocol) that records every command of every connection. */
export async function fakeMilter(opts: FakeMilterOptions = {}) {
  const connections: Seen[][] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const seen: Seen[] = []
    connections.push(seen)
    const reader = new PacketReader()
    let protocol = opts.protocol ?? 0
    socket.on('error', () => undefined)
    socket.on('data', (chunk: Buffer) => {
      for (const p of reader.push(chunk)) handle(p)
    })
    function handle(p: Packet) {
      const cmd: Seen = { code: p.code, data: Buffer.from(p.data), strings: splitCstrings(p.data) }
      seen.push(cmd)
      if (p.code === Command.optionNegotiation) {
        if (opts.negotiation) return void socket.write(opts.negotiation)
        const head = Buffer.alloc(12)
        head.writeUInt32BE(opts.version ?? 6, 0)
        head.writeUInt32BE(opts.actions ?? (Object.values(Action) as number[]).reduce((a, b) => a | b, 0), 4)
        head.writeUInt32BE(protocol, 8)
        const lists = Object.entries(opts.macros ?? {}).map(([stage, names]) => {
          const n = Buffer.alloc(4)
          n.writeUInt32BE(Number(stage), 0)
          return Buffer.concat([n, cstrings(names)])
        })
        protocol = opts.protocol ?? 0
        return void socket.write(encodePacket(Response.optionNegotiation, Buffer.concat([head, ...lists])))
      }
      const out = opts.script?.(cmd, seen)
      if (out === 'hang') return
      if (out === 'close') return void socket.destroy()
      if (out !== undefined) return void socket.write(Buffer.concat(out))
      if (NO_REPLY.has(p.code) || (protocol & (NR_FLAG[p.code] ?? 0)) !== 0) return
      socket.write(reply(Response.continue))
    }
  })
  await new Promise<void>((resolve) =>
    opts.path ? server.listen(opts.path, resolve) : server.listen(0, '127.0.0.1', resolve),
  )
  const port = opts.path ? 0 : (server.address() as net.AddressInfo).port
  return {
    port,
    socket: opts.path ? `unix:${opts.path}` : `inet:127.0.0.1:${port}`,
    connections,
    /** The commands of connection `i`, as `code` + first string. */
    trace: (i = 0) => (connections[i] ?? []).map((c) => c.code),
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export type FakeMilter = Awaited<ReturnType<typeof fakeMilter>>
