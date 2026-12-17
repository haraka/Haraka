import fs from 'node:fs'
import path from 'node:path'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, HarakaError, parsePluginsFile, resolvePlugin } from '#core'
import { bundledPluginsDir, renameV3Plugins, v3Fallbacks } from '#v3'
import { adminClient } from './admin-client.ts'
import { runPluginCli } from './cli-plugin.ts'
import { runTestCli } from './cli-runner.ts'
import { builtinPlugins } from './create-server.ts'
import { loadLegacyPlugin } from './legacy/plugins.ts'

/** What the v3 compat commands need from the CLI. */
export interface V3Io {
  readonly command?: string
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  readonly fetch: typeof fetch
  readonly stdin?: () => Promise<Buffer>
}

const quiet = () => createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })
const rootOf = (dir: string) => (path.basename(dir) === 'config' ? path.dirname(dir) : dir)

/** One admin API call to the running server named by `<dir>/http.ini` (address and admin token); `body` is sent as JSON. */
export async function admin(dir: string, io: V3Io, route: string, method = 'GET', body?: unknown): Promise<unknown> {
  const client = await adminClient(dir, io.fetch)
  try {
    if (!client.enabled)
      throw new HarakaError('CONFIG_INVALID', 'the admin API is off: set http.ini [main] enabled=true')
    const headers: Record<string, string> = client.token ? { authorization: `Bearer ${client.token}` } : {}
    if (body !== undefined) headers['content-type'] = 'application/json'
    const url = `${client.url}/api/v1${route}`
    const init = body === undefined ? { method, headers } : { method, headers, body: JSON.stringify(body) }
    const res = await client.fetch(url, init).catch((err: Error) => {
      if (err instanceof HarakaError) throw err
      // fetch says only "fetch failed"; the cause names the certificate problem
      const cause = err.cause instanceof Error ? ` (${err.cause.message})` : ''
      throw new Error(`cannot reach the admin API at ${url}: ${err.message}${cause}`)
    })
    if (!res.ok) {
      const detail = ((await res.json().catch(() => null)) as { detail?: unknown } | null)?.detail
      throw new Error(`admin API answered ${res.status}${typeof detail === 'string' ? `: ${detail}` : ''}`)
    }
    return res.status === 204 ? null : await res.json()
  } finally {
    await client.close()
  }
}

/** An address as the admin API serialises it (`user`, `host`; empty for the null sender). */
interface JsonAddress {
  readonly user: string | null
  readonly host: string | null
}
const addr = (a: JsonAddress) => `<${a.user ? `${a.user}@${a.host}` : ''}>`

interface QueueRow {
  readonly id: string
  readonly destination: { readonly domain: string }
  readonly mailFrom: JsonAddress
  readonly rcpts: readonly { readonly address: JsonAddress }[]
  readonly queuedAt: number
  readonly nextAttemptAt: number
  readonly attempts: number
}

