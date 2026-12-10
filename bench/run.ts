import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { defaults, runLoad } from './smtpgen/generate.ts'
import type { LoadOptions } from './smtpgen/session.ts'
import { holdIdle } from './smtpgen/idle.ts'
import { readSamples, rssAt, usageBetween } from './lib/perfstats.ts'
import { startServer, waitForBanner } from './lib/server.ts'
import { formatRun, verdict, type RunResult, type ScenarioResult } from './lib/report.ts'
import { v3Target, v4Target, type Target } from './lib/targets.ts'
import type { Writer } from '../tools/lib/process.ts'

export interface Scenario {
  name: string
  plugins: string
  load?: Partial<LoadOptions>
  idle?: { n: number; hold: number }
}

export interface ScenarioFile {
  warmup: number
  duration: number
  scenarios: Scenario[]
}

export interface RunOptions {
  warmup: number
  duration: number
  outDir: string
  /** ms to wait for the last once-a-second perfstats sample */
  settleMs?: number
  bannerTimeoutMs?: number
  /** runs the load; default the local generator, bench/ec2 runs it on another host */
  load?: typeof runLoad
}

export function machine(): Record<string, unknown> {
  const cpus = os.cpus()
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    nproc: cpus.length,
    cpu: cpus[0]?.model,
    mem_gb: Math.round(os.totalmem() / 2 ** 30),
    node: process.version,
    loadavg: os.loadavg().map((l) => Number(l.toFixed(2))),
  }
}

export async function runScenario(target: Target, scenario: Scenario, opt: RunOptions): Promise<ScenarioResult> {
  const base: ScenarioResult = { scenario: scenario.name, target: target.name, loadavg_1m: os.loadavg()[0] as number }
  const statsDir = path.resolve(opt.outDir, target.name, scenario.name)
  fs.rmSync(statsDir, { recursive: true, force: true })
  fs.mkdirSync(statsDir, { recursive: true })
  const prepared = target.prepare(scenario.plugins, statsDir)
  if ('unavailable' in prepared) return { ...base, unavailable: prepared.unavailable }
  const server = startServer(prepared.command)
  const settle = () => sleep(opt.settleMs ?? 1200)
  try {
    await waitForBanner(prepared.port, opt.bannerTimeoutMs ?? 20_000)
    if (scenario.idle) {
      const { n, hold } = scenario.idle
      await settle()
      const before = rssAt(readSamples(statsDir), Date.now())
      let during = 0
      const idle = await holdIdle(prepared.port, n, async () => {
        await sleep(hold * 1000)
        during = rssAt(readSamples(statsDir), Date.now())
      })
      const kb = idle.ready ? (during - before) / idle.ready / 1024 : undefined
      return { ...base, load: idle, metrics: kb === undefined ? {} : { rss_per_conn_kb: kb } }
    }
    const load: LoadOptions = { ...defaults, ...scenario.load, port: prepared.port }
    const run = opt.load ?? runLoad
    if (opt.warmup > 0) await run({ ...load, duration: opt.warmup })
    const from = Date.now()
    const result = await run({ ...load, duration: opt.duration })
    const to = Date.now()
    await settle()
    const usage = usageBetween(readSamples(statsDir), from, to + 1000)
    return {
      ...base,
      load: result,
      server: usage,
      metrics: {
        msgs_per_s: result.msgs_per_s,
        cpu_ms_per_msg: result.msgs ? usage.cpu_ms / result.msgs : undefined,
        p99_ms: result.tx_ms.p99 ?? undefined,
      },
    }
  } catch (err) {
    return { ...base, error: `${(err as Error).message}\n${server.output().slice(-2000)}` }
  } finally {
    await server.stop()
  }
}

export async function runBench(
  targets: Target[],
  scenarios: Scenario[],
  opt: RunOptions,
  log: Writer,
): Promise<RunResult> {
  const run: RunResult = { started: new Date().toISOString(), machine: machine(), results: [] }
  for (const scenario of scenarios) {
    for (const target of targets) {
      log.write(`bench: ${target.name} ${scenario.name}\n`)
      run.results.push(await runScenario(target, scenario, opt))
    }
  }
  return run
}

export const knownTargets: Record<string, () => Target> = { v3: () => v3Target(), v4: () => v4Target }

export async function main(argv: string[], out: Writer = process.stdout, targets = knownTargets): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      scenarios: { type: 'string', default: path.join(import.meta.dirname, 'scenarios.json') },
      targets: { type: 'string', default: 'v3,v4' },
      only: { type: 'string' },
      warmup: { type: 'string' },
      duration: { type: 'string' },
      out: { type: 'string', default: path.join(import.meta.dirname, 'results') },
      baseline: { type: 'string', multiple: true, default: [] },
    },
  })
  const file = JSON.parse(fs.readFileSync(values.scenarios, 'utf8')) as ScenarioFile
  const only = values.only?.split(',')
  const scenarios = file.scenarios.filter((s) => !only || only.includes(s.name))
  const chosen = values.targets.split(',').map((name) => {
    const make = targets[name]
    if (!make) throw new Error(`bench: unknown target ${name}`)
    return make()
  })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outDir = path.join(values.out, stamp)
  fs.mkdirSync(outDir, { recursive: true })
  const opt = {
    warmup: Number(values.warmup ?? file.warmup),
    duration: Number(values.duration ?? file.duration),
    outDir,
  }
  const run = await runBench(chosen, scenarios, opt, out)
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(run, null, 1)}\n`)
  const previous = values.baseline.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as RunResult)
  const v = verdict(run, previous)
  out.write(
    `${formatRun(run)}\n${v.ok ? 'bench: ok' : `bench: FAILED\n  ${v.reasons.join('\n  ')}`}\nresults: ${outDir}/result.json\n`,
  )
  return v.ok ? 0 : 1
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
