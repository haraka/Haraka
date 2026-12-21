import type { AccountId, PrincipalId } from 'haraka/core'
import { createLogger, textSink } from 'haraka/core'
import type { Principal } from '#auth'
import { recurrenceExpander } from '#groupware'
import {
  createJmapServer,
  type JmapServer,
  type JmapServerOptions,
  principalFromDirectory,
  type SchedulingSender,
  tokenAuthenticator,
  type UsersDirectory,
} from '#jmap'
import { messageIndexer } from '@haraka/message-index'
import type { EnqueueRequest, QueueItem, QueueStore } from 'haraka/queue'
import {
  type AccountStore,
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createFilesService,
  createMemoryDriver,
  createMemoryFilesDriver,
  createMemoryGroupwareDriver,
  createStoreService,
  type SharingService,
  type StoreFilesService,
  type StoreService,
} from '#store'
import { testSharing } from '../jmap/support.ts'
import type { QueueId } from 'haraka/core'
import { createMcpServer, type McpServer, type McpServerOptions } from '../../src/mcp/server.ts'
import { type Caller, expandScopes, type Scope, SCOPES, type Tool } from '../../src/mcp/tools.ts'

export const ALICE: Principal = {
  id: 'p-alice' as PrincipalId,
  kind: 'individual',
  name: 'alice@example.com',
  tenant: null,
  account: 'acc-alice' as AccountId,
  emails: ['alice@example.com'],
  displayName: 'Alice Example',
  disabled: false,
}

export const ALL_SCOPES = Object.keys(SCOPES) as Scope[]

export function caller(scopes: readonly string[], principal: Principal | null = ALICE, id = 'grant-1'): Caller {
  return {
    id,
    account: principal?.name ?? 'operator',
    principal,
    scopes: expandScopes(scopes),
    client: 'test-client',
    authAt: null,
  }
}

/** A caller whose OAuth grant limits the history to the last `historyDays` days. */
export const limited = (
  scopes: readonly string[],
  historyDays: number,
  principal: Principal | null = ALICE,
): Caller => ({
  ...caller(scopes, principal),
  historyDays,
})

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

export interface World {
  readonly store: StoreService
  readonly sharing: SharingService
  /** Present exactly when the world was made with `files`. */
  readonly files: StoreFilesService | undefined
  readonly directory: UsersDirectory
  readonly jmap: JmapServer
  readonly queue: ReturnType<typeof memoryQueue>
  readonly logs: string[]
  readonly log: ReturnType<typeof createLogger>
  deliver(raw: string, opts?: { mailbox?: string; flags?: string[]; date?: number }): Promise<void>
  server(tools: readonly Tool[], opts?: Partial<McpServerOptions>): McpServer
  close(): Promise<void>
}

