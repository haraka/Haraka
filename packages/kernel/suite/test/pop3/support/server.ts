import type { BanService } from 'haraka/ban'
import type { SaslService } from 'haraka/sasl'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import type {
  AccountId,
  CertStore,
  ListenerName,
  LogContext,
  LogFields,
  Logger,
  LogLevel,
  MailboxId,
  SessionId,
} from 'haraka/core'
import { schema } from '@haraka/config/schema'
import {
  type AccountStore,
  type Flag,
  type StoreService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from '#store'
import { createWireDriver, type DriverOptions, type RunningListener } from 'haraka/wire'
import { fixtureIndexer } from '../../../../../../conformance/store/fixture-index.ts'
import { LogCapture, writerSource } from '../../../../../../tools/log-ids/index.ts'
import { type Pop3Config, pop3ConfigShape } from '../../../src/pop3/config.ts'
import { createPop3Handler } from '../../../src/pop3/handler.ts'
import type { Pop3Shared } from '../../../src/pop3/session.ts'
import { type FixtureSaslOptions, fixtureSasl } from './sasl.ts'

export const ORIGIN = { protocol: 'admin', session: null } as const

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

/** The validated `pop3.ini` defaults with overrides, as the service would load them. */
export function pop3Config(over: DeepPartial<Pop3Config> = {}): Pop3Config {
  const r = schema(pop3ConfigShape)['~standard'].validate({})
  if ('issues' in r && r.issues) throw new Error(JSON.stringify(r.issues))
  const base = (r as { value: Pop3Config }).value
  const merged: Record<string, unknown> = {}
  for (const [section, values] of Object.entries(base))
    merged[section] = { ...values, ...((over as Record<string, object>)[section] ?? {}) }
  return merged as unknown as Pop3Config
}

const LEVELS: readonly LogLevel[] = [
  'data',
  'protocol',
  'debug',
  'info',
  'notice',
  'warn',
  'error',
  'crit',
  'alert',
  'emerg',
]

/** JSON records with every bound id (`conn_id`, `cmd_id`, `account`), so tests can check them line by line. */
export function jsonLogger(write: (line: string) => void, context: LogContext): Logger {
  const make = (ctx: LogContext): Logger => {
    const emit = (level: LogLevel) => (msg: string, fields?: LogFields | Error) => {
      const extra = fields instanceof Error ? { err: { name: fields.name, message: fields.message } } : { fields }
      write(`${JSON.stringify({ level, msg, ...ctx, ...extra })}\n`)
    }
    return {
      context: ctx,
      child: (more) => make({ ...ctx, ...more }),
      isLevelEnabled: () => true,
      setLevel: () => {},
      ...(Object.fromEntries(LEVELS.map((l) => [l, emit(l)])) as Record<LogLevel, ReturnType<typeof emit>>),
    }
  }
  return make(context)
}

export interface LogRow {
  level: string
  msg: string
  conn_id?: string
  cmd_id?: string
  account?: string
  scope?: string
}

let certs: { key: string; cert: string } | undefined

/** A self-signed certificate made with `openssl` once per test process. */
export function selfSigned(): { key: string; cert: string } {
  if (certs) return certs
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pop3-tls-'))
  const key = path.join(dir, 'key.pem')
  const cert = path.join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'pipe' },
  )
  certs = { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(cert, 'utf8') }
  fs.rmSync(dir, { recursive: true, force: true })
  return certs
}

const certStore = (): CertStore => ({
  name: 'self-signed',
  lookup: async () => ({ ...selfSigned(), names: ['localhost'], notAfter: 0 }),
})

export interface ServerOptions {
  readonly tls?: 'none' | 'starttls' | 'implicit'
  readonly config?: DeepPartial<Pop3Config>
  readonly sasl?: Partial<FixtureSaslOptions>
  /** A real SASL service in place of the fixture's. */
  readonly service?: SaslService
  readonly shared?: Pop3Shared
  /** Defaults to a fresh in-memory store with an account per user. */
  readonly store?: StoreService
  readonly idleMs?: number
  readonly ban?: BanService
}

export interface TestServer {
  readonly port: number
  readonly store: StoreService
  readonly capture: LogCapture
  readonly rows: () => LogRow[]
  readonly sasl: ReturnType<typeof fixtureSasl>
  append(account: string, text: string, flags?: readonly Flag[]): Promise<number>
  inbox(account: string): Promise<{ store: AccountStore; id: MailboxId }>
  close(): Promise<void>
}

export const USERS = {
  alice: { password: 'secret' },
  bob: { password: 'hunter2' },
  nobox: { password: 'x', account: null },
  ghost: { password: 'x', account: 'ghost-account' },
  frozen: { password: 'x', failure: 'disabled' },
  flaky: { password: 'x', failure: 'temporary' },
} as const

export function memoryStore(): StoreService {
  return createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: fixtureIndexer(),
  })
}

/** A POP3 listener on `port` over the real wire driver, the in-memory store and the SASL fixture. */
let sessions = 0

