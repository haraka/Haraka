#!/usr/bin/env node
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { renameV3Plugins, v3Fallbacks } from '#v3'
import { createConfigLoader, type ConfigLoader, schema } from '@haraka/config/schema'
import {
  type AnyPluginDefinition,
  createLogger,
  HarakaError,
  type HookInfo,
  type Logger,
  type Metrics,
  metricsServiceRef,
  PluginError,
  parsePluginsFile,
  resolvePlugin,
  scopeProblem,
  ServiceRegistry,
  textSink,
} from '#core'
import { dkimSignConfigShape } from '#outbound'
import { BUILT_IN_NOTICES, builtInNotices } from '#plugin-bundled'
import { backupContributorsExtensionPoint, createBackupContributors } from './backup/types.ts'
import { adminClient } from './admin-client.ts'
import {
  configDirOf,
  queueSchema,
  readListeners,
  readServices,
  readSmtpConfig,
  tlsSchema,
  workerCount,
} from './config.ts'
import {
  describeUnknown,
  inPlaceOrder,
  invalidValues,
  listenersOn,
  pluginLine,
  readFiles,
  unchecked,
  type UnknownKey,
  unknownKeys,
  v3Notes,
} from './config-check.ts'
import { BUILTIN_SERVICES, builtinPlugins, createServer, resolveFactory } from './create-server.ts'
import type { HarakaExtension } from './extension.ts'
import { createHookTable } from './hook-table.ts'
import { SUITE_COMMANDS, SUITE_HINT } from './suite-names.ts'
import { install } from './install.ts'
import { usageFor } from './usage.ts'
import type { Server } from './server.ts'
import { clusterShaping } from './shaping-backend.ts'
import { processTitle, supervise, supervisedWorker, WORKER_READY } from './supervisor.ts'
import { shapingCommand } from './shaping-import.ts'
import * as v3 from './v3-cli.ts'

const USAGE_HEAD = `usage:
  haraka -c <dir>                 run the server (config in <dir>/config)
  haraka -i <dir> [-f]            create an install directory; keeps files there (-f: README, package.json too)
  haraka config check [-c <dir>]  validate the config files of the configured services and plugins
  haraka explain <id> [-c <dir>]  every decision and change for a transaction or queue id
  haraka shaping import kumo <shaping.toml>...   KumoMTA shaping files as config/shaping.yaml, on stdout
  haraka shaping classify [-c <dir>] <reply>     the bounce category of a reply line or DSN diagnostic`
const USAGE_TAIL = `  haraka --version
v3 compatibility:
  haraka -l [-c <dir>]            list the plugins available
  haraka -o [-c <dir>]            config/plugins in order, with the hooks each registers
  haraka -p <name> [-c <dir>] [--legacy] [--check] [--force]   scaffold a new plugin
  haraka -t <plugin|all> [-c <dir>] [options]                  test plugin(s) in-process (haraka -t --help)
  haraka --qlist | --qstat [-c <dir>]       the queue (admin API)
  haraka --qunstick [domain] [-c <dir>]     retry deferred mail now`

const usage = (extensions: readonly HarakaExtension[]) =>
  [USAGE_HEAD, ...extensions.flatMap((e) => (e.usage ? [e.usage] : [])), USAGE_TAIL].join('\n')

export interface CliIo {
  /** The bin the user ran, named in usage texts; default `haraka`. */
  readonly command?: string
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  readonly fetch: typeof fetch
  readonly stdin?: () => Promise<Buffer>
}

const defaultIo: CliIo = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  fetch: (...a) => fetch(...a),
}

/** `haraka -c <dir>`: `<dir>/config` when it exists (v3 layout), else `<dir>` itself. */
/** A registry with the extension points an extension's `boot` adds to, for reading the services it names. */
function bootRegistry(): ServiceRegistry {
  const registry = new ServiceRegistry()
  registry.publish('haraka', backupContributorsExtensionPoint, createBackupContributors())
  return registry
}

