import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { createFsBlobStore } from 'haraka/blob-fs'
import { createPackBlobStore, packConfigShape, packOptions } from '#blob-pack'
import { type ConfigLoader, type Infer, schema } from '@haraka/config/schema'
import {
  type AccountId,
  type Cancellable,
  clockServiceRef,
  HarakaError,
  type HookKernel,
  importOptional,
  kvServiceRef,
  type Logger,
  metricsServiceRef,
} from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { directoryPrincipals, directoryServiceRef, webAuthServiceRef } from '#auth'
import { davConfigShape } from '#dav/config'
import { filesConfigShape, filesServiceRef } from '#files'
import { groupwareParser, groupwareServiceRef, indexWindow } from '#groupware'
import {
  type BlobStore,
  type ChangeBeacon,
  createSearchIndexer,
  createGroupwareService,
  createFilesService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryFilesDriver,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  DEFAULT_MAILBOXES,
  type FilesDriver,
  type GroupwareDriver,
  isAccessKey,
  isFilesBeaconAccount,
  isGroupwareBeaconAccount,
  type MailStoreDriver,
  type Notifier,
  type SearchIndex,
  type ShareIndexDriver,
  sharingServiceRef,
  groupwareSharingDriver,
  type StoreEvent,
  storeConfigShape,
  StoreError,
  storeServiceRef,
} from '#store'
import {
  createSqliteDriver,
  createSqliteShareIndex,
  createStoreClient,
  SQLITE_CAPABILITIES,
  type StoreProcesses,
  type StoreProcessesOptions,
  startStoreProcesses,
  storeSockets,
} from '#store-sqlite'
import { createIpcNotifier, createIpcNotifierHub } from '#notify'
import { createFts5SearchIndex, startFts5Process } from '#search-fts5'
import { adminTokenRef, type HarakaService, type HttpClient, type ServiceContext, sendRightsRef } from 'haraka'
import { firstProcess, supervisedWorker } from 'haraka/extension'
import type { SuiteHooks } from './hooks.ts'
import { openRetention } from './retention-service.ts'
import { type AccountUsage, storeAdminRoutes, storeUsageRoutes, type UsageCaller } from './store-admin.ts'
import { backupConfigShape } from './backup/config.ts'
import { backupMaintenance } from './backup/job.ts'
import { createMaintenance, storeMaintenanceRef, sweepFiles } from './store-maintenance.ts'
import { renamingForgedAuthResults, trustedAuthserv } from './auth-results.ts'
import { dmarcServiceRef } from './dmarc/service.ts'
import { type Factory, type StoreDriverRegistry, storeDriverRegistry } from './store-drivers.ts'

// blob-s3, store-postgres and search-postgres are imported only when store.ini selects them: a worker without them
// does not load their code
export const storeShape = {
  ...storeConfigShape,
  sqlite: {
    /** The account databases (`driver = sqlite`), relative to the install root. */
    dir: 'string=store/accounts',
    /** macOS: F_FULLFSYNC on commit, which survives a power loss on drives that cache writes. */
    fullfsync: 'bool=false',
  },
  fs: {
    /** The blob files (`blob = fs`), relative to the install root. */
    dir: 'string=store/blobs',
  },
  pack: packConfigShape,
  search: {
    /** The FTS5 index files (`search = fts5`), relative to the install root. */
    dir: 'string=store/search',
    /** FTS5 indexer process shards in the supervisor; 0 matches `[processes] count`. */
    processes: 'int=0',
    /** search = postgres: the database, when it is not `[postgres] url`. */
    url: 'secret?',
    /** Postgres schema of the search tables (`search = postgres`). */
    schema: 'string=haraka_search',
    /** `search = postgres` ranking: `tsvector` (`ts_rank`) or `bm25` (needs the pg_textsearch extension). */
    ranking: 'enum:tsvector|bm25=tsvector',
  },
  postgres: {
    /** `postgres://user:password@host:5432/db`: driver, notifier and search = postgres. */
    url: 'secret?',
    /** Postgres schema of the mail store tables. */
    schema: 'string=haraka_store',
    /** Mail store connections per process. */
    pool_max: 'int=10',
    /** The LISTEN/NOTIFY channel of notifier = postgres. */
    channel: 'string=haraka_store',
  },
  s3: {
    /** S3 endpoint URL (`blob = s3`). */
    endpoint: 'string?',
    /** S3 bucket. */
    bucket: 'string?',
    /** S3 region. */
    region: 'string=us-east-1',
    /**
     * S3 access key; `blob = s3` and an S3 retention archive need it with `secret_access_key`. A backup to `s3://` without
     * keys uses AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN), then the role of the EC2 instance.
     */
    access_key_id: 'string?',
    /** S3 secret key. */
    secret_access_key: 'secret?',
    /** S3 session token of temporary credentials. */
    session_token: 'secret?',
    /** Key prefix in the bucket. */
    prefix: 'string=',
    /** `<endpoint>/<bucket>/<key>` URLs, which most S3-compatible servers other than AWS need. */
    force_path_style: 'bool=false',
    /** Writers spool messages above 1 MiB here (default: the OS temp dir). */
    spool_dir: 'path?',
  },
} as const
const storeSchema = schema(storeShape)
type StoreSettings = Infer<typeof storeShape>

