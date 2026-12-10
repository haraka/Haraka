import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import { defaults, runLoad } from '../smtpgen/generate.ts'
import { MAILBOX_PORT } from '../lib/ports.ts'
import { startServer, waitForBanner } from '../lib/server.ts'
import { v4Cli } from '../lib/v4.ts'
import { listenHost } from '../lib/v3.ts'
import { cpuSeconds, parseCpuTime } from '../outbound/v3.ts'

export interface MailboxOptions {
  readonly accounts: number
  readonly conns: number
  readonly size: number
  /** seconds of SMTP load */
  readonly duration: number
  readonly procs: number
  /** smtp.ini `nodes`: 0 one process, N (or `cpus`) workers sharing the supervisor's store processes */
  readonly nodes?: number | 'cpus'
  /** store-sqlite store processes (store.ini `[processes] count`) */
  readonly storeProcesses: number
  /** store.ini `[main] search`: `none` (default here) or the product default `fts5` (an index process per worker) */
  readonly search?: 'none' | 'fts5'
  /** deliver.ini `[main] concurrency`; unset keeps the server default */
  readonly deliverConcurrency?: number
  /** true: deliver.ini `[main] direct_local = true` (Lever 4) */
  readonly directLocal?: boolean
  /** false: queue.ini `fsync = false` */
  readonly queueFsync?: boolean
  /** false: store.ini `[main] fsync = false` */
  readonly storeFsync?: boolean
  readonly port: number
  /** give up waiting for delivery after this many ms */
  readonly drainMs: number
}

export interface MailboxResult {
  readonly accounts: number
  readonly nodes: number | 'cpus'
  readonly storeProcesses: number
  readonly search: string
  readonly accepted: number
  readonly delivered: number
  /** SMTP acceptance rate during the load */
  readonly smtp_msgs_per_s: number
  /** messages in the store per second, from the start of the load to the last delivery */
  readonly delivered_msgs_per_s: number
  /** CPU of the server and its store processes per delivered message */
  readonly cpu_ms_per_msg: number
  /** time from the end of the load to the last delivery */
  readonly drain_ms: number
  readonly errors: number
}

/** A v4 server with SMTP → queue → deliver → store-sqlite + blob-pack, `accounts` accounts user<i>@example.com. */
export function writeMailboxInstance(
  dir: string,
  o: Pick<
    MailboxOptions,
    | 'accounts'
    | 'port'
    | 'nodes'
    | 'storeProcesses'
    | 'search'
    | 'deliverConcurrency'
    | 'directLocal'
    | 'queueFsync'
    | 'storeFsync'
  >,
) {
  const config = path.join(dir, 'config')
  fs.mkdirSync(config, { recursive: true })
  const accounts = Array.from({ length: o.accounts }, (_, i) => ({
    login: `user${i}@example.com`,
    password: 'bench-password-1234',
  }))
  const files: Record<string, string> = {
    services: '@haraka/auth\nstore\nsmtp\ndeliver\n',
    plugins: '',
    me: 'bench.local\n',
    'log.ini': '[main]\nlevel=warn\nformat=text\n',
    'smtp.ini': `[main]\nnodes=${o.nodes ?? 0}\nidle_timeout=600s\n[listener:mx]\nhost=${listenHost()}\nport=${o.port}\ntls=none\nauth=none\n`,
    'http.ini': '[main]\nenabled=false\n',
    'queue.ini': `[main]\ndir=data/queue\n${o.queueFsync === false ? 'fsync=false\n' : ''}`,
    'store.ini': `[main]\ndriver=sqlite\nblob=pack\nsearch=${o.search ?? 'none'}\n${o.storeFsync === false ? 'fsync=false\n' : ''}[processes]\ncount=${o.storeProcesses}\n[sqlite]\ndir=data/accounts\n[pack]\ndir=data/pack\n[search]\ndir=data/search\n`,
    'auth.ini': '[directory]\npath=data/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n',
    'accounts.json': JSON.stringify({ domains: ['example.com'], accounts }),
    'deliver.ini': `[main]\ndirect_local=${o.directLocal === true}\n${o.deliverConcurrency ? `concurrency=${o.deliverConcurrency}\n` : ''}`,
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(config, name), text)
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"bench-mailbox","private":true,"type":"module"}\n')
}

/** Messages in every account database under `dir`, read without locking the writers. */
export function storedMessages(dir: string): number {
  let n = 0
  for (const file of fs.globSync('data/accounts/**/*.sqlite', { cwd: dir })) {
    const db = new DatabaseSync(path.join(dir, file), { readOnly: true })
    try {
      n += Number((db.prepare('SELECT count(*) AS n FROM message').get() as { n: number }).n)
    } finally {
      db.close()
    }
  }
  return n
}