export function configDir(dir: string): string {
  return configDirOf(dir)
}

const WRITES = new Set([
  'mkdir',
  'mkdtemp',
  'rename',
  'link',
  'symlink',
  'unlink',
  'rmdir',
  'write',
  'copyfile',
  'chmod',
])

/**
 * What a denied syscall was doing. `open` says nothing of its mode: a missing file was being created; an existing one
 * this process may read was opened for writing; a path whose directory may not be searched is unknown.
 */
function operationOf(syscall: string | undefined, file: string): 'read' | 'write' | 'access' {
  if (syscall !== undefined && WRITES.has(syscall)) return 'write'
  if (syscall !== 'open') return 'read'
  try {
    fs.lstatSync(file)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'write' : 'access'
  }
  try {
    fs.accessSync(file, fs.constants.R_OK)
    return 'write'
  } catch {
    return 'read'
  }
}

const userName = () => {
  try {
    return os.userInfo().username
  } catch {
    // a uid with no passwd entry (a container's --user)
    return `uid ${process.getuid?.()}`
  }
}

/** smtp.ini `[main] user`: the user v3 switched to. */
function v3User(root: string): string | null {
  let text: string
  try {
    text = fs.readFileSync(path.join(root, 'config', 'smtp.ini'), 'utf8')
  } catch {
    return null
  }
  let section = 'main'
  for (const line of text.split('\n')) {
    const header = /^\s*\[([^\]]*)\]/.exec(line)
    if (header) section = (header[1] as string).trim()
    const user = section === 'main' ? /^\s*user\s*=\s*([^\s;#]+)/.exec(line) : null
    if (user) return user[1] as string
  }
  return null
}

/** A uid's name from /etc/passwd, else `#<uid>`, which sudo -u takes too. */
function nameOf(uid: number): string {
  if (uid === process.getuid?.()) return userName()
  try {
    for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const [name, , id] = line.split(':')
      if (id === String(uid) && name) return name
    }
  } catch {
    // no /etc/passwd
  }
  return `#${uid}`
}

/** The user an install runs as: smtp.ini `[main] user`, else the owner of its directory. */
function installUser(root: string): string | null {
  const uid = fs.statSync(root, { throwIfNoEntry: false })?.uid
  return v3User(root) ?? (uid === undefined ? null : nameOf(uid))
}

/**
 * One line for a file or directory the CLI may not read or write, or cannot find; null for any other error. When
 * another user runs the install (`root`: `HARAKA`, which every command sets) the hint says to run `rerun` as that user;
 * else it names this user as the owner to make: v3 read its files as root before it switched user, so a v3 install's
 * often belong to root.
 */
export function unreadable(
  err: unknown,
  operation?: 'read' | 'write',
  root: string | null = process.env.HARAKA ?? null,
  rerun = 'haraka …',
): string | null {
  const { code, path: file, syscall } = err as NodeJS.ErrnoException
  if (!file) return null
  if (code === 'ENOENT') return `cannot ${operation ?? 'read'} ${file}: no such file or directory`
  if (code !== 'EACCES') return null
  const op = operation ?? operationOf(syscall, file)
  const user = userName()
  const runsAs = root === null ? null : installUser(root)
  if (runsAs !== null && runsAs !== user)
    return `cannot ${op} ${file}: permission denied (the install belongs to ${runsAs}: run Haraka as that user, e.g. sudo -u ${runsAs} ${rerun})`
  // a denied create or rename is the directory's; an access() probe names the path it probed
  const owned = root ?? (op === 'write' && syscall !== 'access' ? path.dirname(file) : file)
  return `cannot ${op} ${file}: permission denied (Haraka runs as ${user}: make it the owner, e.g. sudo chown -R ${user}: ${owned})`
}