const invalid = (message: string) => new HarakaError('CONFIG_INVALID', `store.ini ${message}`)

/** `[postgres] url`, required by every Postgres-backed choice. */
function postgresUrl(cfg: StoreSettings, what: string): string {
  if (!cfg.postgres.url) throw invalid(`${what} = postgres needs [postgres] url`)
  return cfg.postgres.url
}

/** A driver a plugin registered: it gets its own store.ini section (`[<name>]`) as options. */
async function registered<T>(
  kind: string,
  name: string,
  factories: Map<string, Factory<T>>,
  raw: Readonly<Record<string, unknown>>,
): Promise<T> {
  const create = factories.get(name)
  if (create === undefined) throw invalid(`${kind} ${name} is not built in and no plugin registers it`)
  return create((raw[name] ?? {}) as Readonly<Record<string, unknown>>)
}

function storeProcessOptions(cfg: StoreSettings, base: string): StoreProcessesOptions {
  const { socketDir, stores } = sharedPaths(cfg, base)
  // the store processes listen on these: refuse one the OS would reject
  stores()
  return {
    dir: path.resolve(base, cfg.sqlite.dir),
    socketDir,
    count: cfg.processes.count,
    fullfsync: cfg.sqlite.fullfsync,
    fsync: cfg.main.fsync,
    pageSize: cfg.limits.page_size,
    groupCommitMs: cfg.limits.group_commit_window,
    maxMessageSize: cfg.main.max_message_size,
    ...(cfg.main.blob === 'pack' ? { pack: packOptions(cfg.pack, base) } : {}),
  }
}

/** `sockaddr_un.sun_path` in bytes: a longer socket path fails at listen with a bare EINVAL. */
export const unixSocketPathMax = (platform: NodeJS.Platform = process.platform) => (platform === 'linux' ? 108 : 104)

function unixSocket(socket: string): string {
  const bytes = Buffer.byteLength(socket)
  const max = unixSocketPathMax()
  if (bytes > max)
    throw invalid(
      `[processes] socket_dir: socket path ${socket} is ${bytes} bytes, over this system's limit of ${max}; set a shorter socket_dir`,
    )
  return socket
}

/** The sockets of the store processes and the notifier hub; each getter refuses a path that is too long. */
function sharedPaths(cfg: StoreSettings, base: string) {
  const socketDir = path.resolve(base, cfg.processes.socket_dir ?? path.join(cfg.sqlite.dir, '..', 'sockets'))
  return {
    socketDir,
    stores: () => storeSockets(socketDir, cfg.processes.count).map(unixSocket),
    notifier: () => unixSocket(path.join(socketDir, 'notifier.sock')),
  }
}

