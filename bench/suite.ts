import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { docker, runDetached } from '../conformance/lib/docker.ts'
import { withoutCoverage } from '../conformance/lib/spawn.ts'
import { fetchTests, imaptestArgs, stressClasses } from '../conformance/imaptest/run.ts'
import type { Writer } from '../tools/lib/process.ts'
import { runMailbox } from './mailbox/run.ts'
import { sshLoad } from './ec2/remote.ts'
import type { runLoad } from './smtpgen/generate.ts'
import { main as outbound } from './outbound/run.ts'
import { runScenario, machine, type ScenarioFile } from './run.ts'
import { IMAP_PERF_PORT, MAILBOX_PORT } from './lib/ports.ts'
import { v3Target, type Target } from './lib/targets.ts'
import { v4Target } from './lib/v4.ts'

export const areas = ['smtp', 'outbound', 'mailbox', 'imap', 'imaptest'] as const
export type Area = (typeof areas)[number]

/** One measurement: a metric set for one scenario, target and repetition. */
export interface Sample {
  readonly area: Area
  readonly scenario: string
  readonly target: string
  readonly rep: number
  readonly metrics: Readonly<Record<string, number>>
  readonly error?: string
}

export interface SuiteOptions {
  readonly reps: number
  readonly areas: readonly Area[]
  readonly outDir: string
  /** SMTP scenarios (`--only` filters bench/scenarios.json) and their warm-up/duration seconds */
  readonly smtp: ScenarioFile
  readonly outboundMessages: number
  readonly mailboxSeconds: number
  readonly imapMessages: number
  /** kept 100k mailbox: built once (~10 min), reused by later runs */
  readonly imapData: string
  readonly imaptestSecs: number
  /** runs the SMTP load; default the local generator (bench/ec2: `sshLoad`, the generator on another host) */
  readonly load?: typeof runLoad
}

export interface Context {
  readonly opt: SuiteOptions
  readonly log: Writer
}

/** Each area runs once per repetition (`perRep`) or once for the whole suite with its own repeats. */
export interface AreaRunner {
  readonly perRep: boolean
  run(ctx: Context, rep: number): Promise<Sample[]>
}

export interface Stat {
  readonly median: number
  readonly min: number
  readonly max: number
  readonly n: number
}

export function stat(values: readonly number[]): Stat {
  const v = [...values].sort((a, b) => a - b)
  const mid = v.length >> 1
  const median = v.length % 2 ? (v[mid] as number) : ((v[mid - 1] as number) + (v[mid] as number)) / 2
  return { median, min: v[0] as number, max: v[v.length - 1] as number, n: v.length }
}

export interface SummaryRow extends Stat {
  readonly area: Area
  readonly scenario: string
  readonly target: string
  readonly metric: string
}

export function summarise(samples: readonly Sample[]): SummaryRow[] {
  const groups = new Map<string, { key: Omit<SummaryRow, keyof Stat>; values: number[] }>()
  for (const s of samples) {
    for (const [metric, value] of Object.entries(s.metrics)) {
      if (!Number.isFinite(value)) continue
      const id = `${s.area}\0${s.scenario}\0${s.target}\0${metric}`
      const g = groups.get(id) ?? { key: { area: s.area, scenario: s.scenario, target: s.target, metric }, values: [] }
      g.values.push(value)
      groups.set(id, g)
    }
  }
  return [...groups.values()].map((g) => ({ ...g.key, ...stat(g.values) }))
}

const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(0) : Math.abs(n) >= 1 ? n.toFixed(2) : n.toFixed(3))

/** Markdown: one row per area/scenario/metric, one `median (min–max)` column per target. */
export function formatSummary(rows: readonly SummaryRow[], samples: readonly Sample[], machines: object[]): string {
  const targets = [...new Set(rows.map((r) => r.target))]
  const lines = [
    '# Bench suite',
    '',
    ...machines.map((m) => `- machine: \`${JSON.stringify(m)}\``),
    '',
    `| area | scenario | metric | ${targets.join(' | ')} |`,
    `| --- | --- | --- | ${targets.map(() => '---').join(' | ')} |`,
  ]
  const keys = [...new Set(rows.map((r) => `${r.area}\0${r.scenario}\0${r.metric}`))]
  for (const key of keys) {
    const [area, scenario, metric] = key.split('\0') as [string, string, string]
    const cells = targets.map((t) => {
      const r = rows.find((x) => x.area === area && x.scenario === scenario && x.metric === metric && x.target === t)
      return r ? `${fmt(r.median)} (${fmt(r.min)}–${fmt(r.max)}, n=${r.n})` : ''
    })
    lines.push(`| ${area} | ${scenario} | ${metric} | ${cells.join(' | ')} |`)
  }
  const errors = samples.filter((s) => s.error)
  if (errors.length) {
    lines.push('', '## Errors', '')
    for (const e of errors) lines.push(`- ${e.area} ${e.scenario} ${e.target} rep ${e.rep}: ${e.error?.split('\n')[0]}`)
  }
  return `${lines.join('\n')}\n`
}