// ../package.json from src/ in the workspace and from dist/ in the published package
const VERSION: string = (createRequire(import.meta.url)('../package.json') as { version: string }).version

const quietLog = (): Logger => createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })

const rootOf = (dir: string) => (path.basename(dir) === 'config' ? path.dirname(dir) : dir)

const writesOne = (dir: string, extensions: readonly HarakaExtension[]) =>
  `(haraka -i ${rootOf(dir)}${extensions.some((e) => e.commands?.quickstart) ? ' or haraka quickstart <domain>' : ''} writes one)`

const noConfig = (dir: string, extensions: readonly HarakaExtension[]) =>
  `config directory ${dir} does not exist ${writesOne(dir, extensions)}`

export interface ConfigReport {
  readonly problems: readonly string[]
  /** Keys of a plugin's own files that its schema does not define: v3 ignored them, so they do not fail the check. */
  readonly warnings: readonly string[]
  /** What the check could not look at. */
  readonly notes: readonly string[]
  /** What the server would listen on (`listenersOn`). */
  readonly listeners: readonly string[]
}

/**
 * Loads everything boot validates, without listening or loading plugins' code: the core files, and the files of the
 * configured services and plugins through their schemas, keys none of them defines included.
 */
export async function checkConfig(dir: string, extensions: readonly HarakaExtension[] = []): Promise<ConfigReport> {
  if (!fs.statSync(dir, { throwIfNoEntry: false }))
    return { problems: [noConfig(dir, extensions)], warnings: [], notes: [], listeners: [] }
  if (!fs.readdirSync(dir, { withFileTypes: true }).some((f) => f.isFile() && !f.name.startsWith('.')))
    return {
      problems: [`config directory ${dir} has no config files ${writesOne(dir, extensions)}`],
      warnings: [],
      notes: [],
      listeners: [],
    }
  const problems: string[] = []
  const loader: ConfigLoader = createConfigLoader({ kind: 'directory', dir, watch: false }, quietLog())
  const root = rootOf(dir)
  const step = async (what: string | null, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (err) {
      const { message } = err as Error
      problems.push(what === null ? message : `${what}: ${message}`)
    }
  }
  // each error of these names its file
  await step(null, async () => {
    try {
      workerCount((await readSmtpConfig(loader)).main.nodes)
    } catch (err) {
      // readSmtpConfig loads connection.ini too; invalidValues below names its problems with their line
      if (!(err as Error).message.startsWith('connection.ini:')) throw err
    }
  })
  await step(null, () => readListeners(loader))
  let services: readonly string[] = []
  await step('services', async () => {
    services = await readServices(loader)
    const known = [...BUILTIN_SERVICES, ...extensions.flatMap((e) => Object.keys(e.boot?.(bootRegistry()) ?? {}))]
    for (const name of services)
      if (!known.includes(name)) await step('services', () => resolveFactory(name, root, known))
  })
  const plugins: AnyPluginDefinition[] = []
  const v3Plugins: string[] = []
  const notices: string[] = []
  await step('plugins', async () => {
    const raw = (await loader.raw('plugins', 'binary')) as Buffer | null | undefined
    const text = raw ? raw.toString('utf8') : ''
    const file = renameV3Plugins(parsePluginsFile(text), () => undefined)
    const builtins = await builtinPlugins(dir, new Set(file.bindings.map((b) => b.plugin)), extensions)
    const hooks = createHookTable(
      () => undefined as never,
      Object.fromEntries(extensions.flatMap((e) => Object.entries(e.hooks ?? {}))),
    ) as Readonly<Record<string, HookInfo<unknown>>>
    for (const binding of file.bindings)
      await step(`plugin ${binding.plugin}`, async () => {
        const source = await resolvePlugin(binding, {
          root,
          builtins,
          ...v3Fallbacks,
        })
        const problem = scopeProblem(binding, source.kind === 'native' ? source.definition : null, hooks)
        if (problem !== null) throw new Error(problem)
        if (source.kind !== 'native') return void v3Plugins.push(binding.plugin)
        plugins.push(source.definition)
        if ((builtInNotices as readonly AnyPluginDefinition[]).includes(source.definition)) {
          const line = pluginLine(text, binding.plugin)
          const where = `plugins${line === undefined ? '' : ` line ${line}`}`
          notices.push(`${where}: ${binding.plugin}: ${BUILT_IN_NOTICES.get(source.definition.name)}`)
        }
      })
    const builtin = (name: string) => plugins.includes(builtins.find((d) => d.name === name) as AnyPluginDefinition)
    if (builtin('dkim_sign') && builtin('dkim')) {
      const { dkimV3Schema } = await import('#mailauth')
      const signs = await loader.load('dkim.ini', dkimV3Schema).then(
        (c) => c.current().value.sign.enabled,
        () => false,
      )
      const line = pluginLine(text, 'dkim_sign')
      if (signs)
        notices.push(
          `plugins${line === undefined ? '' : ` line ${line}`}: dkim_sign and dkim (dkim.ini [sign] enabled) both sign relayed mail: each domain gets the signature of the first in config/plugins; keep one`,
        )
    }
  })
  const read = await readFiles({ services, plugins }, root)
  // smtp.ini's values: readSmtpConfig and readListeners above, which first map v3's keys onto v4's
  problems.push(...(await invalidValues(dir, loader, new Map([...read].filter(([file]) => file !== 'smtp.ini')))))
  const found = unknownKeys(dir, read)
  const unknown = found.filter((u) => u.v3 === undefined)
  const ownedBy = (u: UnknownKey) => read.get(u.file)?.plugin
  problems.push(...unknown.filter((u) => ownedBy(u) === undefined).map((u) => describeUnknown(u)))
  const warnings = unknown
    .filter((u) => ownedBy(u) !== undefined)
    .map((u) => describeUnknown(u, ` (plugin ${ownedBy(u)})`))
  problems.push(...(await deniedFiles(dir, loader)))
  // a file these cannot read is a problem above already
  const listeners = await listenersOn(loader, services, extensions).catch(() => [])
  await loader.close()
  return {
    problems: inPlaceOrder(problems),
    warnings: inPlaceOrder(warnings),
    notes: [...inPlaceOrder([...v3Notes(found), ...notices]), ...unchecked(dir, read, v3Plugins)],
    listeners,
  }
}

