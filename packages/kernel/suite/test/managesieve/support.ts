import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import type { AccountId, AuthIdentity, CertStore, ListenerName, PrincipalId, SessionId } from 'haraka/core'
import type { SaslExchange, SaslService, SaslStep } from '#auth'
import { messageIndexer } from '@haraka/message-index'
import { metadataScriptStore, type ScriptStore } from '#sieve'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, createStoreService } from '#store'
import { createWireDriver, type DriverOptions, type RunningListener } from 'haraka/wire'
import { textLogger } from '../../../../../conformance/smtp/log.ts'
import { LogCapture, writerSource } from '../../../../../tools/log-ids/index.ts'
import { createManageSieveHandler, type ManageSieveHandler, type SessionOptions } from '../../src/managesieve/index.ts'

const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
export const key = fs.readFileSync(path.join(fixtures, 'key.pem'))
export const cert = fs.readFileSync(path.join(fixtures, 'cert.pem'))
export const certStore: CertStore = {
  name: 'fixture',
  lookup: async () => ({ key, cert, names: ['localhost'], notAfter: 0 }),
}

export function memoryScripts(limits?: Parameters<typeof metadataScriptStore>[1]): ScriptStore {
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  return metadataScriptStore(store, limits)
}

const identity = (user: string, mechanism: string, account: string | null): AuthIdentity => ({
  principal: user as PrincipalId,
  account: account as AccountId | null,
  username: user,
  authzid: null,
  mechanism,
  credential: 'password',
  tenant: null,
  domain: null,
})

/**
 * PLAIN and LOGIN over fixed users. `alice`/`secret` has an account, `noacct`/`pw` has none, `boom` makes the
 * exchange throw and `later` fails temporarily. `FINAL` succeeds with server data (the SASL response code).
 */
export function fixtureSasl(opts: { requireTls?: boolean } = {}): SaslService {
  const check = (user: string, pass: string, mechanism: string): SaslStep => {
    if (user === 'boom') throw new Error('directory down')
    if (user === 'later') return { type: 'failure', reason: 'temporary' }
    if (user === 'alice' && pass === 'secret') return { type: 'success', identity: identity(user, mechanism, 'alice') }
    if (user === 'noacct' && pass === 'pw') return { type: 'success', identity: identity(user, mechanism, null) }
    if (user === 'greedy') return { type: 'failure', reason: 'too-many-attempts' }
    return { type: 'failure', reason: 'bad-credentials' }
  }
  const exchange = (step: SaslExchange['step']): SaslExchange => ({ step, abort: () => undefined })
  return {
    mechanisms: (ctx) => (opts.requireTls && !ctx.tls ? ['FINAL'] : ['PLAIN', 'LOGIN', 'FINAL', 'NULL']),
    start(mechanism) {
      if (mechanism === 'PLAIN')
        return exchange(async (r) => {
          if (r === null) return { type: 'challenge', data: new Uint8Array(0) }
          const [, user = '', pass = ''] = Buffer.from(r).toString().split('\0')
          return check(user, pass, 'PLAIN')
        })
      if (mechanism === 'LOGIN') {
        let user: string | null = null
        return exchange(async (r) => {
          if (r === null) return { type: 'challenge', data: Buffer.from('Username:') }
          if (user === null) {
            user = Buffer.from(r).toString()
            return { type: 'challenge', data: Buffer.from('Password:') }
          }
          return check(user, Buffer.from(r).toString(), 'LOGIN')
        })
      }
      if (mechanism === 'FINAL')
        return exchange(async () => ({
          type: 'success',
          identity: identity('alice', 'FINAL', 'alice'),
          data: Buffer.from('v=done'),
        }))
      return null
    },
    verifyPassword: async () => ({ ok: false, reason: 'bad-credentials' }),
  }
}

export const plain = (user: string, pass: string) => Buffer.from(`\0${user}\0${pass}`).toString('base64')

export function driverOptions(mode: 'none' | 'starttls' | 'implicit' = 'starttls', idleMs = 60_000): DriverOptions {
  return {
    listener: {
      name: 'managesieve' as ListenerName,
      protocol: 'managesieve',
      host: '127.0.0.1',
      port: 0,
      implicitTls: false,
    },
    tls: { mode, certStore, handshakeTimeoutMs: 5000 },
    proxy: { enabled: false, versions: [], trusted: [], headerTimeoutMs: 0 },
    timeouts: { idleMs, writeStallMs: 5000 },
    backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
    logProtocol: false,
  }
}

export interface Server {
  readonly port: number
  readonly handler: ManageSieveHandler
  readonly listener: RunningListener
  readonly capture: LogCapture
  readonly scripts: ScriptStore
  readonly ids: string[]
  close(): Promise<void>
}

