import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import fs from 'node:fs'
import path from 'node:path'
import type { LogRecord, LogSink, QueueId } from '@haraka/core'
import type { EnqueueRequest, Lease, QueueItem, QueueStore } from '@haraka/queue'
import { createServer, type SuiteServerOptions } from 'haraka-suite'
import { definePlugin } from '../src/define.ts'
import type { Server } from '../src/server.ts'

const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls')
export const tlsKey = fs.readFileSync(path.join(fixtures, 'key.pem'))
export const tlsCert = fs.readFileSync(path.join(fixtures, 'cert.pem'))

/** Names no client: otherwise the host resolver answers for 127.0.0.1 from /etc/hosts, which differs between hosts. */
export const noPtr = definePlugin({ name: 'no-ptr', hooks: { lookup_rdns: () => 'NXDOMAIN' } })

/** A line-based SMTP client: `send` writes one command and resolves with the complete reply (all lines). */
export class Client {
  socket: net.Socket
  #buf = ''
  #waiters: ((reply: string) => void)[] = []
  closed: Promise<void>

  constructor(socket: net.Socket) {
    this.socket = socket
    this.closed = new Promise((resolve) => socket.once('close', () => resolve()))
    this.#attach(socket)
  }

  #attach(socket: net.Socket) {
    socket.setEncoding('utf8')
    socket.on('data', (d: string) => {
      this.#buf += d
      this.#drain()
    })
    socket.on('error', () => undefined)
  }

  #drain() {
    for (;;) {
      // RFC 5321 §4.2: the text after the code is optional
      const m = /^(?:\d{3}-[^\n]*\n)*\d{3}(?:[ \r][^\n]*)?\n/.exec(this.#buf)
      if (m === null || this.#waiters.length === 0) return
      this.#buf = this.#buf.slice(m[0].length)
      ;(this.#waiters.shift() as (r: string) => void)(m[0].replace(/\r\n/g, '\n').trimEnd())
    }
  }

  static async connect(port: number, host = '127.0.0.1'): Promise<Client> {
    const socket = net.connect(port, host)
    await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject))
    return new Client(socket)
  }

  read(): Promise<string> {
    return new Promise((resolve) => {
      this.#waiters.push(resolve)
      this.#drain()
    })
  }

  send(line: string): Promise<string> {
    const r = this.read()
    this.socket.write(`${line}\r\n`)
    return r
  }

  write(raw: string | Uint8Array): void {
    this.socket.write(raw)
  }

  async starttls(): Promise<void> {
    const secure = tls.connect({ socket: this.socket, rejectUnauthorized: false })
    await new Promise((resolve) => secure.once('secureConnect', resolve))
    this.socket = secure
    this.#attach(secure)
  }

  close(): void {
    this.socket.destroy()
  }
}

/** A plain-text IMAP client: `until` resolves once the received text matches. */
export class Imap {
  text = ''
  readonly socket: net.Socket
  constructor(socket: net.Socket) {
    this.socket = socket
    socket.setEncoding('latin1')
    socket.on('data', (d: string) => {
      this.text += d
    })
  }
  static async connect(port: number): Promise<Imap> {
    const socket = net.connect(port, '127.0.0.1')
    await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject))
    return new Imap(socket)
  }
  async until(re: RegExp, ms = 10_000): Promise<RegExpExecArray> {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 10))) {
      const m = re.exec(this.text)
      if (m) return m
    }
    throw new Error(`no ${re} in:\n${this.text}`)
  }
  async run(tag: string, command: string): Promise<string> {
    this.socket.write(`${tag} ${command}\r\n`)
    const m = await this.until(new RegExp(`(?:^|\\n)${tag} (OK|NO|BAD)[^\\n]*\\n`))
    const done = this.text.slice(0, m.index + m[0].length)
    this.text = this.text.slice(m.index + m[0].length)
    assert.equal(m[1], 'OK', done)
    return done
  }
}

/** Every log record, for assertions on what was logged and with which ids. */
export function recordSink(): LogSink & { records: LogRecord[]; text(): string } {
  const records: LogRecord[] = []
  return {
    format: 'json',
    records,
    write: (r) => void records.push(r),
    text: () => records.map((r) => r.msg).join('\n'),
  }
}

