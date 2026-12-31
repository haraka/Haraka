/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { Console } from 'node:console'
import { parseArgs } from 'node:util'

/** `haraka -c <dir>` alone runs the server; any other argument list is a command. */
export function runsServer(argv: readonly string[]): boolean {
  try {
    return (
      parseArgs({ args: [...argv], options: { config: { type: 'string', short: 'c' } } }).values.config !== undefined
    )
  } catch {
    return false
  }
}

/**
 * For a command, points the console at stderr, so stdout carries only what it prints (the JSON of --qstat, explain,
 * auth, -t --json, the MCP messages). Libraries log with console.log, some at import (@haraka/tld,
 * @haraka/email-message): the bins call this before importing them. The server keeps console.log on stdout, as v3
 * plugins expect.
 */
export function routeConsole(argv: readonly string[]): void {
  if (runsServer(argv)) return
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr })
}
