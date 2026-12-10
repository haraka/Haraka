import childProcess, { type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'

/**
 * A child SIGKILLed while NODE_V8_COVERAGE is set can leave an empty coverage file, and node:test then drops the whole
 * report. Loaded into every Node process of a coverage run (`--import` in NODE_OPTIONS), this records
 * each SIGKILL aimed at a live child that inherited NODE_V8_COVERAGE, so the gate can fail and name the spawn site.
 */
// Symbol.for and a global slot: the preload and a test may load this file as two module instances
const COVERED = Symbol.for('haraka.coverageChild')
const STATE = Symbol.for('haraka.killGuard')
const slot = globalThis as Record<symbol, { installed: boolean; report: string } | undefined>
slot[STATE] ??= { installed: false, report: '' }
const state = slot[STATE]

type Tagged = ChildProcess & { [COVERED]?: string }

/**
 * What Node gives the child: an `env` without the key still gets the parent's value (child_process
 * `copyProcessEnvToEnv`); only an own, empty value turns coverage off.
 */
export const inheritsCoverage = (env: NodeJS.ProcessEnv | undefined): boolean =>
  Boolean(env && Object.hasOwn(env, 'NODE_V8_COVERAGE') ? env.NODE_V8_COVERAGE : process.env.NODE_V8_COVERAGE)

const isKill = (signal: unknown) => signal === 'SIGKILL' || signal === 9

/** The options argument of spawn/fork/execFile/exec: the first plain object after the command. */
function optionsOf(args: readonly unknown[]): { env?: NodeJS.ProcessEnv } | undefined {
  for (const a of args.slice(1)) {
    if (a && typeof a === 'object' && !Array.isArray(a)) return a as { env?: NodeJS.ProcessEnv }
  }
  return undefined
}

/** Patches once per process; a later call only moves the report (tests of the guard), returning the previous one. */
export function installKillGuard(report: string): string {
  const previous = state.report
  state.report = report
  if (state.installed) return previous
  state.installed = true
  const live = new Map<number, string>()
  const record = (target: string) =>
    fs.appendFileSync(
      state.report,
      `[pid ${process.pid}] SIGKILL to ${target}, which inherited NODE_V8_COVERAGE\n${new Error('spawned/killed here').stack}\n\n`,
    )
  const cp = childProcess as unknown as Record<string, (...args: unknown[]) => Tagged>
  for (const name of ['spawn', 'fork', 'execFile', 'exec']) {
    const original = cp[name] as (...args: unknown[]) => Tagged
    cp[name] = function (this: unknown, ...args: unknown[]): Tagged {
      const child = original.apply(this, args)
      if (inheritsCoverage(optionsOf(args)?.env) && child.pid !== undefined) {
        const where = (new Error().stack ?? '').split('\n').slice(2, 7).join('\n')
        const what = `${name}(${String(args[0])}) pid ${child.pid}, spawned\n${where}\n  and killed`
        child[COVERED] = what
        live.set(child.pid, what)
        const pid = child.pid
        child.once('exit', () => live.delete(pid))
      }
      return child
    }
    // util.promisify(execFile/exec) resolves { stdout, stderr } through this symbol; keep that shape, and the child
    const custom = (original as unknown as Record<symbol, unknown>)[promisify.custom]
    if (custom) {
      const wrapped = cp[name] as (...args: unknown[]) => Tagged
      ;(wrapped as unknown as Record<symbol, unknown>)[promisify.custom] = (...args: unknown[]) => {
        let child: Tagged | undefined
        const p = new Promise((resolve, reject) => {
          child = wrapped(...args, (err: (Error & Record<string, unknown>) | null, stdout: unknown, stderr: unknown) =>
            err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr }),
          )
        })
        return Object.assign(p, { child })
      }
    }
  }
  const proto = (childProcess.ChildProcess as unknown as { prototype: Tagged }).prototype
  const kill = proto.kill
  proto.kill = function (this: Tagged, signal?: NodeJS.Signals | number) {
    if (isKill(signal) && this[COVERED] && this.exitCode === null && this.signalCode === null) record(this[COVERED])
    return kill.call(this, signal)
  }
  const processKill = process.kill.bind(process)
  process.kill = (pid: number, signal?: string | number) => {
    const what = live.get(pid) ?? live.get(-pid)
    if (isKill(signal) && what) record(pid < 0 ? `the process group of ${what}` : what)
    return processKill(pid, signal)
  }
  syncBuiltinESMExports()
  return previous
}

if (process.env.HARAKA_KILL_GUARD) installKillGuard(process.env.HARAKA_KILL_GUARD)
