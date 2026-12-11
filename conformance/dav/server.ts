import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { createLogger, textSink, type AccountId, type LogLevel, type PrincipalId } from 'haraka/core'
import { schema } from '@haraka/config/schema'
import { groupwareParser, recurrenceExpander, vcardCodec } from 'haraka-suite/groupware'
import { messageIndexer } from '@haraka/message-index'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  groupwareSharingDriver,
  type PrincipalResolver,
  type SharingPrincipal,
} from 'haraka-suite/store'
import type { DirectoryBackend } from 'haraka-suite/auth'
import {
  createDavHandler,
  createScheduler,
  davConfigShape,
  type DavConfig,
  type DavPrincipal,
  wellKnownMounts,
} from '#suite/dav/index'

export interface DavTestUser extends DavPrincipal {
  readonly password: string
}

/** CalDAVTester's accounts: `user01`…`user40` (password = login, e-mail `<login>@example.com`) plus admin and apprentice. */
export function caldavtesterUsers(count = 40): DavTestUser[] {
  const user = (login: string, displayName: string): DavTestUser => ({
    id: login as PrincipalId,
    account: login as AccountId,
    name: login,
    displayName,
    emails: [`${login}@example.com`],
    password: login,
  })
  const out = [user('admin', 'Super User'), user('apprentice', 'Apprentice Super User'), user('i18nuser', 'まだ')]
  for (let i = 1; i <= count; i++)
    out.push(user(`user${String(i).padStart(2, '0')}`, `User ${String(i).padStart(2, '0')}`))
  return out
}

/** The sharing service's directory: the test users, one tenant, no groups. */
function usersResolver(list: readonly DavTestUser[]): PrincipalResolver {
  const all: SharingPrincipal[] = list.map((u) => ({
    id: u.id,
    kind: 'individual',
    name: u.name,
    displayName: u.displayName,
    emails: u.emails,
    account: u.account,
    tenant: null,
    disabled: false,
  }))
  return {
    principal: async (id) => all.find((p) => p.id === id) ?? null,
    byAccount: async (account) => all.find((p) => p.account === account) ?? null,
    lookup: async (name) => {
      const n = name.toLowerCase()
      return all.find((p) => p.name === n || p.emails.includes(n)) ?? null
    },
    groupsOf: async () => [],
    search: async (q) => ({ items: all.slice(0, q.limit), next: null }),
  }
}

export interface DavTestServer {
  readonly port: number
  readonly url: string
  close(): Promise<void>
}

/**
 * A DAV server for client tests and conformance suites: the real handler and well-known redirects over the in-memory
 * groupware store, Basic against a fixed user list, plain HTTP.
 */
export async function startDavServer(
  opts: {
    users?: readonly DavTestUser[]
    host?: string
    port?: number
    logLevel?: LogLevel
    log?: (line: string) => void
  } = {},
): Promise<DavTestServer> {
  const users = new Map((opts.users ?? caldavtesterUsers()).map((u) => [u.name, u]))
  const principals = usersResolver([...users.values()])
  const notifier = createInProcessNotifier()
  const driver = createMemoryGroupwareDriver()
  const groupware = createGroupwareService({ driver, notifier })
  const sharing = createSharingService({
    store: createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier,
      indexer: messageIndexer,
    }),
    groupware,
    driver: groupwareSharingDriver({
      groupware: driver,
      index: createMemoryShareIndex(),
      defaults: DEFAULT_GROUPWARE_DEFAULTS,
    }),
    principals,
    notifier,
    config: { usersMayShareWithAnyone: true },
  })
  // CalendarServer's default calendar takes every component; CalDAVTester PUTs VFREEBUSY and VJOURNAL into it
  for (const user of users.values()) {
    const store = await groupware.open(user.account)
    const calendar = await store.collectionByName('calendar', 'default')
    if (calendar)
      await store.updateCollection(
        calendar.id,
        { components: ['VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY'] },
        { via: 'admin', session: null, principal: null },
      )
  }
  const config = (schema(davConfigShape)['~standard'].validate({}) as { value: DavConfig }).value
  const byEmail = new Map([...users.values()].flatMap((u) => u.emails.map((e) => [e.toLowerCase(), u] as const)))
  const log = createLogger(
    { sinks: [textSink(opts.log ?? (() => undefined))], level: opts.logLevel ?? 'info' },
    { scope: 'boot' },
  )
  // scheduling between the test accounts; other addresses have no route (no queue)
  const scheduler = createScheduler({
    groupware: () => groupware,
    directory: () =>
      ({
        principal: async (id: string) => {
          const u = [...users.values()].find((x) => x.id === id)
          return u ? { ...u, kind: 'individual', tenant: null, disabled: false } : null
        },
        resolveAddress: async (address: string) => {
          const u = byEmail.get(address.toLowerCase())
          return u
            ? { type: 'principal', principal: { ...u, id: u.id, account: u.account }, detail: null }
            : { type: 'unknown' }
        },
      }) as unknown as DirectoryBackend,
    queue: () => undefined,
    parser: groupwareParser,
    config: () => config,
    log,
    me: 'dav.test',
  })
  const handler = createDavHandler({
    sharing: () => sharing,
    directoryPrincipal: (id) => principals.principal(id),
    principalSearch: async (_tenant, text, limit) =>
      [...users.values()]
        .filter((u) => [u.name, u.displayName, ...u.emails].some((v) => v.toLowerCase().includes(text.toLowerCase())))
        .slice(0, limit),
    authenticate: async (request) => {
      const header = request.headers.get('authorization') ?? ''
      const [login = '', password] = Buffer.from(header.replace(/^basic /i, ''), 'base64')
        .toString()
        .split(':')
      const user = users.get(login)
      if (/^basic /i.test(header) && user && user.password === password) return { ok: true, principal: user }
      return {
        ok: false,
        response: new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="dav"' } }),
      }
    },
    config: () => config,
    log,
    parser: groupwareParser,
    scheduler,
    vcard: vcardCodec,
    expander: recurrenceExpander,
  })
  const wellKnown = wellKnownMounts()
  const server = http.createServer((req, res) => {
    const url = new URL(req.url as string, `http://${req.headers.host ?? 'localhost'}`)
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headersDistinct)) for (const x of v ?? []) headers.append(k, x)
    const body = req.method === 'GET' || req.method === 'HEAD' ? null : (Readable.toWeb(req) as ReadableStream)
    const request = new Request(url, {
      method: req.method,
      headers,
      body,
      ...(body && { duplex: 'half' }),
    } as RequestInit)
    const mount = wellKnown.find((m) => url.pathname === m.prefix || url.pathname.startsWith(`${m.prefix}/`))
    void (
      mount
        ? mount.handle(request, undefined)
        : handler(request, undefined, { ip: req.socket.remoteAddress ?? '', secure: false })
    ).then(async (response) => {
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(Buffer.from(await response.arrayBuffer()))
    })
  })
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    url: `http://${opts.host ?? '127.0.0.1'}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** usage: node conformance/dav/server.ts [--port 40080] [--host 0.0.0.0] — runs until killed, logging each request */
if (import.meta.main) {
  const portArg = process.argv.indexOf('--port')
  const hostArg = process.argv.indexOf('--host')
  const s = await startDavServer({
    port: portArg > 0 ? Number(process.argv[portArg + 1]) : 40080,
    host: hostArg > 0 ? (process.argv[hostArg + 1] as string) : '0.0.0.0',
    logLevel: 'protocol',
    log: (line) => process.stdout.write(`${line}\n`),
  })
  process.stdout.write(`${JSON.stringify({ ready: true, url: s.url })}\n`)
}
