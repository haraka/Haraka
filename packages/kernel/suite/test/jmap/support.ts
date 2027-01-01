import type { AddressInfo } from 'node:net'
import { after } from 'node:test'
import type { Server } from 'node:http'
import type { AccountId, QueueId } from 'haraka/core'
import { recurrenceExpander } from '#groupware'
import { createLogger, textSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import type { EnqueueRequest, QueueItem, QueueStore } from 'haraka/queue'
import {
  type AccountStore,
  createFilesService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryFilesDriver,
  createGroupwareService,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  type GroupwareDriver,
  groupwareSharingDriver,
  type Notifier,
  type PrincipalResolver,
  type SharingService,
  type StoreFilesService,
  type StoreGroupwareService,
  type StoreService,
} from '#store'
import {
  type Authenticator,
  createJmapServer,
  type JmapPrincipal,
  type JmapServer,
  type JmapServerOptions,
  serveJmap,
  tokenAuthenticator,
  type UsersDirectory,
  usersDirectory,
} from '../../src/jmap/index.ts'

/**
 * The sharing service over a test's store and groupware driver, with a directory of the users the authenticator
 * returns (each is registered as it signs in).
 */
export function testSharing(
  store: StoreService,
  groupware: StoreGroupwareService,
  driver: GroupwareDriver,
  notifier: Notifier,
  authenticate: Authenticator,
  extra: {
    files?: StoreFilesService
    principals?: (base: PrincipalResolver) => PrincipalResolver
    shareWithAnyone?: boolean
    now?: () => number
  } = {},
): { sharing: SharingService; directory: UsersDirectory; principals: PrincipalResolver; authenticate: Authenticator } {
  const directory = usersDirectory()
  const principals = extra.principals ? extra.principals(directory.principals) : directory.principals
  const sharing = createSharingService({
    store,
    groupware,
    ...(extra.files ? { files: extra.files } : {}),
    principals,
    ...(extra.shareWithAnyone ? { config: { usersMayShareWithAnyone: true } } : {}),
    ...(extra.now ? { now: extra.now } : {}),
    notifier,
    driver: groupwareSharingDriver({
      groupware: driver,
      index: createMemoryShareIndex(),
      defaults: DEFAULT_GROUPWARE_DEFAULTS,
    }),
  })
  return {
    sharing,
    directory,
    principals,
    authenticate: async (request, signal, client, service) => {
      const p = await authenticate(request, signal, client, service)
      if (p) directory.register(p)
      return p
    },
  }
}

export const ALICE: JmapPrincipal = {
  username: 'alice@example.com',
  accountId: 'acc-alice' as AccountId,
  name: 'Alice Example',
  emails: ['alice@example.com', '*@alias.example.com'],
  quota: { storage: 10_000_000, messages: null },
}
export const BOB: JmapPrincipal = {
  username: 'bob@example.com',
  accountId: 'acc-bob' as AccountId,
  name: 'Bob',
  emails: ['bob@example.com'],
}

export const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:submission',
  'urn:ietf:params:jmap:vacationresponse',
  'urn:ietf:params:jmap:blob',
  'urn:ietf:params:jmap:quota',
]

/** A queue that keeps what it was given: enough for EmailSubmission. */
export function memoryQueue(): QueueStore & { readonly items: { req: EnqueueRequest; body: Uint8Array }[] } {
  const items: { req: EnqueueRequest; body: Uint8Array }[] = []
  const no = () => {
    throw new Error('not in the test queue')
  }
  return {
    name: 'test',
    items,
    enqueueMany: no,
    async enqueue(req) {
      const chunks: Uint8Array[] = []
      for await (const c of req.body as unknown as AsyncIterable<Uint8Array>) chunks.push(c)
      items.push({ req, body: new Uint8Array(Buffer.concat(chunks)) })
      return [{ id: `q${items.length}` as QueueId } as QueueItem]
    },
    lease: no,
    ready: no,
    body: no,
    complete: no,
    defer: no,
    release: no,
    quarantine: no,
    get: no,
    list: no,
    retryNow: no,
    remove: no,
    suspend: no,
    suspension: no,
    rebind: no,
    bounceMatching: no,
    stats: no,
    summary: no,
    onReady: () => () => {},
    close: async () => {},
  }
}

/** Servers a test file opened and has not closed; closed when the file ends, even after a failed test. */
const open = new Set<() => Promise<void>>()
after(async () => {
  for (const close of [...open]) await close()
})

