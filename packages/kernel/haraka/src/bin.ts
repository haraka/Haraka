#!/usr/bin/env node
/**
 * The `haraka` bin. It hands over to haraka-suite's CLI when the install has it, so `npx haraka` runs
 * the suite in a suite install; this is the only place haraka names the suite.
 * Without the suite it runs the MTA's CLI (`cli.ts`).
 */
import { routeConsole } from './cli-console.ts'

const SUITE_CLI = 'haraka-suite/cli'

// the CLI entry runs only as its own process, which the coverage run does not measure
/* node:coverage ignore next 9 */
if (import.meta.main) {
  routeConsole(process.argv.slice(2))
  const suite = await import(SUITE_CLI).catch((err: { code?: string }) => {
    if (err.code === 'ERR_MODULE_NOT_FOUND') return null
    throw err
  })
  if (suite) await suite.run('haraka')
  else (await import('./cli.ts')).runCli()
}
