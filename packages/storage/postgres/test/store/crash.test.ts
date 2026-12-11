import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, it } from 'node:test'
import { hostTarget, storeCrashTest } from '../../../../../conformance/store/crash-kit.ts'
import { freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const host = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'conformance', 'store', 'postgres-host.ts')
const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 10)
const server = lazyPostgres()
after(() => server.stop())

it(`kill -9 of a process running store-postgres in-process: ${ITERATIONS} iterations`, async () => {
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-t2s-pg-crash-'))
  try {
    const ref = JSON.stringify({ url: await server.url(), schema: freshSchema(), blobDir })
    const result = await storeCrashTest(hostTarget(host, ref), { iterations: ITERATIONS })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    // the kit kills only after an acknowledged APPEND in each iteration
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    process.stdout.write(`# crash: ${JSON.stringify(result)}\n`)
  } finally {
    fs.rmSync(blobDir, { recursive: true, force: true })
  }
})