type Exec = (cmd: string, args: string[]) => string
export const execText: Exec = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  } catch {
    return ''
  }
}

/** Machine facts plus what else is running: load, the busiest processes, Docker containers. */
export function machineInfo(exec: Exec = execText): Record<string, unknown> {
  const top = exec('ps', ['-A', '-r', '-o', 'pcpu=,comm='])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((l) => l.replace(/ \/.*\//, ' '))
  const containers = exec('docker', ['ps', '--format', '{{.Names}}']).split('\n').filter(Boolean)
  return { ...machine(), at: new Date().toISOString(), top, containers }
}

/** v3 and v4 alternate which one goes first, so drift in machine load hits both. */
export const order = <T>(items: readonly T[], rep: number): T[] => (rep % 2 ? [...items].reverse() : [...items])

export function smtpRunner(targets: () => Target[] = () => [v3Target(), v4Target()]): AreaRunner {
  return {
    perRep: true,
    async run({ opt, log }, rep) {
      const out: Sample[] = []
      const ts = targets()
      for (const scenario of opt.smtp.scenarios) {
        for (const target of order(ts, rep)) {
          log.write(`suite: smtp ${scenario.name} ${target.name} rep ${rep}\n`)
          const r = await runScenario(target, scenario, {
            warmup: opt.smtp.warmup,
            duration: opt.smtp.duration,
            outDir: path.join(opt.outDir, 'smtp', `rep${rep}`),
            ...(opt.load ? { load: opt.load } : {}),
          })
          const server = r.server as { eld_p99_ms?: number; rss_max_mb?: number } | undefined
          const metrics = Object.fromEntries(
            Object.entries({ ...r.metrics, eld_p99_ms: server?.eld_p99_ms, rss_max_mb: server?.rss_max_mb }).filter(
              ([, v]) => v !== undefined,
            ),
          )
          out.push({
            area: 'smtp',
            scenario: scenario.name,
            target: target.name,
            rep,
            metrics: { ...metrics, loadavg_1m: r.loadavg_1m ?? 0 },
            ...(r.error || r.unavailable ? { error: r.error ?? r.unavailable } : {}),
          })
        }
      }
      return out
    },
  }
}

type OutboundRun = typeof outbound
export function outboundRunner(run: OutboundRun = outbound): AreaRunner {
  const variants = [
    { target: 'v3', scenario: 'fs-queue', argv: ['--only', 'v3'] },
    { target: 'v4', scenario: 'fs-queue', argv: ['--only', 'v4', '--queue', 'fs'] },
    // like for like with v3's queue, which never fsyncs; v4 ships with fsync on
    { target: 'v4', scenario: 'fs-queue-nofsync', argv: ['--only', 'v4', '--queue', 'fs-nofsync'] },
    { target: 'v4', scenario: 'memory-queue', argv: ['--only', 'v4', '--queue', 'memory'] },
  ]
  return {
    perRep: true,
    async run({ opt, log }, rep) {
      const out: Sample[] = []
      for (const v of order(variants, rep)) {
        log.write(`suite: outbound ${v.scenario} ${v.target} rep ${rep}\n`)
        const base = { area: 'outbound' as const, scenario: v.scenario, target: v.target, rep }
        try {
          const [r] = await run(['--messages', String(opt.outboundMessages), ...v.argv])
          if (r) out.push({ ...base, metrics: { msgs_per_s: r.msgPerSec, cpu_ms_per_msg: r.cpuMsPerMsg } })
        } catch (err) {
          out.push({ ...base, metrics: {}, error: (err as Error).message })
        }
      }
      return out
    },
  }
}

export function mailboxRunner(run: typeof runMailbox = runMailbox, port = MAILBOX_PORT): AreaRunner {
  // queue fsync off: a diagnostic row that shows what the queue's device flushes cost (v4 ships with fsync on)
  const variants = [1, 8].flatMap((accounts) => [
    { accounts, queueFsync: true, scenario: `${accounts}-account` },
    { accounts, queueFsync: false, scenario: `${accounts}-account-queue-nofsync` },
  ])
  return {
    perRep: true,
    async run({ opt, log }, rep) {
      const out: Sample[] = []
      for (const v of order(variants, rep)) {
        log.write(`suite: mailbox ${v.scenario} rep ${rep}\n`)
        const base = { area: 'mailbox' as const, scenario: v.scenario, target: 'v4', rep }
        try {
          const r = await run(
            {
              accounts: v.accounts,
              conns: 50,
              size: 4096,
              duration: opt.mailboxSeconds,
              procs: 2,
              storeProcesses: 2,
              queueFsync: v.queueFsync,
              port,
              drainMs: 300_000,
            },
            undefined,
            undefined,
            opt.load,
          )
          const { delivered_msgs_per_s, smtp_msgs_per_s, cpu_ms_per_msg, drain_ms, errors } = r
          out.push({ ...base, metrics: { delivered_msgs_per_s, smtp_msgs_per_s, cpu_ms_per_msg, drain_ms, errors } })
        } catch (err) {
          out.push({ ...base, metrics: {}, error: (err as Error).message })
        }
      }
      return out
    },
  }
}

interface PerfReportLike {
  readonly commands: readonly {
    readonly name: string
    readonly runs: readonly {
      readonly ms: number
      readonly cpuMs: number
      readonly loop: { readonly lagMaxMs: number }
    }[]
  }[]
  readonly memory: { readonly idlePerSession: { readonly rssBytes: number; readonly heapBytes: number } }
  readonly budgets: readonly { readonly name: string; readonly pass: boolean }[]
}

/** conformance/imap/perf.ts's report as samples: one per command run, plus idle-session memory and budget passes. */
export function imapSamples(report: PerfReportLike): Sample[] {
  const out: Sample[] = []
  for (const c of report.commands) {
    for (const [rep, r] of c.runs.entries()) {
      out.push({
        area: 'imap',
        scenario: c.name,
        target: 'v4',
        rep,
        metrics: { wall_ms: r.ms, cpu_ms: r.cpuMs, block_ms: r.loop.lagMaxMs },
      })
    }
  }
  const idle = report.memory.idlePerSession
  out.push({
    area: 'imap',
    scenario: 'idle-session',
    target: 'v4',
    rep: 0,
    metrics: { rss_kb: idle.rssBytes / 1024, heap_kb: idle.heapBytes / 1024 },
  })
  const failed = report.budgets.filter((b) => !b.pass).map((b) => b.name)
  out.push({
    area: 'imap',
    scenario: 'budgets',
    target: 'v4',
    rep: 0,
    metrics: { failed: failed.length },
    ...(failed.length ? { error: `budgets missed: ${failed.join(', ')}` } : {}),
  })
  return out
}

/** Runs a node script and resolves with its stdout; rejects on a non-zero exit. */
export function nodeOutput(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.once('exit', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`${args[0]} exited ${code}: ${stderr.slice(-2000)}`)),
    )
  })
}

