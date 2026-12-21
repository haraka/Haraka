import { createLogger, textSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { createFilesHandler } from '#dav'
import {
  createFilesService,
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryFilesDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  type FilesServiceOptions,
  groupwareSharingDriver,
} from '#store'
import { davConfig, USERS, usersResolver } from '../support.ts'

export interface HandlerWorld {
  /** One request as `user` (alice by default) straight into the handler. */
  send(
    method: string,
    path: string,
    over?: { headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream<Uint8Array>; user?: string },
  ): Promise<Response>
  /** The clock the engine and the handler read, ms. */
  clock: number
  close(): Promise<void>
}

export interface HandlerWorldOptions {
  readonly pool?: FilesServiceOptions['pool']
  readonly maxNodes?: number
  readonly maxFileSize?: number
  readonly config?: Record<string, unknown>
}

/**
 * The real handler over the real engine with a clock and a quota pool the test sets, for what the server's own wiring
 * does not expose. Authentication is the one stand-in: Basic names the user.
 */
export async function handlerWorld(options: HandlerWorldOptions = {}): Promise<HandlerWorld> {
  const world = { clock: Date.UTC(2026, 11, 21, 12) } as HandlerWorld
  const notifier = createInProcessNotifier()
  const blobs = createMemoryBlobStore()
  const groupwareDriver = createMemoryGroupwareDriver()
  const store = createStoreService({ driver: createMemoryDriver(), blobs, notifier, indexer: messageIndexer })
  const groupware = createGroupwareService({ driver: groupwareDriver, notifier })
  const files = createFilesService({
    driver: createMemoryFilesDriver({ now: () => world.clock }),
    blobs,
    notifier,
    ensureAccount: (account, signal) => store.ensureAccount(account, signal),
    now: () => world.clock,
    ...(options.pool && { pool: options.pool }),
    ...(options.maxNodes !== undefined && { maxNodes: options.maxNodes }),
    ...(options.maxFileSize !== undefined && { maxFileSize: options.maxFileSize }),
  })
  const sharing = createSharingService({
    store,
    groupware,
    files,
    driver: groupwareSharingDriver({
      groupware: groupwareDriver,
      index: createMemoryShareIndex(),
      defaults: DEFAULT_GROUPWARE_DEFAULTS,
    }),
    principals: usersResolver(),
    notifier,
  })
  const handler = createFilesHandler({
    sharing: () => sharing,
    authenticate: async (request) => {
      const user = Buffer.from((request.headers.get('authorization') ?? '').slice(6), 'base64')
        .toString()
        .split(':')[0]
      const principal = USERS[user ?? '']
      return principal ? { ok: true, principal } : { ok: false, response: new Response(null, { status: 401 }) }
    },
    config: () => davConfig(options.config),
    log: createLogger({ sinks: [textSink(() => undefined)] }, { scope: 'boot' }),
    now: () => world.clock,
  })
  return Object.assign(world, {
    send: (method: string, path: string, over: Parameters<HandlerWorld['send']>[2] = {}) =>
      handler(
        new Request(`http://dav.test${path}`, {
          method,
          headers: {
            authorization: `Basic ${Buffer.from(`${over.user ?? 'alice'}:pw`).toString('base64')}`,
            ...over.headers,
          },
          ...(over.body !== undefined && {
            body: typeof over.body === 'string' ? new TextEncoder().encode(over.body) : over.body,
            duplex: 'half',
          }),
        } as RequestInit),
        undefined as never,
        { ip: '127.0.0.1', secure: true },
      ),
    async close() {
      await files.close()
      await notifier.close()
    },
  })
}