/** Binds port 0 and reports the port the OS chose (packages/AGENTS.md). */
export async function startServer(opts: ServerOptions = {}): Promise<TestServer> {
  const source = writerSource()
  const capture = new LogCapture([source])
  const log = jsonLogger((l) => source.write(l), { scope: 'worker:1' })
  const store = opts.store ?? memoryStore()
  if (!opts.store) for (const name of ['alice', 'bob']) await store.ensureAccount(name as AccountId)
  const sasl = fixtureSasl({ users: USERS, ...opts.sasl })
  const config = pop3Config(opts.config)
  const mode = opts.tls ?? 'none'
  const driver = createWireDriver({
    newId: () => {
      const id = `POP-${process.pid}-${++sessions}` as SessionId
      capture.sessionStart(id)
      return id
    },
  })
  const options: DriverOptions = {
    listener: {
      name: 'pop3' as ListenerName,
      protocol: 'pop3',
      host: '127.0.0.1',
      port: 0,
      implicitTls: mode === 'implicit',
    },
    tls: { mode, certStore: certStore(), handshakeTimeoutMs: 2000 },
    proxy: { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 1000 },
    timeouts: { idleMs: opts.idleMs ?? 30_000, writeStallMs: 2000 },
    backpressure: { readHighWaterMark: 1 << 16, writeHighWaterMark: 1 << 20, corkPerTurn: true },
    logProtocol: false,
  }
  const handler = createPop3Handler({
    sasl: opts.service ?? sasl,
    store,
    config: () => config,
    starttls: mode === 'starttls',
    ...(opts.shared && { shared: opts.shared }),
    ...(opts.ban && { ban: opts.ban }),
  })
  const listener: RunningListener = await driver.listen({ options, handler, reusePort: false, backlog: 16 }, log)
  const inbox = async (account: string) => {
    const s = await store.open(account as AccountId)
    const box = (await s.mailboxes()).find((m) => m.name === 'INBOX')
    if (!box) throw new Error('no INBOX')
    return { store: s, id: box.id }
  }
  return {
    port: listener.info.port,
    store,
    capture,
    sasl,
    rows: () => capture.lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as LogRow),
    inbox,
    async append(account, text, flags = []) {
      const { store: s, id } = await inbox(account)
      const w = s.blobWriter()
      await w.write(Buffer.from(text))
      const blob = await w.commit()
      const r = await s.append(id, [{ blob, flags, internalDate: Date.UTC(2026, 10, 1) }], ORIGIN)
      return r.uids[0] as number
    },
    async close() {
      await listener.drain(500)
      capture.stop()
    },
  }
}

/** A line client: `command` sends one line and reads one reply, multi-line ones through their terminator. */
export class Pop3Client {
  socket: net.Socket
  data = ''
  greeting = ''
  closed: Promise<void>

  constructor(socket: net.Socket) {
    this.socket = socket
    this.closed = this.#listen(socket)
  }

  #listen(s: net.Socket): Promise<void> {
    s.on('data', (d: Buffer) => {
      this.data += d.toString('latin1')
    })
    s.on('error', () => {})
    return new Promise((resolve) => s.once('close', () => resolve()))
  }

  static async connect(port: number, secure = false): Promise<Pop3Client> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = secure
        ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => resolve(s))
        : net.connect({ port, host: '127.0.0.1' }, () => resolve(s))
      s.once('error', reject)
    })
    const client = new Pop3Client(socket)
    client.greeting = await client.read()
    return client
  }

  /** Upgrades after a `+OK` to STLS. */
  async starttls(): Promise<void> {
    const raw = this.socket
    raw.removeAllListeners('data')
    const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s = tls.connect({ socket: raw, rejectUnauthorized: false, servername: 'localhost' }, () => resolve(s))
      s.once('error', reject)
    })
    this.socket = secure
    this.closed = this.#listen(secure)
  }

  send(text: string | Uint8Array): this {
    this.socket.write(text)
    return this
  }

  /** The next reply; `multi` reads through `CRLF.CRLF` when the status is +OK. */
  async read(multi = false, timeoutMs = 3000): Promise<string> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const nl = this.data.indexOf('\r\n')
      if (nl >= 0) {
        const first = this.data.slice(0, nl + 2)
        if (!multi || !first.startsWith('+OK')) {
          this.data = this.data.slice(nl + 2)
          return first
        }
        const end = this.data.indexOf('\r\n.\r\n', nl)
        if (end >= 0) {
          const out = this.data.slice(0, end + 5)
          this.data = this.data.slice(end + 5)
          return out
        }
      }
      if (Date.now() > deadline) throw new Error(`timeout; have ${JSON.stringify(this.data)}`)
      await new Promise((r) => setTimeout(r, 2))
    }
  }

  async command(line: string, multi = false): Promise<string> {
    this.send(`${line}\r\n`)
    return this.read(multi)
  }

  async login(user = 'alice', password = 'secret'): Promise<string> {
    await this.command(`USER ${user}`)
    return this.command(`PASS ${password}`)
  }

  close(): void {
    this.socket.destroy()
  }
}

export const b64 = (s: string) => Buffer.from(s).toString('base64')
