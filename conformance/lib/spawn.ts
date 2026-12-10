import { spawn, type ChildProcess } from 'node:child_process'

export interface ServerCommand {
  command: string
  args: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface Spawned<E> {
  child: ChildProcess
  endpoints: E
  output: () => string
}

/**
 * Starts a server under test. It reports readiness with `{ "ready": true, ...endpoints }`, either as an IPC message
 * (Node servers: process.send) or as one JSON line on stdout (anything else).
 */
/**
 * Servers under test are often SIGKILLed. A killed child that inherited NODE_V8_COVERAGE can leave an empty coverage
 * file, which makes node:test drop the whole report (seen 2026-11-28), so they run without coverage. Deleting the
 * variable is not enough: Node copies NODE_V8_COVERAGE from the parent into any `env` that lacks it
 * (child_process `copyProcessEnvToEnv`); an empty value is kept and turns coverage off.
 */
export function withoutCoverage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, NODE_V8_COVERAGE: '' }
}

export function spawnServer<E>(cmd: ServerCommand, timeoutMs = 20_000): Promise<Spawned<E>> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.command, cmd.args, {
      cwd: cmd.cwd,
      env: withoutCoverage({ ...process.env, ...cmd.env }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let output = ''
    let settled = false
    const done = (err: Error | null, endpoints?: E) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        child.kill('SIGKILL')
        reject(err)
      } else resolve({ child, endpoints: endpoints as E, output: () => output })
    }
    const timer = setTimeout(
      () => done(new Error(`server not ready after ${timeoutMs} ms: ${output.slice(-1000)}`)),
      timeoutMs,
    )
    const ready = (m: unknown) => {
      if (m && typeof m === 'object' && (m as { ready?: unknown }).ready === true) {
        const endpoints = { ...(m as Record<string, unknown>) }
        delete endpoints.ready
        done(null, endpoints as E)
      }
    }
    child.on('message', ready)
    child.stdout?.on('data', (d: Buffer) => {
      output += d
      for (const line of d.toString().split('\n')) {
        if (!line.startsWith('{')) continue
        try {
          ready(JSON.parse(line))
        } catch {
          // not the ready line
        }
      }
    })
    child.stderr?.on('data', (d: Buffer) => (output += d))
    child.on('error', (err) => done(err))
    child.on('exit', (code, signal) =>
      done(new Error(`server exited (${code ?? signal}) before ready: ${output.slice(-1000)}`)),
    )
  })
}

/** SIGKILL, resolved once the process is gone */
export async function killHard(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((r) => child.once('exit', r))
  child.kill('SIGKILL')
  await exited
}