/** A real JMAP server over the in-memory store and groupware drivers, and a logger the tests read. */
export async function world(
  opts: {
    schedule?: SchedulingSender
    limits?: { maxObjectsInGet: number }
    masked?: JmapServerOptions['masked']
    booking?: JmapServerOptions['booking']
    dkimKeys?: JmapServerOptions['dkimKeys']
    /** Offer file storage: the files service and the FileNode methods. */
    files?: boolean
  } = {},
): Promise<World> {
  const blobs = createMemoryBlobStore()
  let files: StoreFilesService | undefined
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs,
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
    ...(opts.files
      ? {
          files: {
            accounts: (signal) => (files as StoreFilesService).accounts(signal),
            blobs: (account, signal) => (files as StoreFilesService).blobs(account, signal),
            open: (account, signal) => (files as StoreFilesService).open(account, signal),
          },
        }
      : {}),
  })
  const filesNotifier = createInProcessNotifier()
  if (opts.files)
    files = createFilesService({
      driver: createMemoryFilesDriver(),
      blobs,
      notifier: filesNotifier,
      ensureAccount: (account) => store.ensureAccount(account),
    })
  const gwDriver = createMemoryGroupwareDriver()
  const notifier = createInProcessNotifier()
  const groupware = createGroupwareService({ driver: gwDriver, notifier })
  const logs: string[] = []
  const log = createLogger({ sinks: [textSink((l) => logs.push(l))], level: 'debug' }, { scope: 'boot' })
  const queue = memoryQueue()
  const shared = testSharing(store, groupware, gwDriver, notifier, tokenAuthenticator(new Map()), {
    ...(files ? { files } : {}),
  })
  shared.directory.register(principalFromDirectory(ALICE) as NonNullable<ReturnType<typeof principalFromDirectory>>)
  const jmap = createJmapServer({
    store,
    authenticate: shared.authenticate,
    sharing: shared.sharing,
    principals: shared.directory.principals,
    log,
    queue: () => queue,
    hostname: 'test.example',
    groupware,
    expander: recurrenceExpander,
    ...(opts.schedule && { schedule: opts.schedule }),
    ...(opts.limits && { limits: opts.limits }),
    ...(opts.masked && { masked: opts.masked }),
    ...(opts.booking && { booking: opts.booking }),
    ...(opts.dkimKeys && { dkimKeys: opts.dkimKeys }),
    ...(files ? { files: { maxFileSize: 2 * 1024 ** 3, maxPendingUpload: 10 * 1024 ** 3 } } : {}),
  })
  let account: AccountStore | null = null
  return {
    store,
    sharing: shared.sharing,
    files,
    directory: shared.directory,
    jmap,
    queue,
    logs,
    log,
    async deliver(raw, o = {}) {
      if (!account) {
        await store.ensureAccount(ALICE.account as AccountId)
        account = await store.open(ALICE.account as AccountId)
      }
      const boxes = await account.mailboxes()
      const box = boxes.find((m) => m.name === (o.mailbox ?? 'INBOX')) ?? (boxes[0] as (typeof boxes)[number])
      const w = account.blobWriter()
      await w.write(new Uint8Array(Buffer.from(raw.replace(/\r?\n/g, '\r\n'))))
      const blob = await w.commit()
      await account.append(box.id, [{ blob, flags: o.flags ?? [], internalDate: o.date ?? Date.now() }], {
        protocol: 'deliver',
        session: null,
      })
    },
    server: (tools, opts = {}) =>
      createMcpServer({
        name: 'haraka-test',
        version: '0.0.0',
        tools,
        scopes: new Set(ALL_SCOPES),
        log,
        limits: { maxResults: 50, maxBodyChars: 2000 },
        callsPerMinute: 0,
        ...opts,
      }),
    async close() {
      await jmap.close()
      await account?.close()
      await files?.close()
      await filesNotifier.close()
      await groupware.close()
      await store.close()
      await notifier.close()
    },
  }
}

export function message(
  o: { from?: string; to?: string; subject?: string; body?: string; id?: string; refs?: string; html?: string } = {},
) {
  return [
    `From: ${o.from ?? 'Carol <carol@example.org>'}`,
    `To: ${o.to ?? 'Alice <alice@example.com>'}`,
    `Subject: ${o.subject ?? 'Hello'}`,
    'Date: Mon, 2 Nov 2026 10:00:00 -0800',
    `Message-ID: <${o.id ?? `${Math.random().toString(36).slice(2)}@example.org`}>`,
    ...(o.refs ? [`In-Reply-To: <${o.refs}>`, `References: <${o.refs}>`] : []),
    'MIME-Version: 1.0',
    `Content-Type: ${o.html ? 'text/html' : 'text/plain'}; charset=utf-8`,
    '',
    o.html ?? o.body ?? 'Hi Alice, how are you?',
    '',
  ].join('\n')
}

let nextId = 1
/** tools/call through the server core, legacy era; returns the result object. */
export async function call(server: McpServer, who: Caller, name: string, args: Record<string, unknown> = {}) {
  const res = await server.handle(
    { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } },
    who,
  )
  if (!res || 'error' in res) throw new Error(`call failed: ${JSON.stringify(res)}`)
  return res.result as {
    content: { type: string; text: string }[]
    // biome-ignore lint/suspicious/noExplicitAny: tests walk structured results freely
    structuredContent: any
    isError: boolean
  }
}
