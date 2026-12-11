import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, it } from 'node:test'
import { groupwareCrashTest, groupwareHostTarget } from '../../../../../conformance/store/groupware-crash.ts'
import { freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const host = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'conformance', 'store', 'postgres-host.ts')
const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 10)
const server = lazyPostgres()
after(() => server.stop())

it(`groupware: kill -9 of a process running store-postgres in-process: ${ITERATIONS} iterations`, async () => {
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-d3-pg-crash-'))
  try {
    const ref = JSON.stringify({ url: await server.url(), schema: freshSchema(), blobDir })
    const result = await groupwareCrashTest(groupwareHostTarget(host, ref), { iterations: ITERATIONS })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    // the kit kills only after an acknowledged PUT in each iteration
    assert.ok(result.counts.put >= ITERATIONS, JSON.stringify(result.counts))
    process.stdout.write(`# groupware crash: ${JSON.stringify(result)}\n`)
  } finally {
    fs.rmSync(blobDir, { recursive: true, force: true })
  }
})