/**
 * The files the server opens at start that this user may not read (tls.ini's key and certificate, the DKIM keys), and
 * the install and queue directories if it may not write them. A missing one is the server's to make or do without.
 */
async function deniedFiles(dir: string, loader: ConfigLoader): Promise<string[]> {
  const root = rootOf(dir)
  const denied: string[] = []
  const probe = (target: string, operation: 'read' | 'write') => {
    try {
      if (operation === 'read') fs.closeSync(fs.openSync(target, 'r'))
      else fs.accessSync(target, fs.constants.W_OK)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      denied.push(
        unreadable(err, operation, root, `haraka config check -c ${root}`) ?? `${target}: ${(err as Error).message}`,
      )
    }
  }
  // a file whose values do not load is already a problem of its own
  const settled = <T>(loaded: Promise<{ current(): { readonly value: T } }>) =>
    loaded.then(
      (c) => c.current().value,
      () => null,
    )
  const tls = await settled(loader.load('tls.ini', tlsSchema))
  for (const pem of tls ? [tls.main.key, tls.main.cert] : [])
    if (!pem.startsWith('-----BEGIN')) probe(path.resolve(dir, pem), 'read')
  const dkim = await settled(loader.load('dkim_sign.ini', schema(dkimSignConfigShape)))
  // native keys are <domain>/<selector>.pem; dkim.ini [sign] (as haraka-plugin-dkim 1.x) reads <domain>/private and
  // selector, else dkim.private.key
  const keysDir = path.resolve(dir, dkim?.main.keys_dir ?? 'dkim')
  const domains = fs.statSync(keysDir, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(keysDir) : []
  for (const domain of domains) {
    const domainDir = path.join(keysDir, domain)
    if (!fs.statSync(domainDir).isDirectory()) continue
    for (const name of fs.readdirSync(domainDir))
      if (name.endsWith('.pem') || name === 'private' || name === 'selector') probe(path.join(domainDir, name), 'read')
  }
  probe(path.join(dir, 'dkim.private.key'), 'read')
  probe(root, 'write')
  const queue = await settled(loader.load('queue.ini', queueSchema))
  const queueDir =
    queue?.main.store === 'sqlite'
      ? queue.sqlite.dir
      : queue?.main.store === 'postgres'
        ? queue.bodies.store === 'fs'
          ? queue.bodies.dir
          : null
        : (queue?.main.dir ?? 'queue')
  if (queueDir !== null) probe(path.resolve(root, queueDir), 'write')
  return denied
}

/** Asks the running server's admin API (http.ini) for one id. */
export async function explainId(dir: string, id: string, io: CliIo): Promise<number> {
  const client = await adminClient(dir, io.fetch)
  try {
    const headers: Record<string, string> = client.token ? { authorization: `Bearer ${client.token}` } : {}
    const res = await client.fetch(`${client.url}/api/v1/explain/${encodeURIComponent(id)}`, { headers })
    if (res.status === 404) {
      io.err(`no record of ${id}\n`)
      return 1
    }
    if (!res.ok) {
      io.err(`admin API answered ${res.status}\n`)
      return 1
    }
    io.out(await res.text())
    return 0
  } finally {
    await client.close()
  }
}

/** The running daemon: the server when single-process, null under a supervisor. */
export interface Daemon {
  readonly server: Server | null
  /** Settles when the supervisor gave up on a worker that never starts. */
  readonly failed?: Promise<void>
  stop(): Promise<void>
}

/** The daemon: a single process (`nodes=0`), or a supervisor with N workers (00 §3.2.6). */
export async function runDaemon(
  dir: string,
  log: Logger,
  script: string,
  extensions: readonly HarakaExtension[] = [],
  getuid: () => number | undefined = () => process.getuid?.(),
): Promise<Daemon> {
  process.title = processTitle()
  const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  const main = (await readSmtpConfig(loader)).main
  if (!supervisedWorker() && getuid() === 0)
    log.warn(
      `running as root: run Haraka as an unprivileged user (https://harakamail.com/start/mail-server#run-it-as-a-service)`,
    )
  const workers = workerCount(main.nodes)
  if (workers > 0 && !supervisedWorker()) {
    const root = rootOf(dir)
    const services = await readServices(loader)
    const stops: (() => Promise<void>)[] = []
    for (const e of extensions) {
      const stop = await e.beforeWorkers?.({ loader, root, services, log })
      if (stop) stops.push(stop)
    }
    const shaping = await clusterShaping(loader, log)
    await loader.close()
    const sup = supervise({
      workers,
      exec: script,
      args: ['-c', dir],
      drainMs: main.drain_timeout,
      log,
      ...(shaping && { shaping }),
    })
    process.on('SIGHUP', () => sup.reload())
    process.on('SIGUSR2', () => void sup.restart())
    return {
      server: null,
      failed: sup.failed,
      async stop() {
        await sup.stop()
        await shaping?.ended
        for (const stop of stops.reverse()) await stop()
      },
    }
  }
  await loader.close()
  const server = await createServer({ config: { dir, watch: true }, extensions })
  await server.listen()
  const unguard = guardProcess(log, undefined, server.services.find(metricsServiceRef))
  process.on('SIGHUP', () => void server.reload())
  process.send?.(WORKER_READY)
  // v3 restarted cluster workers on SIGUSR2; Node's default for it would end the process
  process.on('SIGUSR2', () => log.notice('SIGUSR2 ignored: a graceful restart needs smtp.ini nodes > 0'))
  return {
    server,
    async stop() {
      await server.drain(main.drain_timeout)
      await server.close()
      unguard.off()
    },
  }
}

/**
 * The daemon's last line of defence (00 §8 phase 1 exit check c). A promise a plugin dropped (rejected, never
 * awaited) is logged and the process keeps serving: nothing is left half-done by it. An uncaught exception may have
 * left any state broken, so it is logged and the process exits; the supervisor (nodes > 0) starts a fresh worker.
 */
export function guardProcess(
  log: Logger,
  exit: (code: number) => void = (code) => process.exit(code),
  metrics?: Metrics,
): { off(): void; rejected(reason: unknown): void; uncaught(err: Error): void } {
  const scoped = log.child({ origin: 'haraka' })
  const dropped = metrics?.counter(
    'unhandled_rejections_total',
    'Promises rejected with no handler (logged, not fatal)',
  )
  const rejected = (reason: unknown) => {
    dropped?.inc()
    scoped.crit(`unhandled rejection: ${String(reason)}`, reason instanceof Error ? reason : new Error(String(reason)))
  }
  const uncaught = (err: Error) => {
    scoped.crit(`uncaught exception, exiting: ${err.message}`, err)
    exit(1)
  }
  process.on('unhandledRejection', rejected)
  process.on('uncaughtException', uncaught)
  return {
    rejected,
    uncaught,
    off() {
      process.off('unhandledRejection', rejected)
      process.off('uncaughtException', uncaught)
    },
  }
}

const parseCliArgs = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
      // v3 flags
      configs: { type: 'string' },
      install: { type: 'string', short: 'i' },
      force: { type: 'boolean', short: 'f' },
      list: { type: 'boolean', short: 'l' },
      order: { type: 'boolean', short: 'o' },
      qlist: { type: 'boolean' },
      qstat: { type: 'boolean' },
      qunstick: { type: 'boolean' },
    },
  })