/**
 * What a supervisor (smtp.ini nodes > 0) runs once for all its workers, by store.ini: the SQLite store processes, and
 * the hub of the `in-process` notifier, so a change one worker commits reaches IDLE and push sessions in the others.
 * Each worker's `store` service connects to them. A store that lives in each worker's memory cannot be shared.
 */
export async function startSharedStore(
  loader: ConfigLoader,
  root: string,
  log: Logger,
): Promise<{ close(): Promise<void> }> {
  const cfg = (await loader.load('store.ini', storeSchema)).current().value
  if (cfg.main.driver === 'memory')
    throw invalid('driver = memory is one store per worker: it needs smtp.ini nodes = 0')
  if (cfg.main.driver === 'sqlite' && cfg.processes.count === 0)
    throw invalid('[processes] count = 0 opens the accounts in every worker: smtp.ini nodes > 0 needs count > 0')
  const procs = cfg.main.driver === 'sqlite' ? await startStoreProcesses(storeProcessOptions(cfg, root)) : null
  const searchShards = cfg.search.processes > 0 ? cfg.search.processes : cfg.processes.count
  const indexing =
    procs && supervisorIndexes(cfg) ? sharedIndexer(procs, path.resolve(root, cfg.search.dir), log, searchShards) : null
  const hub =
    cfg.main.notifier === 'in-process'
      ? await createIpcNotifierHub({
          socketPath: sharedPaths(cfg, root).notifier(),
          ...(indexing ? { onPublish: indexing.onPublish } : {}),
        }).catch(async (err: unknown) => {
          await indexing?.close()
          await procs?.close()
          throw err
        })
      : null
  return {
    async close() {
      await hub?.close()
      await indexing?.close()
      await procs?.close()
    },
  }
}

/**
 * With workers, the SQLite store, FTS5 and the hub, the supervisor indexes every account in one FTS5 process, kicked by
 * each beacon the workers publish; the workers' indexes only answer searches. One indexer per worker read every
 * change once per worker and raced the others to apply it.
 */
const supervisorIndexes = (cfg: StoreSettings) =>
  cfg.main.driver === 'sqlite' && cfg.main.search === 'fts5' && cfg.main.notifier === 'in-process'

function sharedIndexer(procs: StoreProcesses, dir: string, log: Logger, shards: number) {
  const client = procs.client()
  const index = startFts5Process({ dir, shards })
  const indexer = createSearchIndexer({
    driver: client,
    index,
    onError: (account, err) => log.warn(`search index of ${account}: ${(err as Error).message}`),
  })
  return {
    onPublish: (beacon: ChangeBeacon) => {
      // the hub also carries groupware and sharing access channels, which have no mail to index
      if (
        !isGroupwareBeaconAccount(beacon.account) &&
        !isFilesBeaconAccount(beacon.account) &&
        !isAccessKey(beacon.account)
      )
        indexer.kick(beacon.account)
    },
    async close() {
      await indexer.close()
      await index.close()
      await client.close()
    },
  }
}

/**
 * store.ini `[main] search`: `fts5` (default) runs the FTS5 index in its own process (08 §6.2), `fts5-inline` in this
 * process (tests, tiny installs), `postgres` in the shared database (clusters), `none` scans stored
 * indexes on every text search.
 */
async function searchIndex(
  cfg: StoreSettings,
  dir: (d: string) => string,
  drivers: StoreDriverRegistry,
  raw: Readonly<Record<string, unknown>>,
): Promise<SearchIndex | null> {
  switch (cfg.main.search) {
    case 'fts5':
      return startFts5Process({ dir: dir(cfg.search.dir) })
    case 'fts5-inline':
      return createFts5SearchIndex({ dir: dir(cfg.search.dir) })
    case 'postgres':
      return (
        await importOptional(import('@haraka/postgres/search'), '@haraka/postgres', 'store.ini search = postgres')
      ).createPostgresSearchIndex({
        connectionString: cfg.search.url ?? postgresUrl(cfg, 'search'),
        schema: cfg.search.schema,
        ranking: cfg.search.ranking,
      })
    case 'none':
      return null
    default:
      return registered('search', cfg.main.search, drivers.searchIndex, raw)
  }
}

