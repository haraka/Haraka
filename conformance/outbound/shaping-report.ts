import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import type { ShapingEvent } from '@haraka/outbound'

/**
 * Runs shaping-reporter.ts: another host, made by the `factory` export of `module` (a URL) with `options`, reporting
 * `event` `threshold` times, then exiting.
 */
export async function reportFromChild(
  module: string,
  factory: string,
  options: object,
  event: ShapingEvent,
): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      path.join(import.meta.dirname, 'shaping-reporter.ts'),
      module,
      factory,
      JSON.stringify(options),
      JSON.stringify(event),
    ],
    { stdio: 'inherit' },
  )
  const code = await new Promise((r) => child.once('exit', r))
  assert.equal(code, 0)
}
