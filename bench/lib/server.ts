import { spawn, type ChildProcess } from 'node:child_process'
import { waitForGreeting } from '../../tools/lib/net.ts'
import { withoutCoverage } from '../../conformance/lib/spawn.ts'

export interface ServerCommand {
  command: string
  args: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface RunningServer {
  child: ChildProcess
  output: () => string
  stop: () => Promise<void>
}

/** resolves once a connection gets a 220 greeting */
export const waitForBanner = (port: number, timeoutMs: number, host = '127.0.0.1') =>
  waitForGreeting(port, '220', timeoutMs, host)

/** starts the server in its own process group, so stop() also reaches the workers it forks */
export function startServer(cmd: ServerCommand): RunningServer {
  const child = spawn(cmd.command, cmd.args, {
    cwd: cmd.cwd,
    // the whole process group is SIGKILLed at stop (see withoutCoverage)
    env: withoutCoverage({ ...process.env, ...cmd.env }),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout?.on('data', (d) => (output += d))
  child.stderr?.on('data', (d) => (output += d))
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-(child.pid as number), sig)
    } catch {
      // the group is already gone
    }
  }
  return {
    child,
    output: () => output,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      signal('SIGTERM')
      const timer = setTimeout(() => signal('SIGKILL'), 5000)
      await exited
      clearTimeout(timer)
      signal('SIGKILL')
    },
  }
}