/** Registers a close function; the returned function runs it once and forgets it. */
export function track(close: () => Promise<void>): () => Promise<void> {
  let done: Promise<void> | null = null
  const once = () => {
    open.delete(once)
    done ??= close()
    return done
  }
  open.add(once)
  return once
}

/** What a files test may set; the service is present exactly when the harness is given this. */
export interface FilesHarnessOptions {
  readonly maxFileSize?: number
  readonly maxPendingUpload?: number
  readonly maxNodes?: number | null
  readonly trashKeep?: number
  /** The account's storage limit, shared by mail and files. */
  readonly quota?: number | null
  readonly principals?: (base: PrincipalResolver) => PrincipalResolver
  readonly shareWithAnyone?: boolean
}

export interface Harness {
  readonly store: StoreService
  readonly driver: ReturnType<typeof createMemoryDriver>
  readonly blobs: ReturnType<typeof createMemoryBlobStore>
  /** The notifier the files beacons travel on. */
  readonly filesNotifier: Notifier
  readonly files: StoreFilesService | undefined
  readonly groupware: StoreGroupwareService
  readonly jmap: JmapServer
  readonly http: Server
  readonly url: string
  /** Stops the JMAP server and starts another over the same stores, as a restart does. */
  restart(server?: Partial<JmapServerOptions>): Promise<void>
  readonly logs: string[]
  readonly queue: ReturnType<typeof memoryQueue>
  readonly sharing: SharingService
  readonly directory: UsersDirectory
  /** One JMAP request as alice (or `token`); returns methodResponses. */
  call(calls: unknown[][], opts?: { token?: string; using?: string[] }): Promise<Json[]>
  fetch(path: string, init?: RequestInit & { token?: string }): Promise<Response>
  /** Delivers raw RFC 5322 bytes to a mailbox (by role or name) the way the delivery step does. */
  deliver(raw: string, opts?: { account?: AccountId; mailbox?: string; flags?: string[]; date?: number }): Promise<void>
  account(id?: AccountId): Promise<AccountStore>
  close(): Promise<void>
}

