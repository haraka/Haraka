import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { sharingCrashLoop } from '../../../../../conformance/sharing/crash-kit.ts'

const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 5)

it(`kill -9 while granting through the sharing service: ${ITERATIONS} iterations`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s1-crash-'))
  try {
    const result = await sharingCrashLoop(dir, ITERATIONS)
    assert.deepEqual(result.failures, [])
    assert.ok(result.grants > 0, JSON.stringify(result))
    process.stdout.write(`# sharing crash: ${JSON.stringify(result)}\n`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