/**
 * A command's exit code, or the running daemon (`haraka -c <dir>`). `extensions` (haraka-suite) add services and
 * subcommands; a subcommand is the first argument and takes its own options. A path the user may not read is one
 * line and exit 1.
 */
export async function main(
  argv: readonly string[],
  io: CliIo = defaultIo,
  extensions: readonly HarakaExtension[] = [],
): Promise<number | Daemon> {
  try {
    return await dispatch(argv, io, extensions)
  } catch (err) {
    const line = unreadable(err, undefined, process.env.HARAKA ?? null, [io.command ?? 'haraka', ...argv].join(' '))
    if (line === null) throw err
    io.err(`${line}\n`)
    return 1
  }
}

async function dispatch(
  argv: readonly string[],
  io: CliIo,
  extensions: readonly HarakaExtension[],
): Promise<number | Daemon> {
  for (const e of extensions) {
    const command = e.commands?.[argv[0] ?? '']
    if (command) return command(argv.slice(1), io)
  }
  if (SUITE_COMMANDS.has(argv[0] ?? '')) {
    io.err(`haraka ${argv[0]} is a haraka-suite command: ${SUITE_HINT}\n`)
    return 2
  }
  if (argv[0] === 'shaping') return shapingCommand(argv.slice(1), io)
  const v3Result = await v3.dispatch(argv, io)
  if (v3Result !== null) return v3Result
  let parsed: ReturnType<typeof parseCliArgs>
  try {
    parsed = parseCliArgs(argv)
  } catch (err) {
    io.err(`${(err as Error).message}\n${usageFor(io, usage(extensions))}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const config = values.config ?? values.configs
  const dir = configDir(path.resolve(config ?? '.'))
  if (values.version) {
    io.out(`haraka ${VERSION}\n`)
    for (const e of extensions) if (e.version) io.out(`${e.name} ${e.version}\n`)
    return 0
  }
  if (values.help) {
    io.out(`${usageFor(io, usage(extensions))}\n`)
    return 0
  }
  if (values.install !== undefined) return install(path.resolve(values.install), values.force === true, io)
  // v3 bin/haraka: the install root is HARAKA for every command; v3 plugins and the legacy loader read it
  process.env.HARAKA = rootOf(dir)
  const [cmd, sub, arg] = positionals
  if (values.list) return v3.list(dir, io)
  if (values.order) return v3.order(dir, io)
  if (values.qlist) return v3.qlist(dir, io)
  if (values.qstat) return v3.qstat(dir, io)
  if (values.qunstick) return v3.qunstick(dir, cmd, io)
  if (cmd === 'config' && sub === 'check') {
    const { problems, warnings, notes, listeners } = await checkConfig(dir, extensions)
    // one stream: stdout and stderr interleave differently in each terminal, pipe and ssh session
    for (const p of problems) io.out(`error: ${p}\n`)
    if (problems.length === 0) io.out(`config OK (${dir})\n`)
    for (const w of warnings) io.out(`warning: ${w}\n`)
    for (const n of notes) io.out(`note: ${n}\n`)
    if (listeners.length) io.out(`listeners: ${listeners.join(', ')}\n`)
    return problems.length ? 1 : 0
  }
  if (cmd === 'explain' && sub !== undefined) return explainId(dir, sub, io)
  if (cmd !== undefined) {
    io.err(`unknown command ${[cmd, sub, arg].filter(Boolean).join(' ')}\n${usageFor(io, usage(extensions))}\n`)
    return 2
  }
  // as v3: the server starts only with -c; no arguments print the usage
  if (config === undefined) {
    io.err(`${usageFor(io, usage(extensions))}\n`)
    return 2
  }
  // a missing directory would boot on defaults and die at its first file (the admin token), after making the queue
  if (!fs.statSync(dir, { throwIfNoEntry: false })) {
    io.err(`${noConfig(dir, extensions)}\n`)
    return 1
  }
  const log = createLogger({ sinks: [textSink((l) => io.out(`${l}\n`))], level: 'info' }, { scope: 'supervisor' })
  return runDaemon(dir, log, process.argv[1] ?? import.meta.filename, extensions)
}

/** SIGTERM and SIGINT drain the daemon (00 §3.2.6), then the process exits; a supervisor that gave up exits 1. */
export function stopOnSignals(daemon: Daemon, exit: (code: number) => void = (code) => process.exit(code)): void {
  const stop = () =>
    daemon.stop().then(
      () => exit(0),
      () => exit(1),
    )
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  void daemon.failed?.then(() =>
    daemon.stop().then(
      () => exit(1),
      () => exit(1),
    ),
  )
}

/**
 * A HarakaError says what to fix, so the operator gets its message alone; any other error is a bug, with its stack.
 * A plugin crash at boot wraps the bug: its message, then the bug's stack.
 */
export function bootFailure(err: unknown): string {
  if (!(err instanceof HarakaError)) return `[boot] ${(err as Error).stack ?? err}\n`
  const bug = err instanceof PluginError && err.cause instanceof Error ? `${err.cause.stack}\n` : ''
  return `[boot] ${err.message}\n${bug}`
}

/** Runs the CLI as its process: exits with a command's code, or keeps the daemon running until a signal. */
export function runCli(extensions: readonly HarakaExtension[] = [], command = 'haraka'): void {
  main(process.argv.slice(2), { ...defaultIo, command }, extensions).then(
    (r) => (typeof r === 'number' ? process.exit(r) : stopOnSignals(r)),
    (err: unknown) => {
      process.stderr.write(bootFailure(err))
      process.exit(1)
    },
  )
}

// the CLI entry runs only as its own process, which the coverage run does not measure
/* node:coverage ignore next */
if (import.meta.main) runCli()