/** CPU seconds of `pid` and all its descendants (the store and search processes). */
export function treeCpuSeconds(
  pid: number,
  psOutput = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,time=']).toString(),
  linux = process.platform === 'linux',
) {
  const rows = psOutput
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/) as [string, string, string])
  const tree = new Set([pid])
  for (let grew = true; grew; ) {
    grew = false
    for (const [p, pp] of rows) {
      if (tree.has(Number(pp)) && !tree.has(Number(p))) {
        tree.add(Number(p))
        grew = true
      }
    }
  }
  const own = ([p, , t]: [string, string, string]) => {
    if (!linux) return parseCpuTime(t)
    try {
      return cpuSeconds(Number(p), true)
    } catch {
      return 0 // exited since ps listed it, as ps itself has
    }
  }
  return rows.filter(([p]) => tree.has(Number(p))).reduce((sum, row) => sum + own(row), 0)
}

async function waitFor(dir: string, count: number, deadline: number): Promise<number> {
  for (;;) {
    const n = storedMessages(dir)
    if (n >= count || performance.now() > deadline) return n
    await sleep(50)
  }
}

/** One measured run on a fresh instance: a short warm-up creates the accounts, then `duration` seconds of load. */
export async function runMailbox(
  o: MailboxOptions,
  cli = v4Cli,
  bannerMs = 30_000,
  run: typeof runLoad = runLoad,
): Promise<MailboxResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-mailbox-'))
  writeMailboxInstance(dir, o)
  const server = startServer({ command: process.execPath, args: [cli, '-c', dir], cwd: dir })
  try {
    await waitForBanner(o.port, bannerMs)
    const load = {
      ...defaults,
      port: o.port,
      conns: o.conns,
      msgs: 100,
      size: o.size,
      procs: o.procs,
      rcpts: o.accounts,
    }
    const warm = await run({ ...load, conns: Math.min(o.conns, o.accounts), duration: 0.5 })
    const base = await waitFor(dir, warm.msgs, performance.now() + o.drainMs)
    const pid = server.child.pid as number
    const cpu0 = treeCpuSeconds(pid)
    const t0 = performance.now()
    const result = await run({ ...load, duration: o.duration })
    const loadEnd = performance.now()
    const stored = (await waitFor(dir, base + result.msgs, loadEnd + o.drainMs)) - base
    const t1 = performance.now()
    const cpu = treeCpuSeconds(pid) - cpu0
    return {
      accounts: o.accounts,
      nodes: o.nodes ?? 0,
      storeProcesses: o.storeProcesses,
      search: o.search ?? 'none',
      accepted: result.msgs,
      delivered: stored,
      smtp_msgs_per_s: result.msgs_per_s,
      delivered_msgs_per_s: (stored * 1000) / (t1 - t0),
      cpu_ms_per_msg: stored ? (cpu * 1000) / stored : 0,
      drain_ms: t1 - loadEnd,
      errors: result.errors + (result.msgs - stored),
    }
  } catch (err) {
    throw new Error(`${(err as Error).message}\n${server.output().slice(-2000)}`)
  } finally {
    await server.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * `node bench/mailbox/run.ts [--accounts 1] [--duration 10] [--conns 50] [--size 4096] [--nodes 0|N|cpus]
 * [--store-processes 2] [--search none|fts5] [--port 24700]`
 */
export async function main(argv: string[], out = process.stdout): Promise<MailboxResult> {
  const { values } = parseArgs({
    args: argv,
    options: {
      accounts: { type: 'string', default: '1' },
      conns: { type: 'string', default: '50' },
      size: { type: 'string', default: '4096' },
      duration: { type: 'string', default: '10' },
      procs: { type: 'string', default: '2' },
      nodes: { type: 'string', default: '0' },
      'store-processes': { type: 'string', default: '2' },
      search: { type: 'string', default: 'none' },
      'deliver-concurrency': { type: 'string' },
      'direct-local': { type: 'boolean', default: false },
      'queue-fsync': { type: 'string', default: 'true' },
      'store-fsync': { type: 'string', default: 'true' },
      port: { type: 'string', default: String(MAILBOX_PORT) },
      'drain-ms': { type: 'string', default: '120000' },
    },
  })
  const r = await runMailbox({
    accounts: Number(values.accounts),
    conns: Number(values.conns),
    size: Number(values.size),
    duration: Number(values.duration),
    procs: Number(values.procs),
    nodes: values.nodes === 'cpus' ? 'cpus' : Number(values.nodes),
    storeProcesses: Number(values['store-processes']),
    search: values.search === 'fts5' ? 'fts5' : 'none',
    ...(values['deliver-concurrency'] ? { deliverConcurrency: Number(values['deliver-concurrency']) } : {}),
    directLocal: values['direct-local'],
    queueFsync: values['queue-fsync'] !== 'false',
    storeFsync: values['store-fsync'] !== 'false',
    port: Number(values.port),
    drainMs: Number(values['drain-ms']),
  })
  out.write(`${JSON.stringify(r)}\n`)
  return r
}

if (import.meta.main) await main(process.argv.slice(2))
