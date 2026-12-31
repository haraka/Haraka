// biome-ignore-all lint/suspicious/noExplicitAny: v3 server/plugin objects are untyped
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { authPolicyRef, directoryServiceRef, saslServiceRef } from '#sasl'
import type HarakaNotes from '@haraka/notes'
import { type ConfigLoader, createConfigLoader, type LibraryConfig, schema } from '@haraka/config/schema'
import type { BlobStore } from '#core/blob'
import {
  type AnyPluginDefinition,
  type CertStore,
  certStoresExtensionPoint,
  clockServiceRef,
  createKernel,
  createLogger,
  dnsServiceRef,
  type DomainTable,
  domainTableRef,
  HarakaError,
  type HookInfo,
  importOptional,
  jsonSink,
  type Kernel,
  type KernelPlugin,
  type ListenerInfo,
  type ListenerName,
  type Logger,
  type LogSink,
  loadPlugins,
  logfmtSink,
  type MaybePromise,
  metricsServiceRef,
  parsePluginsFile,
  type QueueId,
  resolveScope,
  scopeProblem,
  ServiceRegistry,
  type ServerInfo,
  createNotes,
  textSink,
  type TlsCredentials,
  type TransactionId,
} from '#core'
import { addressList } from '#core/public-net'
import {
  domains as legacyDomains,
  logger as legacyLogger,
  outbound as legacyOutbound,
  registry as legacyRegistry,
  renameV3Plugins,
  v3Fallbacks,
} from '#v3'
import { createFsQueueStore, hintQueue, type QueueAdminOp, type QueueStore, queueStoreRef } from '#queue'
import {
  auth as authExtension,
  chunking,
  createExtensionRegistry,
  dsn,
  eightBitMime,
  enhancedStatusCodes,
  pipelining,
  size,
  smtpUtf8,
  starttls,
} from '@haraka/smtp'
import { createWireDriver, offersPqKeyExchange, type RunningListener, workerReusePort } from '#wire'
import { type AdminCore, adminCoreRoutes, adminMount, PROBES } from './admin.ts'
import { ensureAdminToken } from './admin-token.ts'
import { describeUnknown, readFiles, unknownKeys, v3Summary } from './config-check.ts'
import { importInstalled } from './installed.ts'
import { layeredCertStore } from './cert-stores.ts'
import { ocspStapler } from './ocsp.ts'
import { resolveHarakaImports } from './plugin-imports.ts'
import {
  connectionSchema,
  httpSchema,
  logSchema,
  type QueueConfig,
  queueSchema,
  readAuthPolicy,
  readListeners,
  workerCount,
  readMe,
  httpEnabled,
  readServices,
  readSmtpConfig,
  serviceListenerSchema,
  tlsSchema,
} from './config.ts'
import { systemResolver } from './dns.ts'
import { redisConfigSchema } from '#redis'
import { createRedisService, redisServiceRef } from './redis/service.ts'
import type { PackageExtension } from './extension.ts'
import { RENAMED_SERVICES, SUITE_HINT, SUITE_SERVICES } from './suite-names.ts'
import { createHookTable } from './hook-table.ts'
import type { HarakaHooks } from './hooks.ts'
import { proxyTrust } from './client-address.ts'
import { matchMount, type RunningHttp, startHttp } from './http.ts'
import { staticSiteMounts } from './static-site.ts'
import { localDomainOf, ownHosts } from './own-hosts.ts'
import { injectConnection } from './inject.ts'
import { bundledPlugins } from '#plugin-bundled'
import { hostListLookup } from './domains.ts'
import { queueSender, sendTransEmail } from './legacy/outbound.ts'
import { isLegacyAuth, type LegacyAuthPlugin } from './legacy/auth.ts'
import { bindLegacy, legacyPluginDefinition, loadLegacyPlugin } from './legacy/plugins.ts'
import { backupContributorsExtensionPoint, backupContributorsRef, createBackupContributors } from './backup/types.ts'
import { registerCoreBackup } from './backup/contributors.ts'
import { Registry, subscribeMetrics } from './metrics.ts'
import { configSettled, followConfig, onConfigSwap, pluginConfig } from './plugin-config.ts'
import { skipExpanders } from './smtp/expansion.ts'
import { defaultEnqueue } from './queue-default.ts'
import {
  adminRoutesExtensionPoint,
  adminTokenRef,
  type AdminRoute,
  httpDispatchRef,
  plainHttpRef,
  operatorAuthRef,
  type CreateServerOptions,
  type Explanation,
  type HealthReport,
  type InjectedConnection,
  type Server,
} from './server.ts'
import {
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_CONNECTIONS_PER_IP,
  type HarakaService,
  type HttpClient,
  type HttpMount,
  type ListenSpec,
  type ServiceContext,
  type ServiceFactory,
  type TcpMount,
} from './service.ts'
import { BodyBudget } from './smtp/body.ts'
import { createSmtpHandler } from './smtp/handler.ts'
import { clusterShaping } from './shaping-backend.ts'
import {
  createQueueAdminBridge,
  createWorkerMetricsBridge,
  firstProcess,
  listenForQueueHints,
  type QueueAdminBridge,
  supervisedWorker,
} from './supervisor.ts'
import { dkimSignConfigShape, dkimSignPlugin, egressAdminRef, ipcShapingBackend, outboundService } from '#outbound'
import { footerPlugin } from './footer/index.ts'
import { authResultsConfigShape, ownAuthservId } from './mailauth/authserv.ts'
import { submissionFilter } from './smtp/submission-filter.ts'
import { submissionFilterRef } from '#core/submission'
import { rspamdCheck } from '#rspamd'
import { clamavCheck } from '#clamav'
import { externalPlugins } from '#external'
import { type DeliveryRules, type ExplainRecord, postmasterAddress, type SmtpRuntime } from './smtp/session.ts'
import type { SmtpSession } from './smtp/state.ts'

interface Running {
  readonly mount: TcpMount
  readonly listener: RunningListener
}

/** log.ini's sink; `timestamps` prefixes text lines with the ISO time (json and logfmt records carry `time`). */
export function sinkFor(
  format: 'text' | 'json' | 'logfmt',
  write: (line: string) => void,
  timestamps = false,
): LogSink {
  if (format === 'json') return jsonSink(write)
  if (format === 'logfmt') return logfmtSink(write)
  return textSink(timestamps ? (line) => write(`${new Date().toISOString()} ${line}`) : write)
}

/** Reads `<file>`'s text in daemon or library mode: a library object may be the text, a list of lines, or absent. */
async function rawText(loader: ConfigLoader, file: string): Promise<string> {
  const raw = ((await loader.raw(file, 'binary')) as unknown) ?? ''
  if (Array.isArray(raw)) return raw.join('\n')
  return Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
}

const digest = (s: string) => createHash('sha256').update(s).digest()
const sameSecret = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected))
/** Decisions and changes `explain_keep` allows per kept transaction on average; a message to a few recipients has a dozen. */
const EXPLAIN_ENTRIES_PER_TRANSACTION = 50

