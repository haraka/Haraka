import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { hostTarget, storeCrashTest } from '../../../../../conformance/store/crash-kit.ts'
import { storeProcessTarget } from '../../../../../conformance/store/sqlite-process-target.ts'

const host = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'conformance', 'store', 'sqlite-host.ts')
const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 10)

it(`kill -9 of a process running store-sqlite in-process: ${ITERATIONS} iterations`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-t2s-crash-'))
  try {
    const result = await storeCrashTest(hostTarget(host, dir), { iterations: ITERATIONS })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    // the kit kills only after an acknowledged APPEND in each iteration
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    process.stdout.write(`# crash: ${JSON.stringify(result)}\n`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it(`kill -9 of a store process under a protocol process: ${ITERATIONS} iterations`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4c-'))
  try {
    const result = await storeCrashTest(storeProcessTarget(dir), { iterations: ITERATIONS })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    // the kit kills only after an acknowledged APPEND in each iteration
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    process.stdout.write(`# store-process crash: ${JSON.stringify(result)}\n`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
