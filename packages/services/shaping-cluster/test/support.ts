import { spawn } from 'node:child_process'
import path from 'node:path'
import assert from 'node:assert/strict'
import type { ShapingEvent } from '@haraka/outbound'

/** Runs fixtures/reporter.ts: another host reporting `event` `threshold` times, then exiting. */
export async function reportFromChild(kind: 'postgres' | 'redis', options: object, event: ShapingEvent): Promise<void> {
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, 'fixtures', 'reporter.ts'), kind, JSON.stringify(options), JSON.stringify(event)],
    { stdio: 'inherit' },
  )
  const code = await new Promise((r) => child.once('exit', r))
  assert.equal(code, 0)
}