/** The SQLite and Postgres queues do not read the file queue: mail still in it waits until the file queue runs again. */
async function warnLeftInFileQueue(store: string, dir: string, log: Logger): Promise<void> {
  const files = (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((f) => !f.startsWith('.'))
  if (files.length === 0) return
  log.warn(
    `queue.ini store = ${store}: the file queue ${dir} is not empty (${files.length} entries) and its mail is not ` +
      'delivered; run with store = fs until it is empty to send it',
  )
}

/** queue.ini `[bodies] store = s3`: the bodies of the Postgres queue in a bucket every host reads. */
async function s3Bodies(c: QueueConfig['bodies']): Promise<BlobStore> {
  if (!c.endpoint || !c.bucket || !c.access_key_id || !c.secret_access_key)
    throw new HarakaError(
      'CONFIG_INVALID',
      'queue.ini [bodies] store = s3 needs endpoint, bucket, access_key_id and secret_access_key',
    )
  const { createS3BlobStore } = await import('#blob-s3')
  return createS3BlobStore({
    endpoint: c.endpoint,
    bucket: c.bucket,
    region: c.region,
    prefix: c.prefix,
    accessKeyId: c.access_key_id,
    secretAccessKey: c.secret_access_key,
    forcePathStyle: c.path_style,
  })
}

/**
 * Library mode and the daemon's core (00 §3.2.11): the same server the `haraka` CLI runs. Boot order: config, log,
 * services, plugins (setup, then the kernel), service factories in `config/services` order, then `listen()`.
 */
export async function createServer(options: CreateServerOptions): Promise<Server> {
  const teardown: (() => unknown)[] = []
  try {
    return await bootServer(options, teardown)
  } catch (err) {
    // a failed boot must not leave the queue, watchers or plugin resources running (or writing into the root)
    await release(teardown)
    throw err
  }
}

/** Runs the steps in reverse order of registration. */
async function release(teardown: (() => unknown)[]): Promise<void> {
  for (const step of teardown.reverse()) await step()
}

/** `teardown` gets one step for each resource as boot opens it; `close()` and a failed boot both release them. */
async function bootServer(options: CreateServerOptions, teardown: (() => unknown)[]): Promise<Server> {
  const dirMode = 'dir' in options.config
  const configDir = dirMode ? path.resolve((options.config as { dir: string }).dir) : null
  const root = configDir === null ? null : path.basename(configDir) === 'config' ? path.dirname(configDir) : configDir
  const worker = Number(process.env.HARAKA_WORKER ?? 0)
  const scope = `worker:${worker}` as const

  // --- logging: config log.ini unless the embedder brings sinks
  const bootLog = createLogger(
    { sinks: options.log?.sinks ?? [textSink((l) => process.stdout.write(`${l}\n`))], level: 'info' },
    { scope: 'boot' },
  )
  const loader = createConfigLoader(
    configDir === null
      ? { kind: 'objects', objects: options.config as Readonly<Record<string, unknown>>, env: options.env ?? false }
      : { kind: 'directory', dir: configDir, watch: (options.config as { watch?: boolean }).watch ?? false },
    bootLog,
  )
  teardown.push(() => loader.close())
  const logCfg = (await loader.load('log.ini', logSchema)).current().value.main
  const sinks = options.log?.sinks ?? [sinkFor(logCfg.format, (l) => process.stdout.write(`${l}\n`), logCfg.timestamps)]
  const level = options.log?.level ?? logCfg.level
  const log = createLogger({ sinks, level }, { scope })
  const boot = log.child({ scope: 'boot', origin: 'haraka' })
  // v3 plugins log through the v3 logger; route its lines to the same place at the same level
  legacyLogger.set_loglevel(level.toUpperCase())
  legacyLogger.set_format(logCfg.format === 'text' ? 'DEFAULT' : logCfg.format.toUpperCase())
  const embedded = options.log?.sinks
  if (embedded) {
    legacyLogger.sink = (line) => {
      for (const s of embedded) s.write({ time: Date.now(), level: 'info', msg: line, scope: 'boot' })
    }
  }

  const smtpCfg = await readSmtpConfig(loader)
  const connectionCfg = (await loader.load('connection.ini', connectionSchema)).current().value
  const httpConfig = await loader.load('http.ini', httpSchema)
  const httpCfg = httpConfig.current().value
  const me = await readMe(loader)
  const authResults = await loader.load('auth_results.ini', schema(authResultsConfigShape))
  const postmaster = smtpCfg.main.postmaster === null ? null : postmasterAddress(smtpCfg.main.postmaster)
  const listenerConfigs = await readListeners(loader)
  const serviceNames = await readServices(loader, root !== null)
  const httpOn = await httpEnabled(loader, httpCfg.main.enabled, root !== null)

  // --- services
  const registry = new ServiceRegistry()
  const metrics = new Registry()
  teardown.push(
    subscribeMetrics(metrics, {
      queue: () => registry.find(queueStoreRef)?.stats() ?? null,
      certificates: () => certStore.list(),
    }),
  )
  const injected = new Set((options.services ?? []).map((p) => p.ref.id))
  for (const p of options.services ?? []) registry.provide(p.ref, p.impl)
  if (!injected.has(metricsServiceRef.id)) registry.provide(metricsServiceRef, metrics)
  if (!injected.has(dnsServiceRef.id)) registry.provide(dnsServiceRef, systemResolver())
  if (!injected.has(clockServiceRef.id))
    registry.provide(clockServiceRef, { now: Date.now, monotonic: () => performance.now() })
  if (!injected.has(redisServiceRef.id)) {
    const redis = createRedisService(await loader.load('redis.ini', redisConfigSchema), log.child({ origin: 'redis' }))
    registry.provide(redisServiceRef, redis.client)
    teardown.push(() => redis.close())
  }
  if (!injected.has(authPolicyRef.id)) registry.provide(authPolicyRef, await readAuthPolicy(loader))
  const redirectOn = httpOn && (httpCfg.redirect.enabled ?? (httpCfg.static.root !== '' && httpCfg.main.tls))
  if (redirectOn) registry.provide(plainHttpRef, { port: httpCfg.redirect.port })
  // every worker may lease every item of the SQLite queue and is told of new ready mail: a site's limits can go to a
  // few workers (the file queue gives each worker its own items, and the Postgres queue tells no other worker)
  let sharedQueue = false
  if (!injected.has(queueStoreRef.id)) {
    const queueCfg = (await loader.load('queue.ini', queueSchema)).current().value
    const main = queueCfg.main
    if (!main.fsync && options.queue === undefined && firstProcess())
      boot.warn(
        'queue.ini fsync = false: queued mail is not synced before 250; ' +
          'a power loss or kernel crash can lose mail already accepted (a process crash cannot)',
      )
    const workers = workerCount(smtpCfg.main.nodes)
    const single = workers === 0
    // daemon mode keeps v3's <root>/queue; library mode queues only when given a store or a queue.ini dir
    const dir = main.dir ?? (root === null ? null : 'queue')
    const base = root ?? process.cwd()
    let queue = options.queue
    if (queue === undefined && main.store !== 'fs' && dir !== null && firstProcess())
      await warnLeftInFileQueue(main.store, path.resolve(base, dir), boot)
    if (queue === undefined && main.store === 'sqlite') {
      const { createSqliteQueueStore } = await import('#queue-sqlite')
      const store: QueueStore = createSqliteQueueStore({
        dir: path.resolve(base, queueCfg.sqlite.dir),
        log,
        fsync: main.fsync,
        // each worker learns of new mail and retries in its own process only, and its scheduler stops looking at a
        // destination it found empty: the others are told through the supervisor
        ...(supervisedWorker() && {
          notify: (id: number) =>
            void hintQueue(store, id).catch((err: Error) => boot.warn(`queue hint failed: ${err.message}`)),
        }),
      })
      queue = store
      sharedQueue = true
    } else if (queue === undefined && main.store === 'postgres') {
      const pgCfg = queueCfg.postgres
      if (!pgCfg.url) throw new HarakaError('CONFIG_INVALID', 'queue.ini store = postgres needs [postgres] url')
      const { createPostgresQueueStore } = await importOptional(
        import('@haraka/postgres'),
        '@haraka/postgres',
        'queue.ini store = postgres',
      )
      const bodies = queueCfg.bodies
      queue = createPostgresQueueStore({
        url: pgCfg.url,
        schema: pgCfg.schema,
        pool: { max: pgCfg.pool },
        shared: pgCfg.shared,
        ...(bodies.store === 's3'
          ? { blobs: await s3Bodies(bodies), sharedBodies: true }
          : { dir: path.resolve(base, bodies.dir), sharedBodies: bodies.shared }),
        log,
        fsync: main.fsync,
      })
    } else if (queue === undefined && dir !== null) {
      const partitioned = !single && worker > 0
      let admin: QueueAdminBridge | undefined
      const store = createFsQueueStore({
        dir: path.resolve(base, dir),
        log,
        fsync: main.fsync,
        // one process (nodes=0) owns the directory: leases stay in memory, no watcher
        ...(single ? { exclusive: true, watch: false } : {}),
        // each worker of a supervisor leases its own share of the items, and alone knows those leases: an admin change
        // of another share goes to its worker through the supervisor
        ...(partitioned
          ? {
              partition: { index: worker - 1, count: workers },
              admin: (n: number, op: QueueAdminOp, args: readonly unknown[]) =>
                (admin as QueueAdminBridge).ask(n, op, args),
            }
          : {}),
      })
      if (partitioned) {
        admin = createQueueAdminBridge((op, args) => store.applyAdmin(op, args), workers)
        teardown.push(() => admin?.close())
      }
      queue = store
    }
    if (queue) registry.provide(queueStoreRef, queue)
  }
  // hintQueue in any worker reaches this one through the supervisor
  if (supervisedWorker())
    teardown.push(
      listenForQueueHints(
        (target) => registry.find(queueStoreRef)?.hint?.(target),
        (err) => boot.warn(`queue hint failed: ${err.message}`),
      ),
    )
  teardown.push(() => registry.find(queueStoreRef)?.close())
  const adminRoutes: AdminRoute[] = []
  registry.publish('haraka', adminRoutesExtensionPoint, { add: (route) => void adminRoutes.push(route) })
  registry.publish('haraka', certStoresExtensionPoint, { add: (store) => void certStores.push(store) })
  const backups = createBackupContributors()
  registry.publish('haraka', backupContributorsExtensionPoint, backups)
  registry.provide(backupContributorsRef, backups)
  registerCoreBackup(backups)
  const extensions = options.extensions ?? []
  const extensionServices = Object.assign({}, ...extensions.map((e) => e.boot?.(registry) ?? {})) as Record<
    string,
    ServiceFactory
  >

  // --- plugins
  if (root !== null) {
    process.env.HARAKA ??= root
    process.env.HARAKA_TEST_ROOT ??= root
  }
  const server: ServerInfo = {
    name: me,
    notes: createNotes('server', legacyRegistry.server.notes as HarakaNotes),
    listeners: [],
    worker,
  }
  const legacyServer = legacyRegistry.server as Record<string, any>
  // v3 sets server.cluster only in cluster mode; v4 plugin processes are always workers, never the primary. A v3 worker
  // reported to plugins in the primary (process_title's counters); v4's supervisor runs no plugins, so nothing listens
  // and `send` drops the message
  legacyServer.cluster =
    worker === 0 ? undefined : { isPrimary: false, isMaster: false, worker: { id: worker, send: () => true } }
  legacyLogger.add_log_methods(legacyServer, 'server')
  bindLegacy(server, { connection: legacyServer as never })
  const sessionOf = new WeakMap<object, SmtpSession>()
  const table = createHookTable(
    (txn) => sessionOf.get(txn) as never,
    Object.assign({}, ...extensions.map((e) => e.hooks ?? {})),
  )
  const pluginsText = await rawText(loader, 'plugins')
  // v3 kept the XCLIENT peers in config/xclient.hosts (xclient plugin); the session's built-in XCLIENT honours both
  const v3XclientHosts = ((await loader.raw('xclient.hosts', 'list')) ?? []) as readonly string[]
  const xclientHosts = [...smtpCfg.xclient.hosts, ...v3XclientHosts]
  const xclient = xclientHosts.length === 0 ? null : addressList(xclientHosts)
  const configOf = pluginConfig(loader, {
    ...(configDir === null && { library: options.config as LibraryConfig }),
    log: boot,
  })
  const pluginRoot = root ?? process.cwd()
  // the embedder's plugins and the install's own plugins/<name> files and packages: v3's renamed names never shadow them
  const ownPlugin = (name: string) =>
    (options.plugins ?? []).some((d) => d.name === name) ||
    ['.ts', '.mjs', '.js', '/package.json'].some((ext) =>
      fs.existsSync(path.join(pluginRoot, 'plugins', `${name}${ext}`)),
    )
  let legacyAuth: LegacyAuthPlugin | null = null
  // a v3 register_hook made before the kernel exists is in its first plans
  let replan: () => void = () => undefined
  const file = renameV3Plugins(parsePluginsFile(pluginsText), (text) => boot.notice(text), ownPlugin)
  resolveHarakaImports()
  const builtins = await builtinPlugins(configDir, new Set(file.bindings.map((b) => b.plugin)), extensions)
  const loaded = await loadPlugins({
    file,
    root: pluginRoot,
    byValue: options.plugins ?? [],
    // built-in native plugins load only when config/plugins names them; the install's own file or npm package wins
    builtins,
    ...v3Fallbacks,
    config: (def, binding) => configOf(def, binding),
    legacy: async (_source, binding) => {
      const plugin = loadLegacyPlugin(binding.plugin, smtpCfg.main.plugin_timeout / 1000)
      if (legacyAuth === null && isLegacyAuth(plugin)) legacyAuth = plugin
      return legacyPluginDefinition(plugin as never, table, binding, () => replan()) as AnyPluginDefinition
    },
  })
  // v3's `dkim` (haraka-plugin-dkim) signed with dkim.ini [sign] and haraka-plugin-arc sealed relayed mail; v4's built-in
  // dkim and arc verify, and these sign and seal beside them
  const dkimCheck = builtins.find((d) => d.name === 'dkim')
  const arcCheck = builtins.find((d) => d.name === 'arc')
  const plugins: KernelPlugin[] = []
  for (const p of loaded.plugins) {
    plugins.push(p)
    let companion: AnyPluginDefinition | undefined
    if (dkimCheck !== undefined && p.definition === dkimCheck) {
      companion = (await import('#mailauth')).dkimV3SignPlugin(configDir ?? 'config') as AnyPluginDefinition
    } else if (arcCheck !== undefined && p.definition === arcCheck) {
      const dkimSign = await loader.load('dkim_sign.ini', schema(dkimSignConfigShape))
      companion = (await import('#mailauth')).arcRelaySealPlugin({
        configDir: configDir ?? 'config',
        keysDir: () => dkimSign.current().value.main.keys_dir,
      }) as AnyPluginDefinition
    }
    if (companion)
      plugins.push({ binding: p.binding, definition: companion, ...(await configOf(companion, p.binding)) })
  }
  for (const { binding, definition } of plugins) {
    const problem = scopeProblem(binding, definition, table as Readonly<Record<string, HookInfo<unknown>>>)
    if (problem !== null) throw new HarakaError('PLUGINS_FILE_INVALID', problem)
  }
  const drain = new AbortController()
  teardown.push(
    () => legacyOutbound.useSender(null),
    () => drain.abort(),
  )
  await setupPlugins(plugins, registry, boot, drain.signal, teardown, loader)
  const kernel: Kernel<HarakaHooks> = createKernel<HarakaHooks>({
    hooks: table,
    plugins: skipExpanders(plugins),
    services: registry,
    log,
    deadlineMs: smtpCfg.main.plugin_timeout,
    signal: drain.signal,
    listeners: listenerConfigs.map((l) => l.name),
  })
  replan = () => kernel.replan()
  const init = await kernel.lifecycle(
    worker === 0 && process.env.HARAKA_WORKER === undefined ? 'init_master' : 'init_child',
    server,
  )
  if (init.failure) throw init.failure
  boot.info(`loaded ${loaded.plugins.length} plugins: ${loaded.plugins.map((p) => p.binding.plugin).join(', ')}`)

  // --- TLS certificates (tls.ini)
  const tlsCfg = (await loader.load('tls.ini', tlsSchema)).current().value.main
  const readPem = (name: string) => {
    if (name.startsWith('-----BEGIN')) return Buffer.from(name)
    if (configDir === null) return null
    const p = path.resolve(configDir, name)
    return fs.existsSync(p) ? fs.readFileSync(p) : null
  }
  const key = readPem(tlsCfg.key)
  const cert = readPem(tlsCfg.cert)
  // a certificate that does not parse never expires as far as the metrics say: the handshake fails on it and logs why
  const notAfter = (pem: string | Uint8Array): number => {
    try {
      return Date.parse(new X509Certificate(pem).validTo)
    } catch {
      return Number.MAX_SAFE_INTEGER
    }
  }
  const creds: TlsCredentials | null = key && cert ? { key, cert, names: [me], notAfter: notAfter(cert) } : null
  const certStores: CertStore[] = []
  const certStore = layeredCertStore(certStores, creds)
  const ocsp = tlsCfg.ocsp_stapling ? ocspStapler({ log: log.child({ scope, origin: 'ocsp' }) }) : null
  if (!offersPqKeyExchange() && firstProcess())
    boot.warn(`OpenSSL ${process.versions.openssl} has no ML-KEM: TLS runs without post-quantum key exchange`)

  // --- the domain table: directory when installed, else config/host_list and smtp.ini host_list
  const hostListed = await hostListLookup(
    loader,
    smtpCfg.main.host_list,
    log.child({ scope: 'config', origin: 'haraka' }),
  )
  const domainTable: DomainTable = {
    async kind(domain, signal) {
      const dir = registry.find(directoryServiceRef)
      if (dir === undefined) return hostListed.listed(domain) ? 'local' : null
      const info = await dir.domain(domain, signal)
      if (info === null) return null
      return info.kind === 'relay' ? 'relay' : 'local'
    },
    async first(signal) {
      const dir = registry.find(directoryServiceRef)
      if (dir === undefined) return hostListed.first()
      return (await dir.firstDomain?.(signal)) ?? null
    },
  }
  registry.provide(domainTableRef, domainTable)
  legacyDomains.useHostList(hostListed.listed)
  teardown.push(() => legacyDomains.useHostList(null))
  const rules: DeliveryRules = {
    domain: (domain, signal) => domainTable.kind(domain, signal),
    firstDomain: (signal) => domainTable.first(signal),
    async exists(address, signal) {
      const dir = registry.find(directoryServiceRef)
      if (dir === undefined) return true
      return (await dir.resolveAddress(address, signal)).type !== 'unknown'
    },
    // a library caller that passes its own queue consumes it
    localDelivery: serviceNames.includes('deliver') || options.queue !== undefined,
    get enqueue() {
      const q = registry.find(queueStoreRef)
      return q === undefined ? null : defaultEnqueue(q, rules)
    },
  }

  // v3 plugins calling outbound.send_email reach the v4 queue
  const queueStore = registry.find(queueStoreRef)
  const transEmail = sendTransEmail(kernel)
  if (queueStore) legacyOutbound.useSender(queueSender(queueStore, rules, transEmail))

  // --- SRS (deliver.ini [srs]): the secret the delivery step rewrites forwarded senders with
  const deliverIni = ((await loader.raw('deliver.ini', 'ini')) ?? {}) as { srs?: { secret?: unknown } }
  const srsSecret = deliverIni.srs?.secret
  const srs = typeof srsSecret === 'string' && srsSecret !== '' ? { secret: srsSecret, domain: me.toLowerCase() } : null

  // --- explain
  // a transaction keeps an entry per recipient: counting transactions alone lets a RCPT flood hold gigabytes
  const explained = new Map<string, { record: ExplainRecord; entries: number }>()
  let explainedEntries = 0
  const recordExplain = (id: string, record: ExplainRecord) => {
    const entries = record.decisions.length + record.changes.length
    explained.set(id, { record, entries })
    explainedEntries += entries
    const keep = smtpCfg.main.explain_keep
    while (explained.size > keep || explainedEntries > keep * EXPLAIN_ENTRIES_PER_TRANSACTION) {
      const [oldest, kept] = explained.entries().next().value as [string, { entries: number }]
      explained.delete(oldest)
      explainedEntries -= kept.entries
    }
  }

  // --- service composition (config/services order)
  const services: HarakaService[] = []
  const isLocalDomain = async (host: string) => (await domainTable.kind(host)) === 'local'
  const ctx: ServiceContext = {
    config: loader,
    me,
    root,
    certificate: creds !== null,
    certStore,
    ownHost: ownHosts({
      me,
      mountHosts: () => mounts().flatMap((m) => m.hosts ?? []),
      certStore,
      localDomain: isLocalDomain,
    }),
    localDomainOf: localDomainOf(isLocalDomain),
    log,
    services: registry,
    kernel,
    signal: drain.signal,
  }
  let smtpDrivers = 0
  const own = {
    smtp: smtpService,
    // dkim_sign.ini keys_dir is relative to the config directory, as for dkim_sign
    // the IPC backend listens on the process channel, so it is made only when outbound is one of the services
    outbound: async (c) => {
      // a supervised worker reaches the supervisor's coordinator; one process runs the configured one itself
      const supervised = supervisedWorker() && typeof process.send === 'function'
      const cluster = supervised ? null : await clusterShaping(c.config, boot)
      if (cluster)
        teardown.push(async () => {
          cluster.close()
          await cluster.ended
        })
      return outboundService({
        ...(configDir !== null && { configDir }),
        beforeQueue: transEmail,
        ...(supervised && {
          shaping: {
            backend: ipcShapingBackend(),
            workers: Number(process.env.HARAKA_WORKERS) || 1,
            worker: Number(process.env.HARAKA_WORKER) || 1,
            sharedQueue,
          },
        }),
        ...(cluster && { shaping: { backend: cluster, workers: 1 } }),
      })(c)
    },
    suppression: async (c) => (await import('#suppression')).suppressionService(c),
    otel: async (c) =>
      (await importOptional(import('@haraka/otel'), '@haraka/otel', 'config/services otel')).service(c),
  } satisfies Record<BuiltinService, ServiceFactory>
  const builtin: Record<string, ServiceFactory> = { ...own, ...extensionServices }
  try {
    for (const name of serviceNames) {
      const service = await (builtin[name] ?? (await resolveFactory(name, root, Object.keys(builtin))))(ctx)
      for (const p of service.provides ?? []) registry.provide(p.ref, p.impl, service.name)
      certStores.push(...(service.certStores ?? []))
      services.push(service)
    }
  } catch (err) {
    for (const service of services.toReversed()) await service.drain?.(0)
    throw err
  }
  // one warning per file and key: the workers of a supervisor read the same files
  if (configDir !== null && firstProcess()) {
    const read = await readFiles({ services: serviceNames, plugins: plugins.map((p) => p.definition) }, root)
    const found = unknownKeys(configDir, read)
    for (const unknown of found) if (unknown.v3 === undefined) boot.warn(describeUnknown(unknown, ', ignored'))
    for (const line of v3Summary(found)) boot.info(line)
  }

  function smtpService(): HarakaService {
    const bodies = new BodyBudget(smtpCfg.main.max_message_memory)
    const spool = {
      after: connectionCfg.main.spool_after,
      dir: path.resolve(root ?? process.cwd(), connectionCfg.main.spool_dir ?? os.tmpdir()),
    }
    const tcp: TcpMount[] = listenerConfigs.map((l) => {
      const tlsMode = l.tls === 'starttls' && creds === null ? 'none' : l.tls
      if (l.tls === 'starttls' && creds === null)
        boot.warn(`listener ${l.name}: no certificate in tls.ini, STARTTLS off`)
      if (l.tls === 'implicit' && creds === null)
        throw new HarakaError('CONFIG_INVALID', `listener ${l.name}: implicit TLS needs tls.ini key and cert`)
      const info: ListenerInfo = {
        name: l.name,
        protocol: 'smtp',
        host: l.host,
        port: l.port,
        implicitTls: tlsMode === 'implicit',
      }
      const extensions = createExtensionRegistry([
        pipelining,
        size(smtpCfg.main.max_message_bytes),
        eightBitMime,
        smtpUtf8,
        ...(tlsMode === 'starttls' ? [starttls] : []),
        enhancedStatusCodes,
        chunking,
        dsn,
      ])
      const sasl = () => registry.find(saslServiceRef) ?? null
      if (l.auth !== 'none') {
        extensions.register(
          authExtension((session) => {
            const s = sasl()
            if (s === null) return []
            return s.mechanisms({
              protocol: 'smtp',
              remoteIp: session.remote.ip,
              tls: session.tls,
              service: 'smtp',
              host: me,
            })
          }),
        )
      }
      const rt: SmtpRuntime = {
        listener: info,
        scope: resolveScope({ listener: info.name }),
        kernel,
        services: registry,
        settings: {
          me,
          auth: l.auth,
          xclient,
          maxMessageBytes: smtpCfg.main.max_message_bytes,
          maxReceived: smtpCfg.main.max_received,
          addReceived: smtpCfg.headers.add_received,
          cleanAuthResults: smtpCfg.headers.clean_auth_results,
          authservId: () => ownAuthservId(authResults.current().value, me),
          banner: smtpCfg.main.banner,
          bannerUuidChars: connectionCfg.uuid.banner_chars,
          heloText: connectionCfg.message.helo,
          closeText: connectionCfg.message.close,
          rcptTargets: connectionCfg.max.rcpt_targets,
          senderCheck: l.sender_check ?? l.auth === 'required',
          postmaster,
          postel: smtpCfg.main.postel,
        },
        extensions,
        rules,
        get sasl() {
          return sasl()
        },
        legacyAuth,
        legacyServer,
        sessionOf,
        explained: recordExplain,
        srs,
        bodies,
        spool,
      }
      const handler = createSmtpHandler(
        rt,
        {
          mode: 'smtp',
          extensions,
          maxCommandLine: connectionCfg.max.line_length,
          maxDataLine: connectionCfg.max.data_line_length,
          maxMessageBytes: smtpCfg.main.max_message_bytes,
          maxErrors: smtpCfg.main.max_errors,
          limits: smtpCfg.main.max_recipients > 0 ? { RCPTMAX: smtpCfg.main.max_recipients } : {},
          bareLineEndings: smtpCfg.main.bare_lf,
          acceptInvalidHello: smtpCfg.main.invalid_helo === 'accept',
          earlyTalkerDelayMs: smtpCfg.main.early_talker_delay,
        },
        { open: () => void smtpDrivers++, close: () => void smtpDrivers-- },
      )
      const listen: ListenSpec = {
        host: l.host,
        port: l.port,
        protocol: 'smtp',
        tls: tlsMode,
        ...(l.proxy ? { proxyTrusted: l.proxy_trusted } : {}),
        idleMs: smtpCfg.main.idle_timeout,
        maxConnections: l.max_connections,
        maxConnectionsPerIp: l.max_connections_per_ip,
      }
      return { listener: l.name, listen, handler }
    })
    const filter = submissionFilter({
      kernel,
      sessionOf,
      me,
      maxBytes: smtpCfg.main.max_message_bytes,
      spool,
      bodies,
      legacyServer,
      log: log.child({ origin: 'smtp' }),
    })
    return {
      name: 'smtp',
      tcp,
      provides: [{ ref: submissionFilterRef, impl: filter }],
      health: () => [{ name: 'smtp', ok: true, detail: `${smtpDrivers} sessions` }],
    }
  }

  // --- HTTP: admin API core + every service's mounts
  const metricsBridge =
    supervisedWorker() && typeof process.send === 'function' ? createWorkerMetricsBridge(metrics) : null
  if (metricsBridge) teardown.push(() => metricsBridge.close())
  // who made each operator request, for the audit line: the token, or the operator's web sign-in
  const actors = new WeakMap<Request, string>()
  const adminLog = log.child({ scope: 'admin', origin: 'admin' })
  const actions = metrics.counter('admin_actions_total', 'Operator changes through the admin API', ['action'])
  const actionItems = metrics.counter('admin_action_items_total', 'Items operator changes matched', ['action'])
  const core: AdminCore = {
    health: () => health(),
    metrics: () => (metricsBridge ? metricsBridge.scrape() : metrics.render()),
    explain: (id: string) => explain(id as TransactionId),
    queue: () => registry.find(queueStoreRef),
    egress: () => registry.find(egressAdminRef),
    audit(request, action, detail, items = 0) {
      adminLog.info(`admin ${actors.get(request) ?? 'operator'} ${action} ${detail} -> ${items}`)
      actions.inc({ action })
      actionItems.inc({ action }, items)
    },
    operator: (request) => actors.has(request),
  }
  const coreRoutes = adminCoreRoutes(core)
  const routes = () => [...coreRoutes, ...adminRoutes]
  const siteFor = (c: typeof httpCfg.static): HttpMount[] => {
    if (c.root === '') return []
    const dir = path.resolve(root ?? process.cwd(), c.root)
    boot.info(`static site: ${dir} at ${c.prefix}${c.hosts.length ? ` for ${c.hosts.join(', ')}` : ''}`)
    if (!fs.existsSync(dir)) boot.warn(`static site: ${dir} does not exist yet`)
    return staticSiteMounts({
      root: dir,
      prefix: c.prefix,
      hosts: c.hosts,
      canonicalHost: c.canonical_host ?? '',
      immutable: c.immutable,
      maxAgeMs: c.max_age,
      csp: c.csp,
      hstsMs: c.hsts,
      compress: c.compress,
      compressMin: c.compress_min,
    })
  }
  let site = siteFor(httpCfg.static)
  httpConfig.subscribe((next) => {
    site = siteFor(next.value.static)
    // the listeners are bound once, at start
    const changed = Object.entries(HTTP_LISTENER_KEYS).flatMap(([section, keys]) => {
      const was = httpCfg[section as keyof typeof HTTP_LISTENER_KEYS] as Record<string, unknown>
      const now = next.value[section as keyof typeof HTTP_LISTENER_KEYS] as Record<string, unknown>
      const differ = keys.filter((k) => now[k] !== was[k])
      return differ.length === 0 ? [] : [`[${section}] ${differ.join(', ')}`]
    })
    if (changed.length > 0 && firstProcess())
      log
        .child({ scope: 'config', origin: 'haraka' })
        .warn(`http.ini: ${changed.join(', ')} changed: restart Haraka to apply`)
  })
  // the site before the services: of equally long prefixes the earlier mount wins (`matchMount`)
  // built once: the admin mount caches each route's compiled path
  const admin = adminMount(routes)
  const mounts = (): HttpMount[] => [admin, ...site, ...services.flatMap((s) => s.http ?? [])]
  // Operator access always needs a credential: a peer's address says nothing (a same-host proxy, DNS rebinding).
  // Local tools read the install's token file, and only over the http.ini listener; without it, and in library mode,
  // the token is made per process (`Server.adminToken`).
  const adminToken =
    httpCfg.admin.token || (root === null || !httpOn ? randomBytes(32).toString('base64url') : ensureAdminToken(root))
  registry.provide(adminTokenRef, adminToken)
  const forbidden = () => new Response('operator role required\n', { status: 403 })
  /** Null when the request carries operator credentials, which it records for the audit line; else the refusal. */
  const operatorCheck = async (request: Request, client: HttpClient): Promise<Response | null> => {
    const given = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
    if (sameSecret(given, adminToken)) {
      actors.set(request, 'token')
      return null
    }
    // an s-auth web session (cookie with CSRF, or a session Bearer token) of a principal with the operator role
    const web = registry.find(operatorAuthRef)
    if (web) {
      const verified = await web.verifyRequest(request, client)
      if (verified.ok && verified.principal.roles?.includes('operator')) {
        actors.set(request, verified.principal.name ?? 'operator')
        return null
      }
      if (verified.ok) return forbidden()
      if (verified.response.status !== 401) return verified.response
    }
    return new Response('operator credentials required\n', { status: 401, headers: { 'www-authenticate': 'Bearer' } })
  }
  const authorize = async (mount: HttpMount, request: Request, client: HttpClient): Promise<Response | null> => {
    if (mount.auth !== 'operator') return null
    const { pathname } = new URL(request.url)
    if (!PROBES.has(pathname)) return operatorCheck(request, client)
    // a probe answers anyone; credentials only show an operator more of readyz (its checks). A verified person
    // without the role is refused as on every operator route; credentials that do not verify (401) are not.
    if (pathname !== '/api/v1/readyz' || !(request.headers.has('authorization') || request.headers.has('cookie')))
      return null
    const refused = await operatorCheck(request, client)
    return refused?.status === 401 ? null : refused
  }
  const IN_PROCESS: HttpClient = { ip: 'in-process', secure: true }
  registry.provide(httpDispatchRef, async (request, signal) => {
    const url = new URL(request.url)
    const mount = matchMount(mounts(), url.pathname, url.hostname)
    if (mount === undefined) return new Response('not found\n', { status: 404 })
    return (await authorize(mount, request, IN_PROCESS)) ?? mount.handle(request, signal ?? drain.signal, IN_PROCESS)
  })

  // --- the Server
  const wire = createWireDriver()
  const running: Running[] = []
  let http: RunningHttp | null = null
  let httpRedirect: RunningHttp | null = null
  let state: 'booted' | 'listening' | 'draining' | 'closed' = 'booted'

  const listenerFor = async (service: HarakaService, mount: TcpMount): Promise<ListenSpec> => {
    if (mount.listen) return mount.listen
    const raw = ((await loader.raw(`${service.name}.ini`, 'ini')) ?? {}) as Record<string, Record<string, unknown>>
    const section = raw[`listener:${mount.listener}`]
    if (section === undefined)
      throw new HarakaError('CONFIG_INVALID', `${service.name}.ini has no [listener:${mount.listener}]`)
    const v = (await serviceListenerSchema['~standard'].validate(section)) as {
      value?: {
        host: string
        port: number
        tls: 'none' | 'starttls' | 'implicit'
        proxy_trusted: string[]
        protocol: string | null
        max_connections: number
        max_connections_per_ip: number
      }
      issues?: unknown
    }
    if (v.value === undefined)
      throw new HarakaError('CONFIG_INVALID', `${service.name}.ini [listener:${mount.listener}] is invalid`)
    return {
      host: v.value.host,
      port: v.value.port,
      protocol: (v.value.protocol ?? service.name) as ListenSpec['protocol'],
      tls: v.value.tls,
      proxyTrusted: v.value.proxy_trusted.filter(Boolean),
      maxConnections: v.value.max_connections,
      maxConnectionsPerIp: v.value.max_connections_per_ip,
    }
  }

  function health(): HealthReport {
    const checks = services.flatMap((s) => s.health?.() ?? [])
    const ready = state === 'listening' && checks.every((c) => c.ok)
    return { live: state !== 'closed', ready, checks }
  }

  async function explain(id: TransactionId | QueueId): Promise<Explanation | null> {
    let txnId: string = id
    const record = (
      explained.get(txnId) ??
      (await (async () => {
        const item = await registry.find(queueStoreRef)?.get(id as QueueId)
        if (item?.origin.txn) {
          txnId = item.origin.txn
          return explained.get(txnId)
        }
        return undefined
      })())
    )?.record
    if (record === undefined) return null
    return { id, decisions: record.decisions, changes: record.changes }
  }

  const result: Server = {
    get listeners() {
      return running.map((r) => r.listener.info)
    },
    async listen() {
      // before the services start, so the ACME order a service starts finds its challenge answered
      if (redirectOn) {
        httpRedirect = await startHttp({
          host: httpCfg.main.host,
          port: httpCfg.redirect.port,
          mounts,
          authorize,
          log,
          accessLog: httpCfg.main.access_log,
          maxConnections: httpCfg.main.max_connections,
          maxConnectionsPerIp: httpCfg.main.max_connections_per_ip,
          timeouts: httpTimeouts(httpCfg.main),
          redirect: {
            // the https listener opens later; with `port = 0` only it knows its port
            get port() {
              return http?.port ?? httpCfg.main.port
            },
            host: (name) => {
              const site = httpConfig.current().value.static
              return site.canonical_host && site.hosts.includes(name) ? site.canonical_host : name
            },
          },
        })
      }
      for (const service of services) await service.start?.()
      for (const service of services) {
        for (const mount of service.tcp ?? []) {
          const given = await listenerFor(service, mount)
          if (given.tls === 'implicit' && creds === null)
            throw new HarakaError(
              'CONFIG_INVALID',
              `listener ${mount.listener}: implicit TLS needs tls.ini key and cert`,
            )
          const spec: ListenSpec = given.tls === 'starttls' && creds === null ? { ...given, tls: 'none' } : given
          // `host` may list addresses (`100.64.0.1,fd7a::1`): one listener each, all on the port the first one got
          let port = spec.port
          for (const host of spec.host.split(',')) {
            const listener = await wire.listen(
              {
                options: {
                  listener: {
                    name: mount.listener as ListenerName,
                    protocol: spec.protocol,
                    host: host.trim(),
                    port,
                    implicitTls: spec.tls === 'implicit',
                  },
                  tls: {
                    mode: spec.tls,
                    certStore,
                    handshakeTimeoutMs: 10_000,
                    minVersion: tlsCfg.min_version,
                    ...(ocsp && { ocsp }),
                  },
                  proxy: {
                    enabled: (spec.proxyTrusted?.length ?? 0) > 0,
                    versions: [1, 2],
                    trusted: spec.proxyTrusted ?? [],
                    headerTimeoutMs: 30_000,
                  },
                  timeouts: { idleMs: spec.idleMs ?? 300_000, writeStallMs: 30_000 },
                  backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
                  logProtocol: log.isLevelEnabled('protocol'),
                  connections: {
                    max: spec.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
                    perIp: spec.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP,
                  },
                },
                handler: mount.handler,
                reusePort: workerReusePort(),
                backlog: 511,
              },
              log.child({ scope, origin: service.name }),
            )
            port = listener.info.port
            running.push({ mount, listener })
          }
        }
      }
      ;(server as { listeners: readonly ListenerInfo[] }).listeners = running.map((r) => r.listener.info)
      if (httpOn) {
        http = await startHttp({
          host: httpCfg.main.host,
          port: httpCfg.main.port,
          ...(httpCfg.main.tls && creds
            ? {
                tls: {
                  key: creds.key,
                  cert: creds.cert,
                  certStore,
                  minVersion: tlsCfg.min_version,
                  ...(ocsp && { ocsp }),
                },
              }
            : {}),
          mounts,
          authorize,
          log,
          accessLog: httpCfg.main.access_log,
          maxConnections: httpCfg.main.max_connections,
          maxConnectionsPerIp: httpCfg.main.max_connections_per_ip,
          timeouts: httpTimeouts(httpCfg.main),
          proxies: proxyTrust(httpCfg.main.trusted_proxies, httpCfg.main.proxy_header),
        })
      }
      state = 'listening'
      boot.notice(
        `listening: ${[
          ...running.map((r) => `${r.listener.info.name}=${endpoint(r.listener.info.host, r.listener.info.port)}`),
          ...(http ? [`http=${endpoint(http.host, http.port)}`] : []),
          ...(httpRedirect ? [`http-redirect=${endpoint(httpRedirect.host, httpRedirect.port)}`] : []),
        ].join(' ')}`,
      )
      return running.map((r) => r.listener)
    },
    get http() {
      return http
    },
    get httpRedirect() {
      return httpRedirect
    },
    adminToken,
    services: registry,
    inject(listenerName: string, remote = { ip: '127.0.0.1', port: 40000 }): InjectedConnection {
      for (const service of services) {
        const mount = service.tcp?.find((m) => m.listener === listenerName)
        if (mount === undefined) continue
        return injectConnection(
          mount.handler,
          { remote, local: { ip: '127.0.0.1', port: 25 }, proxy: null, tls: null },
          log.child({ scope }),
        )
      }
      throw new HarakaError('LISTENER_UNKNOWN', `no listener named ${listenerName}`)
    },
    reload: async () => {
      const results = await loader.reload()
      await configSettled(loader)
      return results
    },
    health,
    explain,
    async drain(deadlineMs) {
      if (state === 'closed' || state === 'draining') return
      state = 'draining'
      boot.notice(`draining, deadline ${deadlineMs} ms`)
      const end = Date.now() + deadlineMs
      const left = () => Math.max(0, end - Date.now())
      // Protocol services drain beside their listeners (they send their goodbyes: SMTP 421, IMAP and ManageSieve
      // BYE); the services without listeners (outbound, the store, the directory) follow in reverse start order, so a
      // session still finishing never loses its directory or store
      const protocols = services.filter((s) => (s.tcp?.length ?? 0) > 0)
      await Promise.all([...running.map((r) => r.listener.drain(left())), ...protocols.map((s) => s.drain?.(left()))])
      for (const service of [...services].reverse()) {
        if (!protocols.includes(service)) await service.drain?.(left())
      }
      drain.abort()
    },
    async close() {
      if (state === 'closed') return
      await result.drain(0)
      state = 'closed'
      await http?.close()
      await httpRedirect?.close()
      await release(teardown)
    },
  }
  return result
}

/**
 * Built-ins whose package is imported only when config/plugins names them: haraka/mailauth adds ~25 MB to every
 * process that loads it.
 */
const lazyPlugins: Readonly<Record<string, () => Promise<AnyPluginDefinition>>> = {
  spf: async () => (await import('#mailauth')).spfCheck,
  dkim: async () => (await import('#mailauth')).dkimCheck,
  arc: async () => (await import('#mailauth')).arcCheck,
  dmarc: async () => (await import('#mailauth')).dmarcCheck,
  fbl: async () => (await import('#suppression')).fblPlugin,
  auth_results: async () => (await import('#mailauth')).authResultsPolicy,
  junk: async () => (await import('#mailauth')).junkPolicy,
}

/**
 * Native plugins that ship with the server and its extensions; each runs only when config/plugins names it. `names`
 * (the plugins file's) also limits which lazy built-ins are imported; without it every built-in is returned.
 */
export const builtinPlugins = async (
  configDir: string | null,
  names?: ReadonlySet<string>,
  extensions: readonly PackageExtension[] = [],
): Promise<AnyPluginDefinition[]> => [
  // dkim_sign.ini keys_dir and footer.ini text_file, html_file are relative to the config directory (library mode: ./config)
  dkimSignPlugin(configDir === null ? {} : { configDir }),
  footerPlugin(configDir === null ? {} : { configDir }),
  ...(await Promise.all(
    [...Object.entries(lazyPlugins), ...extensions.flatMap((e) => Object.entries(e.plugins ?? {}))]
      .filter(([name]) => names?.has(name) ?? true)
      .map(([, load]) => load()),
  )),
  rspamdCheck,
  clamavCheck,
  ...externalPlugins,
  ...bundledPlugins(),
]

/** The http.ini keys of the HTTP and redirect listeners. */
const HTTP_LISTENER_KEYS = {
  main: ['enabled', 'host', 'port', 'tls', 'request_timeout', 'headers_timeout', 'body_idle_timeout'],
  redirect: ['enabled', 'port'],
} as const

const httpTimeouts = (main: { request_timeout: number; headers_timeout: number; body_idle_timeout: number }) => ({
  requestMs: main.request_timeout,
  headersMs: main.headers_timeout,
  bodyIdleMs: main.body_idle_timeout,
})

/** `host:port`, an IPv6 host in brackets (`[::]:25`). */
export const endpoint = (host: string, port: number) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`)

/** The `config/services` names `haraka` builds itself; an extension adds its own (`PackageExtension.boot`). */
export const BUILTIN_SERVICES = ['smtp', 'outbound', 'suppression', 'otel'] as const
type BuiltinService = (typeof BUILTIN_SERVICES)[number]

/**
 * `config/services` lines other than the `known` names name packages: their `service` export (or default export) is
 * the factory. A name the install cannot load is a suite service without haraka-suite, or a package to install.
 */
export async function resolveFactory(
  name: string,
  root: string | null,
  known: readonly string[],
): Promise<ServiceFactory> {
  const renamed = RENAMED_SERVICES.get(name)
  if (renamed) throw new HarakaError('CONFIG_INVALID', `config/services names ${name}; did you mean ${renamed}?`)
  if (SUITE_SERVICES.has(name))
    throw new HarakaError('CONFIG_INVALID', `config/services names ${name}, a haraka-suite service: ${SUITE_HINT}`)
  let mod: { service?: unknown; default?: unknown }
  try {
    mod = (await importInstalled(name, root)) as typeof mod
  } catch (err) {
    if ((err as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') throw err
    throw new HarakaError(
      'CONFIG_INVALID',
      `config/services names ${name}, which is not installed: install haraka-suite (or ${name})`,
    )
  }
  const factory = mod.service ?? mod.default
  if (typeof factory !== 'function') {
    // a package that holds a service's code is often named for it (`haraka-suite/lists` for `lists`)
    const bare = name.split('/').at(-1) as string
    const hint = known.includes(bare) || SUITE_SERVICES.has(bare) ? `; did you mean ${bare}?` : ''
    throw new HarakaError('SERVICE_INVALID', `config/services names ${name}, which exports no service factory${hint}`)
  }
  return factory as ServiceFactory
}

/**
 * Native `setup()` (00 §4.3): modules before the plugins they extend, each with its config, the services, its
 * extension points, shutdown steps and reload steps. Every binding then follows its config file, so a reload reaches
 * the next handler call.
 */
async function setupPlugins(
  plugins: readonly KernelPlugin[],
  registry: ServiceRegistry,
  log: Logger,
  signal: AbortSignal,
  shutdown: (() => unknown)[],
  loader: ConfigLoader,
): Promise<void> {
  const defs = plugins.map((p) => p.definition).filter((d, i, all) => all.findIndex((x) => x.name === d.name) === i)
  for (const def of defs) for (const b of def.provides ?? []) registry.publish(def.name, b.point, b.api)
  // in config/plugins order, except that the modules extending a definition run before it
  const extenders = Map.groupBy(
    defs.flatMap((d) => (d.extends ?? []).map((name) => [name, d] as const)),
    ([name]) => name,
  )
  const order: AnyPluginDefinition[] = []
  const seen = new Set<AnyPluginDefinition>()
  const visit = (def: AnyPluginDefinition) => {
    if (seen.has(def)) return
    seen.add(def)
    for (const [, extender] of extenders.get(def.name) ?? []) visit(extender)
    order.push(def)
  }
  for (const def of defs) visit(def)
  for (const def of order) {
    if (def.setup === undefined) continue
    const binding = plugins.find((p) => p.definition === def) as KernelPlugin
    const pluginLog = log.child({ scope: 'boot', origin: def.name })
    const reloads: ((config: never) => MaybePromise<void>)[] = []
    await def.setup({
      log: pluginLog,
      config: binding.config as never,
      services: registry,
      signal,
      provideService: (ref, impl) => registry.provide(ref, impl, def.name),
      extensionPoint: (point) => registry.extensionPoint(def.name, def.extends ?? [], point),
      onShutdown: (step) => void shutdown.push(step),
      onReload: (step) => void reloads.push(step),
    })
    if (reloads.length === 0 || def.config === undefined) continue
    shutdown.push(
      await onConfigSwap(loader, def, async (config) => {
        for (const step of reloads) {
          try {
            await step(config as never)
          } catch (err) {
            pluginLog.error(`reload of ${def.config?.file} failed: ${(err as Error).message}`, err as Error)
          }
        }
      }),
    )
  }
  for (const plugin of plugins) shutdown.push(await followConfig(loader, plugin))
}