/** A real listener on port 0 through haraka/wire, logging v3-format lines into a LogCapture. */
export async function startServer(
  extra: Partial<SessionOptions> = {},
  opts: { mode?: 'none' | 'starttls'; idleMs?: number } = {},
): Promise<Server> {
  const source = writerSource()
  const capture = new LogCapture([source])
  const log = textLogger(source.write, { scope: 'worker:0' }, 'debug')
  const ids: string[] = []
  const scripts = extra.scripts ?? memoryScripts()
  const handler = createManageSieveHandler({
    sasl: fixtureSasl(),
    scripts,
    me: 'mail.test',
    implementation: 'Haraka test',
    starttls: (opts.mode ?? 'starttls') === 'starttls',
    extensions: ['fileinto', 'vacation', 'enotify'],
    maxRedirects: 4,
    maxAuthFailures: 3,
    maxBadCommands: 10,
    ...extra,
  })
  const listener = await createWireDriver({
    newId: () => {
      const id = `MS${ids.length + 1}`
      ids.push(id)
      capture.sessionStart(id)
      return id as SessionId
    },
  }).listen(
    { options: driverOptions(opts.mode ?? 'starttls', opts.idleMs), handler, reusePort: false, backlog: 16 },
    log,
  )
  return {
    port: listener.info.port,
    handler,
    listener,
    capture,
    scripts,
    ids,
    async close() {
      await listener.drain(200)
      capture.stop()
    },
  }
}

/** A line-oriented test client; `until` waits for text, `response` for the next OK/NO/BYE line. */
export class Client {
  #socket: net.Socket
  data = ''
  #mark = 0
  #waiters: (() => void)[] = []
  closed: Promise<void>
  #closed = false

  private constructor(socket: net.Socket) {
    this.#socket = socket
    this.closed = this.#watch(socket)
  }

  static async connect(port: number): Promise<Client> {
    const socket = net.connect({ host: '127.0.0.1', port })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const c = new Client(socket)
    await c.response()
    return c
  }

  #watch(socket: net.Socket): Promise<void> {
    socket.on('data', (d: Buffer) => {
      this.data += d.toString('utf8')
      for (const w of this.#waiters.splice(0)) w()
    })
    return new Promise((resolve) =>
      socket.once('close', () => {
        this.#closed = true
        for (const w of this.#waiters.splice(0)) w()
        resolve()
      }),
    )
  }

  send(text: string | Uint8Array): void {
    this.#socket.write(text)
  }

  async #wait(found: () => number | null, what: string): Promise<string> {
    const deadline = Date.now() + 15_000
    for (;;) {
      const end = found()
      if (end !== null) {
        const out = this.data.slice(this.#mark, end)
        this.#mark = end
        return out
      }
      if (this.#closed)
        throw new Error(`closed while waiting for ${what}; got ${JSON.stringify(this.data.slice(this.#mark))}`)
      if (Date.now() > deadline)
        throw new Error(`timeout waiting for ${what}; got ${JSON.stringify(this.data.slice(this.#mark))}`)
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 100)
        this.#waiters.push(() => {
          clearTimeout(t)
          resolve()
        })
      })
    }
  }

  /** Text up to and including the next line that starts with OK, NO or BYE (skipping literal contents). */
  response(): Promise<string> {
    return this.#wait(() => {
      let i = this.#mark
      while (i < this.data.length) {
        const nl = this.data.indexOf('\r\n', i)
        if (nl < 0) return null
        const line = this.data.slice(i, nl)
        const lit = /\{(\d+)\}$/.exec(line)
        if (lit) {
          i =
            nl +
            2 +
            Buffer.from(this.data.slice(nl + 2))
              .subarray(0, Number(lit[1]))
              .toString('utf8').length
          continue
        }
        if (/^(OK|NO|BYE)\b/i.test(line)) return nl + 2
        i = nl + 2
      }
      return null
    }, 'a response')
  }

  /** The next CRLF-terminated line (a SASL challenge). */
  line(): Promise<string> {
    return this.#wait(() => {
      const nl = this.data.indexOf('\r\n', this.#mark)
      return nl < 0 ? null : nl + 2
    }, 'a line')
  }

  async command(text: string): Promise<string> {
    this.send(`${text}\r\n`)
    return this.response()
  }

  /** Upgrades after a STARTTLS OK; the server's capability response follows. */
  async starttls(): Promise<string> {
    const raw = this.#socket
    raw.removeAllListeners('data')
    raw.removeAllListeners('close')
    const secure = tls.connect({ socket: raw, rejectUnauthorized: false, servername: 'localhost' })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve)
      secure.once('error', reject)
    })
    this.#socket = secure
    this.closed = this.#watch(secure)
    return this.response()
  }

  end(): void {
    this.#socket.end()
  }
}