export async function harness(
  opts: { now?: () => number; server?: Partial<JmapServerOptions>; files?: FilesHarnessOptions } = {},
): Promise<Harness> {
  const blobs = createMemoryBlobStore(opts.now ? { now: opts.now } : {})
  // the files service needs the store for its quota pool and the store's GC needs the files service
  let filesService: StoreFilesService | undefined
  const driver = createMemoryDriver()
  const store = createStoreService({
    driver,
    blobs,
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
    ...(opts.files
      ? {
          files: {
            accounts: (signal) => (filesService as StoreFilesService).accounts(signal),
            blobs: (account, signal) => (filesService as StoreFilesService).blobs(account, signal),
            open: (account, signal) => (filesService as StoreFilesService).open(account, signal),
          },
        }
      : {}),
    ...(opts.now ? { now: opts.now } : {}),
  })
  const gwDriver = createMemoryGroupwareDriver()
  const notifier = createInProcessNotifier()
  const groupware = createGroupwareService({ driver: gwDriver, notifier })
  const filesNotifier = createInProcessNotifier()
  const f = opts.files
  const files = f
    ? createFilesService({
        driver: createMemoryFilesDriver(opts.now ? { now: opts.now } : {}),
        blobs,
        notifier: filesNotifier,
        ...(f.maxFileSize !== undefined && { maxFileSize: f.maxFileSize }),
        ...(f.maxNodes !== undefined && { maxNodes: f.maxNodes }),
        ...(f.trashKeep !== undefined && { trashKeep: f.trashKeep }),
        ...(opts.now && { now: opts.now }),
        // the pool: what mail holds of the account against the directory's limit, as the store service wires it
        pool: async (account) => {
          const mail = await store.open(account)
          try {
            const used = (await mail.quota()).reduce((n, r) => n + (r.resources.get('STORAGE')?.usage ?? 0), 0)
            return { used, limit: f.quota ?? null }
          } finally {
            await mail.close()
          }
        },
        ensureAccount: (account) => store.ensureAccount(account),
      })
    : undefined
  filesService = files
  const logs: string[] = []
  const log = createLogger({ sinks: [textSink((l) => logs.push(l))], level: 'debug' }, { scope: 'boot' })
  const queue = memoryQueue()
  const shared = testSharing(
    store,
    groupware,
    gwDriver,
    notifier,
    opts.server?.authenticate ??
      tokenAuthenticator(
        new Map([
          ['alice-token', ALICE],
          ['bob-token', BOB],
        ]),
      ),
    {
      ...(files ? { files } : {}),
      ...(f?.principals ? { principals: f.principals } : {}),
      ...(f?.shareWithAnyone ? { shareWithAnyone: true } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    },
  )
  for (const p of [ALICE, BOB]) shared.directory.register(p)
  const serve = async (extra: Partial<JmapServerOptions>) => {
    const jmap = createJmapServer({
      store,
      log,
      queue: () => queue,
      hostname: 'test.example',
      groupware,
      expander: recurrenceExpander,
      ...(opts.now ? { now: opts.now } : {}),
      ...(f
        ? {
            files: {
              maxFileSize: f.maxFileSize ?? 2 * 1024 ** 3,
              maxPendingUpload: f.maxPendingUpload ?? 10 * 1024 ** 3,
            },
            ...(f.shareWithAnyone ? { shareWithAnyone: true } : {}),
          }
        : {}),
      ...opts.server,
      ...extra,
      authenticate: shared.authenticate,
      sharing: shared.sharing,
      principals: shared.principals,
    })
    const http = serveJmap(jmap)
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    return { jmap, http, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }
  }
  const stopServing = async () => {
    await running.jmap.close()
    // close() waits for every connection, so drop the keep-alive ones first
    const closed = new Promise((r) => running.http.close(r))
    running.http.closeAllConnections()
    await closed
  }
  let running = await serve({})
  const stores = new Map<AccountId, AccountStore>()
  const account = async (id: AccountId = ALICE.accountId) => {
    let s = stores.get(id)
    if (!s) {
      await store.ensureAccount(id)
      s = await store.open(id)
      stores.set(id, s)
    }
    return s
  }
  const fetchJ = (path: string, init: RequestInit & { token?: string } = {}) => {
    const { token = 'alice-token', ...rest } = init
    return fetch(`${running.url}${path}`, {
      ...rest,
      headers: { authorization: `Bearer ${token}`, ...((rest.headers as Record<string, string>) ?? {}) },
    })
  }
  return {
    store,
    driver,
    blobs,
    filesNotifier,
    files,
    groupware,
    get jmap() {
      return running.jmap
    },
    get http() {
      return running.http
    },
    get url() {
      return running.url
    },
    async restart(server = {}) {
      await stopServing()
      running = await serve(server)
    },
    logs,
    queue,
    sharing: shared.sharing,
    directory: shared.directory,
    async call(calls, o = {}) {
      const res = await fetchJ('/jmap/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ using: o.using ?? USING, methodCalls: calls }),
        ...(o.token ? { token: o.token } : {}),
      })
      if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
      return ((await res.json()) as { methodResponses: Json[] }).methodResponses
    },
    fetch: fetchJ,
    async deliver(raw, o = {}) {
      const s = await account(o.account)
      const boxes = await s.mailboxes()
      const box = boxes.find((m) => m.name === (o.mailbox ?? 'INBOX')) ?? (boxes[0] as (typeof boxes)[number])
      const w = s.blobWriter()
      await w.write(new Uint8Array(Buffer.from(raw.replace(/\r?\n/g, '\r\n'))))
      const blob = await w.commit()
      await s.append(box.id, [{ blob, flags: o.flags ?? [], internalDate: o.date ?? Date.now() }], {
        protocol: 'deliver',
        session: null,
      })
    },
    account,
    close: track(async () => {
      await stopServing()
      for (const s of stores.values()) await s.close()
      await files?.close()
      await filesNotifier.close()
      await groupware.close()
      await store.close()
      await notifier.close()
    }),
  }
}

export function message(
  o: { from?: string; to?: string; subject?: string; body?: string; id?: string; refs?: string; date?: string } = {},
) {
  return [
    `From: ${o.from ?? 'Carol <carol@example.org>'}`,
    `To: ${o.to ?? 'Alice <alice@example.com>'}`,
    `Subject: ${o.subject ?? 'Hello'}`,
    `Date: ${o.date ?? 'Mon, 2 Nov 2026 10:00:00 -0800'}`,
    `Message-ID: <${o.id ?? `${Math.random().toString(36).slice(2)}@example.org`}>`,
    ...(o.refs ? [`In-Reply-To: <${o.refs}>`, `References: <${o.refs}>`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    o.body ?? 'Hi Alice, how are you?',
    '',
  ].join('\n')
}

/** The single response of a one-call request, failing loudly on an `error` response. */
export function only(responses: Json[], name?: string): Json {
  const r = responses.find((x) => !name || x[0] === name) ?? responses[0]
  if (!r || r[0] === 'error') throw new Error(`method failed: ${JSON.stringify(r)}`)
  return r[1] as Json
}

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
export type Json = any
