#!/usr/bin/env node
import { routeConsole } from 'haraka/cli-console'

/**
 * The `haraka` CLI with the suite, as the `haraka-suite` bin, or as `haraka` when haraka's own bin hands over to this
 * one; `command` is the name usage texts show. It imports the CLI only when run: the bins first route the console.
 */
export async function run(command = 'haraka-suite'): Promise<void> {
  const { runCli } = await import('haraka/extension')
  const { suite } = await import('./extension.ts')
  runCli([suite], command)
}

// the CLI entry runs only as its own process, which the coverage run does not measure
/* node:coverage ignore next 4 */
if (import.meta.main) {
  routeConsole(process.argv.slice(2))
  await run()
}
