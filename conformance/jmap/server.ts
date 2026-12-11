import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { parseArgs } from 'node:util'
import type { AccountId, LogLevel, QueueId } from 'haraka/core'
import { createLogger, textSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import type { QueueItem, QueueStore } from 'haraka/queue'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from 'haraka-suite/store'
import {
  anyOf,
  type Authenticator,
  createJmapServer,
  type JmapPrincipal,
  serveJmap,
  tokenAuthenticator,
} from '#suite/jmap/index'
import type { Writer } from '../../tools/lib/process.ts'

export interface TestAccount {
  readonly username: string
  readonly password: string
  readonly token: string
  readonly accountId: string
}

export interface JmapTestServer {
  readonly port: number
  readonly adminPort: number
  /** Accounts created so far, in order. */
  readonly accounts: readonly TestAccount[]
  provision(username?: string): TestAccount
  /** Messages handed to the outbound queue by EmailSubmission. */
  readonly queued: number
  close(): Promise<void>
}

export interface JmapTestServerOptions {
  readonly host?: string
  readonly port?: number
  readonly adminPort?: number
  /** Usernames to create at start. */
  readonly accounts?: readonly string[]
  readonly domain?: string
  readonly logLevel?: LogLevel
}

/**
 * The JMAP server on the in-memory store, with Basic and Bearer auth for every account, and an admin HTTP endpoint
 * (`POST /accounts`) that creates a fresh account per call: the JMAP-TestSuite's `pristine_account`.
 */
export async function startJmapTestServer(opts: JmapTestServerOptions = {}): Promise<JmapTestServer> {
  const host = opts.host ?? '127.0.0.1'
  const domain = opts.domain ?? 'jmap.test'
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  const log = createLogger(
    { sinks: [textSink((l) => process.stderr.write(l))], level: opts.logLevel ?? 'warn' },
    { scope: 'boot' },
  )
  const users = new Map<string, { password: string; principal: JmapPrincipal }>()
  const tokens = new Map<string, JmapPrincipal>()
  const accounts: TestAccount[] = []
  let queued = 0
  // EmailSubmission only enqueues; nothing leases from this queue
  const queue = {
    name: 'jmap-testsuite',
    async enqueue(req) {
      for await (const _ of req.body as unknown as AsyncIterable<Uint8Array>);
      queued++
      return [{ id: `q${queued}` as QueueId } as QueueItem]
    },
  } as Pick<QueueStore, 'name' | 'enqueue'> as QueueStore

  const basic: Authenticator = async (request) => {
    const [scheme, value = ''] = (request.headers.get('authorization') ?? '').split(' ')
    if (scheme?.toLowerCase() !== 'basic') return null
    const decoded = Buffer.from(value, 'base64').toString('utf8')
    const colon = decoded.indexOf(':')
    const user = users.get(decoded.slice(0, colon))
    return colon > 0 && user?.password === decoded.slice(colon + 1) ? user.principal : null
  }
  const jmap = createJmapServer({
    store,
    authenticate: anyOf(basic, tokenAuthenticator(tokens)),
    log,
    queue: () => queue,
    hostname: domain,
  })

  const provision = (name?: string): TestAccount => {
    const n = accounts.length + 1
    const username = name ?? `jt-${n}@${domain}`
    if (users.has(username)) throw new Error(`account ${username} exists`)
    const account: TestAccount = {
      username,
      password: randomBytes(12).toString('hex'),
      token: randomBytes(16).toString('hex'),
      accountId: `a${n}`,
    }
    const principal: JmapPrincipal = {
      username,
      accountId: account.accountId as AccountId,
      name: username.split('@')[0] as string,
      emails: [username],
    }
    users.set(username, { password: account.password, principal })
    tokens.set(account.token, principal)
    accounts.push(account)
    return account
  }
  for (const name of opts.accounts ?? []) provision(name)

  const readJson = async (req: IncomingMessage): Promise<{ username?: unknown }> => {
    let text = ''
    for await (const chunk of req) text += chunk
    return text ? JSON.parse(text) : {}
  }
  const admin = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || req.url !== '/accounts') return reply(404, { error: 'POST /accounts only' })
    readJson(req)
      .then((body) => reply(201, provision(typeof body.username === 'string' ? body.username : undefined)))
      .catch((err: Error) => reply(400, { error: err.message }))
  })
  const http = serveJmap(jmap)
  const listen = async (server: Server, port: number) => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
    return (server.address() as AddressInfo).port
  }
  const port = await listen(http, opts.port ?? 0)
  const adminPort = await listen(admin, opts.adminPort ?? 0)
  log.info(`jmap on ${host}:${port}, admin on ${host}:${adminPort}`)
  return {
    port,
    adminPort,
    accounts,
    provision,
    get queued() {
      return queued
    },
    async close() {
      await jmap.close()
      for (const server of [http, admin]) {
        server.closeAllConnections()
        await new Promise((r) => server.close(r))
      }
      await store.close()
    },
  }
}

/**
 * usage: node conformance/jmap/server.ts [--port 25600] [--admin-port 25601] [--host 127.0.0.1]
 *   [--account user@domain ...] [--log-level warn]
 * Prints `{"ready":true,"port":N,"adminPort":M,"accounts":[...]}` when listening; SIGTERM/SIGINT stop it.
 */
export async function main(argv: string[], out: Writer = process.stdout): Promise<JmapTestServer> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '0' },
      'admin-port': { type: 'string', default: '0' },
      account: { type: 'string', multiple: true, default: [] },
      'log-level': { type: 'string', default: 'warn' },
    },
  })
  const server = await startJmapTestServer({
    host: values.host,
    port: Number(values.port),
    adminPort: Number(values['admin-port']),
    accounts: values.account,
    logLevel: values['log-level'] as LogLevel,
  })
  out.write(
    `${JSON.stringify({ ready: true, port: server.port, adminPort: server.adminPort, accounts: server.accounts })}\n`,
  )
  return server
}

/** Closes the server on SIGINT or SIGTERM. */
export function closeOnSignal(server: JmapTestServer, proc: NodeJS.EventEmitter = process): void {
  for (const signal of ['SIGINT', 'SIGTERM']) proc.once(signal, () => void server.close())
}

if (import.meta.main) closeOnSignal(await main(process.argv.slice(2)))
