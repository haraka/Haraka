import { execFile, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** `bin` is injectable so the runners are testable without Docker */
export async function docker(args: string[], bin = 'docker'): Promise<string> {
  const { stdout } = await exec(bin, args, { maxBuffer: 256 * 2 ** 20 })
  return stdout
}

export interface Container {
  /** The unique name the container runs under; use it for `docker exec`, `logs`, `port`, `restart`. */
  readonly name: string
  stop(): Promise<void>
}

/**
 * Every container carries its owner's host and pid, so a later run can remove the ones a killed process left behind.
 * The host matters when one daemon serves several pid namespaces (a CI container sharing the host's Docker socket).
 */
const OWNER = 'haraka-v4.test-owner'
const owner = (pid = process.pid) => `${os.hostname()}/${pid}`

/** `<base>-<worktree>-<pid>-<random>`: several agents run `npm run ci` at once against one Docker daemon. */
export function containerName(base: string, cwd = process.cwd(), pid = process.pid): string {
  const tree = path.basename(cwd).replace(/[^a-zA-Z0-9_.-]/g, '_')
  return `${base}-${tree}-${pid}-${randomBytes(3).toString('hex')}`
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Removes test containers whose owning process is gone (SIGKILL and crashes skip the exit hook). */
export async function reapOrphans(bin = 'docker'): Promise<string[]> {
  const out = await docker(
    ['ps', '-a', '--filter', `label=${OWNER}`, '--format', `{{.Names}} {{.Label "${OWNER}"}}`],
    bin,
  )
  const host = `${os.hostname()}/`
  const orphans = out
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter(([name, by]) => name && by?.startsWith(host) && !alive(Number(by.slice(host.length))))
    .map(([name]) => name as string)
  if (orphans.length) await docker(['rm', '-f', ...orphans], bin).catch(() => '')
  return orphans
}

const live = new Map<string, string>()

function removeLive(): void {
  for (const [name, bin] of live) spawnSync(bin, ['rm', '-f', name], { stdio: 'ignore' })
  live.clear()
}

const onSignal = (signal: NodeJS.Signals) => {
  removeLive()
  process.kill(process.pid, signal)
}

function track(name: string, bin: string): void {
  if (live.size === 0) {
    process.once('exit', removeLive)
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }
  live.set(name, bin)
}

function untrack(name: string): void {
  live.delete(name)
  if (live.size) return
  process.off('exit', removeLive)
  process.off('SIGINT', onSignal)
  process.off('SIGTERM', onSignal)
}

/**
 * A black-box container (07 §10a.3: reference servers run only as containers), under a unique name. It is removed by
 * `stop()`, at process exit, on SIGINT/SIGTERM, and otherwise by the next run's `reapOrphans`.
 */
export async function runDetached(base: string, args: string[], bin = 'docker'): Promise<Container> {
  await reapOrphans(bin).catch(() => [])
  const name = containerName(base)
  track(name, bin)
  try {
    await docker(['run', '-d', '--name', name, '--label', `${OWNER}=${owner()}`, ...args], bin)
  } catch (err) {
    await docker(['rm', '-f', name], bin).catch(() => '')
    untrack(name)
    throw err
  }
  return {
    name,
    stop: async () => {
      untrack(name)
      await docker(['rm', '-f', name], bin)
    },
  }
}