export function imapRunner(run = nodeOutput): AreaRunner {
  return {
    perRep: false,
    async run({ opt, log }) {
      log.write(`suite: imap ${opt.imapMessages} messages (${opt.reps} runs per command)\n`)
      const perf = path.join(import.meta.dirname, '..', 'conformance', 'imap', 'perf.ts')
      const args = [perf, '--messages', String(opt.imapMessages), '--store', 'sqlite', '--search', 'fts5']
      args.push('--data', opt.imapData, '--keep', '--repeat', String(opt.reps), '--port', String(IMAP_PERF_PORT))
      args.push('--idle-sessions', '1000', '--selected-sessions', '10')
      try {
        const text = await run(args)
        fs.writeFileSync(path.join(opt.outDir, 'imap-perf.json'), text)
        return imapSamples(JSON.parse(text) as PerfReportLike)
      } catch (err) {
        return [{ area: 'imap', scenario: 'perf', target: 'v4', rep: 0, metrics: {}, error: (err as Error).message }]
      }
    },
  }
}

/** imaptest stress output: commands in the Totals row and the error lines. */
export function parseStress(text: string, secs: number): Record<string, number> {
  const totals = text.split('Totals:')[1]?.split('\n') ?? []
  const row = totals.find((l) => /^\s*\d+(\s+\d+)+\s*$/.test(l)) ?? ''
  const commands = row
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .reduce((a, b) => a + Number(b), 0)
  const errors = Object.values(stressClasses(text)).reduce((a, b) => a + b, 0)
  return { commands, commands_per_s: commands / secs, errors }
}