export interface Started {
  server: Server
  port: number
  /** Every listener's port by name (`mx`, `lmtp`, ...). */
  ports: Readonly<Record<string, number>>
  http: number
  log: ReturnType<typeof recordSink>
  stop(): Promise<void>
}

/** A library-mode server on ephemeral ports: smtp listener `mx` and the HTTP listener. */
export async function start(
  config: Record<string, unknown> = {},
  options: Partial<SuiteServerOptions> = {},
): Promise<Started> {
  const log = recordSink()
  const smtp = (config.smtp ?? {}) as Record<string, unknown>
  const listener = Object.keys(smtp).some((k) => k.startsWith('listener:'))
    ? {}
    : { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } }
  const server = await createServer({
    config: {
      ...config,
      smtp: { ...listener, ...smtp, main: { host_list: 'example.com', ...((smtp.main as object) ?? {}) } },
      http: { main: { port: 0 }, ...((config.http as object) ?? {}) },
      me: 'mx.test',
    },
    log: { sinks: [log], level: 'debug' },
    ...options,
  })
  const listeners = await server.listen()
  const http = server.http
  return {
    server,
    port: listeners[0]?.info.port ?? 0,
    ports: Object.fromEntries(listeners.map((l) => [l.info.name, l.info.port])),
    http: http?.port ?? 0,
    log,
    stop: () => server.close(),
  }
}

/** A minimal in-memory QueueStore (the FS store is the real one): enough for the server's enqueue and admin API. */
export function memoryQueue(): QueueStore & { items: Map<string, { item: QueueItem; body: Buffer }> } {
  const items = new Map<string, { item: QueueItem; body: Buffer }>()
  let n = 0
  const listeners = new Set<(d: QueueItem['destination']) => void>()
  return {
    name: 'memory',
    items,
    async enqueueMany(reqs) {
      const out: (readonly QueueItem[])[] = []
      for (const req of reqs) out.push(await this.enqueue(req))
      return out
    },
    async enqueue(req: EnqueueRequest) {
      const chunks: Uint8Array[] = []
      for await (const c of req.body) chunks.push(c)
      const body = Buffer.concat(chunks)
      const byDest = new Map<string, EnqueueRequest['rcpts'][number][]>()
      for (const r of req.rcpts) {
        const k = JSON.stringify(r.destination)
        byDest.set(k, [...(byDest.get(k) ?? []), r])
      }
      const out: QueueItem[] = []
      for (const [, rcpts] of byDest) {
        const item: QueueItem = {
          id: `${req.origin.txn}.${++n}` as QueueId,
          traceId: req.traceId,
          tenant: req.tenant,
          destination: (rcpts[0] as EnqueueRequest['rcpts'][number]).destination,
          mailFrom: req.mailFrom,
          mailParams: req.mailParams,
          rcpts: rcpts.map((r) => ({ address: r.address, params: r.params, status: 'pending', attempts: 0 })),
          notes: req.notes,
          origin: req.origin,
          size: body.length,
          queuedAt: Date.now(),
          nextAttemptAt: Date.now(),
          attempts: 0,
          tlsPolicy: null,
          tlsAttempts: [],
          dsn: req.dsn,
          priority: req.priority ?? 0,
        }
        items.set(item.id, { item, body })
        out.push(item)
        for (const l of listeners) l(item.destination)
      }
      return out
    },
    lease: async () => [] as Lease[],
    ready: async () => [],
    body: async (id) => new Blob([items.get(id)?.body ?? Buffer.alloc(0)]).stream() as ReadableStream<Uint8Array>,
    complete: async () => undefined,
    defer: async () => undefined,
    release: async () => undefined,
    quarantine: async () => undefined,
    get: async (id) => items.get(id)?.item ?? null,
    list: async (_f, page) => ({ items: [...items.values()].slice(0, page.limit).map((x) => x.item), cursor: null }),
    retryNow: async () => items.size,
    remove: async (id) => items.delete(id),
    suspend: async () => undefined,
    suspension: async () => null,
    rebind: async () => 0,
    bounceMatching: async () => 0,
    summary: async () => ({ groups: [], cursor: null }),
    stats: async () => ({
      items: items.size,
      bytes: [...items.values()].reduce((a, b) => a + b.body.length, 0),
      byClass: new Map([['local', items.size]]),
      oldest: null,
      byClassState: items.size ? [{ class: 'local', state: 'ready', count: items.size }] : [],
    }),
    onReady(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    close: async () => undefined,
  }
}