async function s3Blobs(cfg: StoreSettings): Promise<BlobStore> {
  const s3 = cfg.s3
  if (!s3.endpoint || !s3.bucket || !s3.access_key_id || !s3.secret_access_key)
    throw invalid('blob = s3 needs [s3] endpoint, bucket, access_key_id and secret_access_key')
  const { createS3BlobStore } = await import('haraka/blob-s3')
  return createS3BlobStore({
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    region: s3.region,
    accessKeyId: s3.access_key_id,
    secretAccessKey: s3.secret_access_key,
    ...(s3.session_token ? { sessionToken: s3.session_token } : {}),
    prefix: s3.prefix,
    forcePathStyle: s3.force_path_style,
    ...(s3.spool_dir ? { tmpDir: s3.spool_dir } : {}),
  })
}

/** `dav.ini` limits and default collection names for the groupware store, read once at start. */
async function groupwareSettings(ctx: ServiceContext) {
  const dav = (await ctx.config.load('dav.ini', schema(davConfigShape))).current().value
  return {
    limits: {
      maxResourceSize: dav.limits.max_resource_size,
      maxCollections: dav.limits.max_collections,
      maxObjectsPerCollection: dav.limits.max_objects_per_collection,
    },
    defaults: {
      calendarName: dav.calendar.default_name,
      addressBookName: dav.addressbook.default_name,
      timeZone: dav.calendar.default_timezone === '' ? null : dav.calendar.default_timezone,
    },
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest()

/** An operator (the admin token, or a session with the role) or a tenant admin; any other caller is refused. */
async function usageCaller(
  ctx: ServiceContext,
  request: Request,
  signal: Cancellable,
  client?: HttpClient,
): Promise<UsageCaller> {
  const token = ctx.services.find(adminTokenRef)
  const given = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1]
  if (token !== undefined && given !== undefined && timingSafeEqual(digest(given), digest(token)))
    return { operator: true, tenant: null }
  const web = ctx.services.find(webAuthServiceRef)
  if (!web) return Response.json({ type: 'no-web-auth', detail: 'list the auth service before store' }, { status: 503 })
  const verified = await web.verifyRequest(request, client, signal)
  if (!verified.ok) return verified.response
  const roles = verified.principal.roles ?? []
  return {
    operator: roles.includes('operator'),
    tenant: roles.includes('tenant-admin') ? verified.principal.tenant : null,
  }
}

const closeOf = (x: unknown) => (x as { close?: () => Promise<void> }).close?.()

/**
 * The built-in `store` service (08 §3). store.ini `[main]` picks the mail store (`sqlite`, `postgres`, `memory`), the
 * blob store (`fs`, `pack`, `s3`, `memory`), the search index (see `searchIndex`) and the change notifier
 * (`in-process`, `postgres`); any other name is looked up among the drivers plugins registered through
 * `storeDriversExtensionPoint`. Several nodes form a cluster on `postgres` + `s3` + `notifier = postgres`. It also
 * provides the groupware store (calendars and contacts) on the same driver and notifier. Relative dirs are under the
 * install root (the working directory in library mode). With `[processes] count > 0` the SQLite driver runs in store
 * processes this process starts. A worker of a supervisor (`shared`, smtp.ini nodes > 0) connects to the store
 * processes and the notifier hub its supervisor runs (`startSharedStore`) instead.
 */
export async function storeService(
  ctx: ServiceContext,
  drivers: StoreDriverRegistry = storeDriverRegistry(),
  shared = supervisedWorker(),
): Promise<HarakaService> {
  const cfg = (await ctx.config.load('store.ini', storeSchema)).current().value
  const raw = ((await ctx.config.raw('store.ini', 'ini')) ?? {}) as Readonly<Record<string, unknown>>
  if (!cfg.main.fsync && firstProcess())
    ctx.log.warn(
      'store.ini fsync = false: account files (store-sqlite), blob-fs and blob-pack are not synced; ' +
        'a power loss or kernel crash can lose mail already accepted (a process crash cannot)',
    )
  const base = ctx.root ?? process.cwd()
  const dir = (d: string) => path.resolve(base, d)
  const pageSize = cfg.limits.page_size
  const closers: (() => Promise<unknown> | undefined)[] = []
  let driver: MailStoreDriver
  let groupwareDriver: GroupwareDriver
  // a driver without a files half leaves files out: DAV, JMAP and the webmail then offer none
  let filesDriver: FilesDriver | undefined
  // the share index: sharing.sqlite beside the SQLite accounts, Postgres tables, else in this process
  let shareIndex: ShareIndexDriver | undefined
  // With processes.count === 0, store-sqlite runs the pack's segment fsyncs in its own commit rounds; with count > 0,
  // each store process owns its exclusive blob-pack shard (<pack.dir>/shard-<i>/) and syncs locally.
  let syncFile: ((file: string) => Promise<void>) | undefined
  let shardedBlobs: BlobStore | undefined
  try {
    switch (cfg.main.driver) {
      case 'memory':
        driver = createMemoryDriver({ pageSize })
        groupwareDriver = createMemoryGroupwareDriver()
        filesDriver = createMemoryFilesDriver()
        break
      case 'sqlite':
        shareIndex = createSqliteShareIndex(path.join(dir(cfg.sqlite.dir), '..', 'sharing.sqlite'))
        closers.push(() => shareIndex?.close())
        if (shared) {
          const client = createStoreClient({
            sockets: sharedPaths(cfg, base).stores(),
            capabilities: SQLITE_CAPABILITIES,
            blobs: cfg.main.blob === 'pack',
          })
          driver = client
          groupwareDriver = client.groupware
          filesDriver = (client as { files?: FilesDriver }).files
          shardedBlobs = client.blobs
          closers.push(() => client.close())
          break
        }
        if (cfg.processes.count === 0) {
          const sqlite = createSqliteDriver({
            dir: dir(cfg.sqlite.dir),
            fullfsync: cfg.sqlite.fullfsync,
            fsync: cfg.main.fsync,
            pageSize,
            groupCommitMs: cfg.limits.group_commit_window,
            log: (line) => ctx.log.info(line),
          })
          closers.push(() => sqlite.close())
          // every store is current before the server serves; a store restored at an old version also migrates on open
          await sqlite.migrate()
          driver = sqlite
          groupwareDriver = sqlite.groupware
          filesDriver = (sqlite as { files?: FilesDriver }).files
          syncFile = (file) => sqlite.syncFile(file)
          break
        }
        {
          const procs = await startStoreProcesses(storeProcessOptions(cfg, base))
          const client = procs.client()
          driver = client
          groupwareDriver = client.groupware
          filesDriver = (client as { files?: FilesDriver }).files
          shardedBlobs = client.blobs
          closers.push(async () => {
            await client.close()
            await procs.close()
          })
        }
        break
      case 'postgres': {
        const { createPostgresDriver } = await importOptional(
          import('@haraka/postgres/store'),
          '@haraka/postgres',
          'store.ini driver = postgres',
        )
        const pg = createPostgresDriver({
          connectionString: postgresUrl(cfg, 'driver'),
          schema: cfg.postgres.schema,
          pool: { max: cfg.postgres.pool_max },
          pageSize,
        })
        closers.push(() => pg.close())
        // every node migrates at start; the driver serialises them on an advisory lock
        await pg.migrate()
        driver = pg
        groupwareDriver = pg.groupware
        filesDriver = (pg as { files?: FilesDriver }).files
        shareIndex = pg.shareIndex
        break
      }
      default: {
        const custom = await registered('driver', cfg.main.driver, drivers.mailStore, raw)
        closers.push(() => custom.close())
        driver = custom
        const groupware = (custom as { groupware?: GroupwareDriver }).groupware
        if (groupware === undefined)
          ctx.log.warn(
            `store.ini driver ${cfg.main.driver} has no groupware driver: calendars and contacts stay in memory`,
          )
        groupwareDriver = groupware ?? createMemoryGroupwareDriver()
        filesDriver = (custom as { files?: FilesDriver }).files
      }
    }
    const blobs: BlobStore =
      cfg.main.blob === 'memory'
        ? createMemoryBlobStore()
        : cfg.main.blob === 'pack'
          ? (shardedBlobs ??
            (await createPackBlobStore({
              ...packOptions(cfg.pack, base),
              ...(syncFile ? { sync: syncFile } : {}),
              fsync: cfg.main.fsync,
            })))
          : cfg.main.blob === 'fs'
            ? await createFsBlobStore({ dir: dir(cfg.fs.dir), fsync: cfg.main.fsync })
            : cfg.main.blob === 's3'
              ? await s3Blobs(cfg)
              : await registered('blob', cfg.main.blob, drivers.blobStore, raw)
    closers.push(() => closeOf(blobs))
    const search = await searchIndex(cfg, dir, drivers, raw)
    if (search) closers.push(() => search.close())
    const notifier: Notifier =
      cfg.main.notifier === 'in-process'
        ? shared
          ? createIpcNotifier({ socketPath: sharedPaths(cfg, base).notifier() })
          : createInProcessNotifier()
        : cfg.main.notifier === 'postgres'
          ? (
              await importOptional(
                import('@haraka/postgres/store'),
                '@haraka/postgres',
                'store.ini notifier = postgres',
              )
            ).createPostgresNotifier({
              connectionString: postgresUrl(cfg, 'notifier'),
              channel: cfg.postgres.channel,
            })
          : await registered('notifier', cfg.main.notifier, drivers.notifier, raw)
    closers.push(() => notifier.close())
    const retention = await openRetention(ctx, { s3: cfg.s3, pageSize, fsync: cfg.main.fsync }, base)
    const specialUse = new Map(DEFAULT_MAILBOXES.map((m) => [m.name.toLowerCase(), m.specialUse]))
    const publishFailed = (account: string, err: unknown) =>
      ctx.log.warn(`change beacon of ${account}: ${(err as Error).message}`)
    const filesCfg = (await ctx.config.load('files.ini', schema(filesConfigShape))).current().value
    // the directory may be composed after the store: looked up per write
    const quotaOf = async (account: AccountId, signal?: Cancellable) =>
      (await ctx.services.find(directoryServiceRef)?.principalByAccount?.(account, signal))?.quota ?? null
    const mailBytes = async (account: AccountId, signal?: Cancellable) => {
      const mail = await service.open(account, signal)
      try {
        return (await mail.quota(signal))[0]?.resources.get('STORAGE')?.usage ?? 0
      } finally {
        await mail.close()
      }
    }
    const files =
      filesCfg.main.enabled && filesDriver
        ? createFilesService({
            driver: filesDriver,
            blobs,
            // files beacons carry their own account key on the shared notifier
            notifier,
            onPublishError: publishFailed,
            ensureAccount: (account, signal) => service.ensureAccount(account, signal),
            maxFileSize: filesCfg.limits.max_file_size,
            maxNodes: filesCfg.limits.max_nodes,
            trashKeep: filesCfg.trash.keep,
            // the one pool of mail and files: mail delivery itself ignores file bytes (`createStoreService` quota)
            pool: async (account, signal) => {
              const limit = (await quotaOf(account, signal))?.storage ?? null
              return { used: limit === null ? 0 : await mailBytes(account, signal), limit }
            },
            ...(retention ? { hold: retention.retention.hold } : {}),
          })
        : undefined
    const service = createStoreService({
      driver,
      blobs,
      notifier,
      ...(files ? { files } : {}),
      onPublishError: publishFailed,
      indexer: messageIndexer,
      maxMessageSize: cfg.main.max_message_size,
      pageSize,
      // the directory may be composed after the store: looked up per write
      quota: quotaOf,
      defaultMailboxes: cfg.defaults.mailboxes.map((name) => ({
        name,
        specialUse: specialUse.get(name.toLowerCase()) ?? [],
      })),
      ...(search === null
        ? {}
        : {
            search,
            onSearchError: (account: string, err: unknown) =>
              ctx.log.warn(`search index of ${account}: ${(err as Error).message}`),
          }),
      ...(retention ? { hold: retention.retention.hold } : {}),
      ...(shared && supervisorIndexes(cfg) ? { indexInBackground: false } : {}),
      ...(ctx.kernel
        .plans()
        .some(
          (p) =>
            p.entries.length > 0 &&
            (p.hook === 'message_appended' ||
              p.hook === 'flags_changed' ||
              p.hook === 'message_moved' ||
              p.hook === 'message_expunged' ||
              p.hook === 'mailbox_changed'),
        )
        ? {
            onEvent: (e: StoreEvent) =>
              (ctx.kernel as unknown as HookKernel<SuiteHooks>).observe(
                e.hook,
                e.event as never,
                ...(e.args as [never, never, never]),
              ),
          }
        : {}),
    })
    closers.push(() => service.close())
    const gwSettings = await groupwareSettings(ctx)
    const clock = ctx.services.get(clockServiceRef)
    const groupware = createGroupwareService({
      driver: groupwareDriver,
      // groupwareBeaconAccount keeps groupware beacons apart from mail's on a shared notifier
      notifier,
      onPublishError: publishFailed,
      ensureAccount: (account, signal) => service.ensureAccount(account, signal),
      // `haraka store verify` re-derives each index the way DAV and JMAP wrote it
      parse: (kind, bytes, name, window) =>
        kind === 'calendar'
          ? groupwareParser.parseObject('calendar', bytes, name, { window: window ?? indexWindow(clock.now()) })
          : groupwareParser.parseObject('addressbook', bytes, name, { window: indexWindow(clock.now()) }),
      // the pool's STORAGE limit less what mail and files use
      storageQuota: async (account, signal) => {
        const limit = (await quotaOf(account, signal))?.storage ?? null
        if (limit === null) return null
        const stored =
          files && filesDriver ? (await (await filesDriver.open(account, false, signal)).usage(signal)).bytes : 0
        return Math.max(0, limit - (await mailBytes(account, signal)) - stored)
      },
      ...gwSettings,
      ...(retention ? { hold: retention.retention.hold } : {}),
    })
    if (files) closers.push(() => files.close())
    if (filesCfg.main.enabled && !filesDriver)
      ctx.log.warn(`store.ini driver ${cfg.main.driver} has no files driver: files are not offered`)
    if (retention) {
      retention.retention.attach({ store: service, driver, groupware: groupwareDriver, ...(files ? { files } : {}) })
      closers.push(() => retention.retention.stop())
    }
    const sweepEvery = files ? filesCfg.trash.sweep_interval : 0
    const backupCfg = (await ctx.config.load('backup.ini', schema(backupConfigShape))).current().value.backup
    // a memory store, or library mode without an install root, has nothing to back up
    const backups =
      ctx.root && cfg.main.driver !== 'memory'
        ? backupMaintenance(ctx, {
            store: cfg,
            backup: backupCfg,
            root: base,
            kv: () => ctx.services.find(kvServiceRef),
          })
        : null
    const maintenance = createMaintenance({
      log: ctx.log.child({ scope: 'admin', origin: 'store' }),
      // a due job starts at the next tick
      tickMs: Math.min(
        60_000,
        ...[cfg.gc.interval, sweepEvery, backups?.backup.intervalMs ?? 0].filter((ms) => ms > 0),
      ),
      ...(ctx.services.find(metricsServiceRef) ? { metrics: ctx.services.get(metricsServiceRef) } : {}),
      kv: () => ctx.services.find(kvServiceRef),
      schedule: firstProcess(),
      gc: {
        intervalMs: cfg.gc.interval,
        run: async (dryRun, signal) => {
          const outcome = await service.gc(signal, { dryRun })
          // the directory's DMARC reports ride the same daily job
          const dmarc = dryRun ? undefined : ctx.services.find(dmarcServiceRef)
          await dmarc
            ?.purge()
            .catch((err: unknown) => ctx.log.warn(`DMARC report purge failed: ${(err as Error).message}`))
          await dmarc?.alerts
            .evaluateAll()
            .catch((err: unknown) => ctx.log.warn(`DMARC alert evaluation failed: ${(err as Error).message}`))
          return outcome
        },
        ...(backups ? { enter: backups.enter } : {}),
      },
      backup: backups?.backup ?? null,
      sweep: files ? { intervalMs: sweepEvery, run: (signal) => sweepFiles(files, signal) } : null,
    })
    closers.push(() => maintenance.stop())
    const authserv = await trustedAuthserv(ctx)
    const accountUsage = async (account: AccountId, signal: Cancellable): Promise<AccountUsage> => {
      const mail = await service.open(account, signal).catch((err: unknown) => {
        // an account the store has not created yet owns nothing
        if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
        throw err
      })
      const root = mail ? (await mail.quota(signal))[0] : undefined
      await mail?.close()
      const mailBytes = root?.resources.get('STORAGE')?.usage ?? 0
      const stored =
        files && filesDriver
          ? await (await filesDriver.open(account, false, signal)).usage(signal)
          : { bytes: 0, nodes: 0 }
      return {
        used: mailBytes + stored.bytes,
        limit: (await quotaOf(account, signal))?.storage ?? null,
        mail: { bytes: mailBytes, messages: root?.resources.get('MESSAGE')?.usage ?? 0 },
        files: stored,
        maxNodes: files ? filesCfg.limits.max_nodes || null : null,
      }
    }
    const sharing = createSharingService({
      store: service,
      groupware,
      ...(files ? { files } : {}),
      othersWrite: renamingForgedAuthResults(() => authserv.own()),
      // the directory may be composed after the store: looked up on every call
      principals: directoryPrincipals(() => ctx.services.find(directoryServiceRef)),
      notifier,
      driver: groupwareSharingDriver({
        groupware: groupwareDriver,
        index: shareIndex ?? createMemoryShareIndex(),
        defaults: { ...DEFAULT_GROUPWARE_DEFAULTS, ...gwSettings.defaults },
      }),
      config: {
        enabled: cfg.sharing.enabled,
        membershipTtl: cfg.sharing.membership_ttl,
        maxGrants: cfg.sharing.max_grants,
        usersMayShareWithAnyone: cfg.sharing.users_may_share_with_anyone,
        freebusy: cfg.sharing.freebusy,
      },
    })
    return {
      name: 'store',
      http: [
        {
          prefix: '/api/v1/store',
          auth: 'operator',
          handle: storeAdminRoutes({
            driver,
            service,
            sharing,
            maintenance,
            directory: () => ctx.services.find(directoryServiceRef),
          }),
        },
        {
          // tenant admins read their principals' usage: the mount verifies the caller itself
          prefix: '/api/v1/store/usage',
          auth: 'none',
          handle: storeUsageRoutes({
            directory: () => ctx.services.find(directoryServiceRef),
            caller: (request, signal, client) => usageCaller(ctx, request, signal, client),
            usage: (account, signal) => accountUsage(account, signal),
          }),
        },
        ...(retention ? [retention.mount] : []),
      ],
      provides: [
        { ref: storeServiceRef, impl: service },
        { ref: storeMaintenanceRef, impl: maintenance },
        { ref: groupwareServiceRef, impl: groupware },
        ...(files ? [{ ref: filesServiceRef, impl: files }] : []),
        { ref: sharingServiceRef, impl: sharing },
        { ref: sendRightsRef, impl: sharing },
      ],
      // a removal from a held account fails until the holds are read
      async start() {
        await retention?.retention.start()
        maintenance.start()
      },
      async drain() {
        for (const close of [...closers].reverse()) await close()
      },
      health: () => [{ name: 'store', ok: true, detail: `${cfg.main.driver}+${cfg.main.blob}` }],
    }
  } catch (err) {
    // a later driver refused its config: release the connections the earlier ones opened
    for (const close of [...closers].reverse()) await close()
    throw err
  }
}