export interface ImapServer {
  readonly port: number
  stop(): Promise<void>
}

/** conformance/imap/server.ts on sqlite + FTS5, port 0, its own data dir. */
export async function startImapServer(): Promise<ImapServer> {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'p-perf-imaptest-'))
  const script = path.join(import.meta.dirname, '..', 'conformance', 'imap', 'server.ts')
  const args = [script, '--port', '0', '--lmtp-port', '0', '--store', 'sqlite', '--search', 'fts5']
  args.push('--data', data, '--level', 'warn')
  // SIGKILLed at stop: no coverage file to lose
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: withoutCoverage(process.env) })
  const port = await new Promise<number>((resolve, reject) => {
    let buf = ''
    child.stdout.on('data', (d) => {
      buf += d
      const m = buf.match(/"imapPort":(\d+)/)
      if (m) resolve(Number(m[1]))
    })
    child.once('exit', (code) => reject(new Error(`imap server exited ${code}`)))
  })
  return {
    port,
    stop: async () => {
      const exited = new Promise((r) => child.once('exit', r))
      child.kill('SIGKILL')
      await exited
      fs.rmSync(data, { recursive: true, force: true })
    },
  }
}

export interface ImaptestDeps {
  readonly start: () => Promise<ImapServer>
  /** runs the stress container and returns its output */
  readonly stress: (port: number, secs: number) => Promise<string>
}

/** imaptest in a container here, or (bench/ec2) on the load generator host over ssh */
export const dockerStress = async (
  port: number,
  secs: number,
  remote?: { target: string; serverHost: string },
): Promise<string> => {
  const tests = await fetchTests(path.join(import.meta.dirname, '..', 'conformance', 'work', 'imaptest-src'))
  const args = imaptestArgs({
    host: remote?.serverHost ?? 'host.docker.internal',
    port,
    user: 'imaptest',
    pass: 'pass',
    testsDir: tests,
    mode: 'stress',
    clients: 10,
    secs,
  }).slice(2)
  if (remote) {
    const run = `docker run --rm --network host ${args.slice(0, 2).join(' ')} ${args.slice(2).join(' ')} 2>&1`
    const { stdout } = await promisify(execFile)('ssh', [remote.target, run], { maxBuffer: 64 * 2 ** 20 })
    return stdout
  }
  const c = await runDetached('p-perf-imaptest', args)
  try {
    await docker(['wait', c.name])
    // imaptest reports on stdout and its error lines on stderr
    const { stdout, stderr } = await promisify(execFile)('docker', ['logs', c.name], { maxBuffer: 64 * 2 ** 20 })
    return `${stdout}${stderr}`
  } finally {
    await c.stop()
  }
}

export function imaptestRunner(deps: ImaptestDeps = { start: startImapServer, stress: dockerStress }): AreaRunner {
  return {
    perRep: false,
    async run({ opt, log }) {
      log.write(`suite: imaptest stress, 10 clients, ${opt.imaptestSecs} s\n`)
      const server = await deps.start()
      try {
        const text = await deps.stress(server.port, opt.imaptestSecs)
        fs.writeFileSync(path.join(opt.outDir, 'imaptest-stress.out'), text)
        const metrics = parseStress(text, opt.imaptestSecs)
        return [{ area: 'imaptest', scenario: 'stress-10-clients', target: 'v4', rep: 0, metrics }]
      } catch (err) {
        return [
          {
            area: 'imaptest',
            scenario: 'stress-10-clients',
            target: 'v4',
            rep: 0,
            metrics: {},
            error: (err as Error).message,
          },
        ]
      } finally {
        await server.stop()
      }
    },
  }
}

/** `remote`: the load generator host (bench/ec2) for SMTP load and imaptest */
export const defaultRunners = (remote?: { target: string; serverHost: string }): Record<Area, AreaRunner> => ({
  smtp: smtpRunner(),
  outbound: outboundRunner(),
  mailbox: mailboxRunner(),
  imap: imapRunner(),
  imaptest: imaptestRunner({ start: startImapServer, stress: (port, secs) => dockerStress(port, secs, remote) }),
})