/** `haraka --qlist`: one line per queued message, every page of the admin API. */
export async function qlist(dir: string, io: V3Io): Promise<number> {
  let cursor: string | null = null
  do {
    const page = (await admin(
      dir,
      io,
      `/queue?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    )) as {
      items: QueueRow[]
      cursor: string | null
    }
    for (const i of page.items) {
      const to = i.rcpts.map((r) => addr(r.address)).join(',')
      const next = new Date(i.nextAttemptAt).toISOString()
      io.out(`${i.id} ${i.destination.domain} ${addr(i.mailFrom)} -> ${to} attempts=${i.attempts} next=${next}\n`)
    }
    cursor = page.cursor
  } while (cursor !== null)
  return 0
}

/** `haraka --qstat`: the queue store's counters. */
export async function qstat(dir: string, io: V3Io): Promise<number> {
  io.out(`${JSON.stringify(await admin(dir, io, '/queue/stats'))}\n`)
  return 0
}

/** `haraka --qunstick [domain]`: retry now, everything or one destination domain. */
export async function qunstick(dir: string, domain: string | undefined, io: V3Io): Promise<number> {
  const query = domain ? `?domain=${encodeURIComponent(domain)}` : ''
  const r = (await admin(dir, io, `/queue/retry${query}`, 'POST')) as { retried: number }
  io.out(`retried ${r.retried}\n`)
  return 0
}

/** Where a v3 plugin was found: its path in the install, else `haraka/plugins/…` or the name of its package. */
function legacyFrom(root: string, file: string): string {
  const real = fs.realpathSync(file)
  const inInstall = path.relative(root, real)
  if (!inInstall.startsWith('..')) return inInstall
  const shipped = path.relative(fs.realpathSync(bundledPluginsDir), real)
  if (!shipped.startsWith('..')) return `haraka/plugins/${shipped}`
  return JSON.parse(fs.readFileSync(path.join(real, 'package.json'), 'utf8')).name
}

/**
 * `haraka -o`: config/plugins in run order, where each plugin was found and the hooks it registers. Loading a v3 plugin
 * runs its register(), as v3's `-o` did.
 */
export async function order(dir: string, io: V3Io): Promise<number> {
  const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, quiet())
  const raw = (await loader.raw('plugins', 'binary')) as Buffer | null | undefined
  await loader.close()
  const root = rootOf(dir)
  const builtins = await builtinPlugins(dir)
  const real = fs.realpathSync(root)
  const file = renameV3Plugins(parsePluginsFile(raw ? raw.toString('utf8') : ''), (t) => io.err(`${t}\n`))
  for (const binding of file.bindings) {
    const source = await resolvePlugin(binding, {
      root,
      builtins,
      ...v3Fallbacks,
    })
    const hooks =
      source.kind === 'native'
        ? Object.keys((source.definition as { hooks?: object }).hooks ?? {}).concat(
            'phase' in source.definition ? [String(source.definition.phase)] : [],
          )
        : Object.keys(loadLegacyPlugin(binding.plugin).hooks)
    const from =
      source.kind === 'native' ? (source.from === 'value' ? 'built-in' : source.from) : legacyFrom(real, source.path)
    io.out(`${binding.plugin.padEnd(32)} ${source.kind.padEnd(7)} ${from}\n    ${hooks.join(' ')}\n`)
  }
  return 0
}

const jsNames = (dir: string, prefix = ''): string[] => {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...jsNames(path.join(dir, e.name), `${prefix}${e.name}/`))
    else if (e.name.endsWith('.js')) out.push(`${prefix}${e.name.slice(0, -3)}`)
  }
  return out.sort()
}

/** `haraka -l`: built-in native plugins, the v3 plugins v4 ships, the install's plugins/ and npm plugins. */
export async function list(dir: string, io: V3Io): Promise<number> {
  const root = rootOf(dir)
  const npm = fs.existsSync(path.join(root, 'node_modules'))
    ? fs
        .readdirSync(path.join(root, 'node_modules'))
        .filter((n) => n.startsWith('haraka-plugin-'))
        .map((n) => n.slice(14))
    : []
  const builtins = (await builtinPlugins(dir)).map((d) => d.name)
  const groups: [string, string[]][] = [
    ['built-in (native)', builtins],
    // config/plugins loads the built-in of the same name, so that shipped v3 file is never run
    ['shipped v3 plugins', jsNames(bundledPluginsDir).filter((name) => !builtins.includes(name))],
    [`${path.join(root, 'plugins')}`, jsNames(path.join(root, 'plugins'))],
    [`${path.join(root, 'node_modules')} (haraka-plugin-*)`, npm],
  ]
  for (const [title, names] of groups) io.out(`${title}\n${names.map((n) => `\t${n}\n`).join('')}\n`)
  return 0
}

/** Flags that consume the next argv token as their value, so a value like `-t` is not mistaken for a command flag. */
const VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '--configs',
  '--ip',
  '--helo',
  '--ehlo',
  '--envfrom',
  '--envrcpt',
  '--message',
  '--skip-plugins',
  '--showformat',
])

/**
 * Dispatches v3 sub-CLIs that own their own option flags (`-p`/`--plugin` and `-t`/`--test`), returning `null` when
 * neither is present so `cli.ts` handles the rest.
 */
export async function dispatch(argv: readonly string[], io: V3Io): Promise<number | null> {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--') break
    if (arg === '-p' || arg === '--plugin' || arg.startsWith('--plugin=')) return runPluginCli(argv, io)
    if (arg === '-t' || arg === '--test' || arg.startsWith('--test=')) return runTestCli(argv, io)
    if (VALUE_FLAGS.has(arg)) i++
  }
  return null
}