export interface SuiteResult {
  readonly machine: object[]
  readonly samples: Sample[]
  readonly summary: SummaryRow[]
}

/** Repetitions outermost, so each area's runs spread over the whole suite; the once-only areas run last. */
export async function runSuite(
  opt: SuiteOptions,
  runners: Record<Area, AreaRunner>,
  log: Writer,
  info: () => object = machineInfo,
): Promise<SuiteResult> {
  fs.mkdirSync(opt.outDir, { recursive: true })
  const machines = [info()]
  const samples: Sample[] = []
  const save = () => fs.writeFileSync(path.join(opt.outDir, 'samples.json'), `${JSON.stringify(samples, null, 1)}\n`)
  const ctx = { opt, log }
  for (let rep = 0; rep < opt.reps; rep++) {
    for (const area of opt.areas.filter((a) => runners[a].perRep)) {
      samples.push(...(await runners[area].run(ctx, rep)))
      save()
    }
  }
  for (const area of opt.areas.filter((a) => !runners[a].perRep)) {
    samples.push(...(await runners[area].run(ctx, 0)))
    save()
  }
  machines.push(info())
  const summary = summarise(samples)
  fs.writeFileSync(path.join(opt.outDir, 'machine.json'), `${JSON.stringify(machines, null, 1)}\n`)
  fs.writeFileSync(path.join(opt.outDir, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`)
  fs.writeFileSync(path.join(opt.outDir, 'summary.md'), formatSummary(summary, samples, machines))
  return { machine: machines, samples, summary }
}

/**
 * `node bench/suite.ts [--reps 5] [--areas smtp,outbound,mailbox,imap,imaptest] [--only <smtp scenarios>]`:
 * the whole v3/v4 comparison into bench/results/<timestamp>/ (summary.md, summary.json, samples.json, machine.json).
 */
export async function main(
  argv: string[],
  log: Writer = process.stdout,
  runners?: Record<Area, AreaRunner>,
): Promise<SuiteResult> {
  const here = import.meta.dirname
  const { values } = parseArgs({
    args: argv,
    options: {
      reps: { type: 'string', default: '5' },
      areas: { type: 'string', default: areas.join(',') },
      only: { type: 'string' },
      warmup: { type: 'string' },
      duration: { type: 'string' },
      'outbound-messages': { type: 'string', default: '2000' },
      'mailbox-seconds': { type: 'string', default: '10' },
      'imap-messages': { type: 'string', default: '100000' },
      'imap-data': { type: 'string', default: path.join(here, '..', '.work', 'imap-100k') },
      'imaptest-secs': { type: 'string', default: '300' },
      out: { type: 'string', default: path.join(here, 'results') },
      /** bench/ec2: `user@host` of the load generator, the servers' address seen from it, the tree path there */
      loadgen: { type: 'string' },
      'server-host': { type: 'string' },
      'remote-tree': { type: 'string', default: path.join(here, '..') },
    },
  })
  const remote = values.loadgen ? { target: values.loadgen, serverHost: values['server-host'] ?? '' } : undefined
  const chosen = values.areas.split(',') as Area[]
  for (const a of chosen) if (!areas.includes(a)) throw new Error(`suite: unknown area ${a}`)
  const file = JSON.parse(fs.readFileSync(path.join(here, 'scenarios.json'), 'utf8')) as ScenarioFile
  const only = values.only?.split(',')
  const smtp = {
    warmup: Number(values.warmup ?? file.warmup),
    duration: Number(values.duration ?? file.duration),
    scenarios: file.scenarios.filter((s) => !only || only.includes(s.name)),
  }
  const outDir = path.join(values.out, new Date().toISOString().replace(/[:.]/g, '-'))
  const result = await runSuite(
    {
      reps: Number(values.reps),
      areas: chosen,
      outDir,
      smtp,
      outboundMessages: Number(values['outbound-messages']),
      mailboxSeconds: Number(values['mailbox-seconds']),
      imapMessages: Number(values['imap-messages']),
      imapData: values['imap-data'],
      imaptestSecs: Number(values['imaptest-secs']),
      ...(remote ? { load: sshLoad(remote.target, values['remote-tree'], remote.serverHost) } : {}),
    },
    runners ?? defaultRunners(remote),
    log,
  )
  log.write(`suite: ${outDir}/summary.md\n`)
  return result
}

if (import.meta.main) await main(process.argv.slice(2))
