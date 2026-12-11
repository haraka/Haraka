import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { blobCrashTest } from '../../../../../conformance/blob/crash-kit.ts'

const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 5)
const host = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'conformance', 'blob', 'pack-host.ts')

it(`kill -9 of three writers and a compacting sweeper sharing one pack: ${ITERATIONS} iterations`, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blobpack-crash-'))
  try {
    const result = await blobCrashTest({ module: host, dir, iterations: ITERATIONS, killWhen: (p) => p.acked >= 10 })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    assert.ok(result.acked > 0, JSON.stringify(result))
    t.diagnostic(JSON.stringify(result))
  } finally {
    // children killed on a failure may still be closing files: retry, so the test's own error is the one reported
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it('the blob crash kit reports lost, torn, resurrected and leftover blobs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blobpack-lossy-'))
  try {
    const module = path.join(import.meta.dirname, 'fixtures', 'lossy-host.ts')
    const result = await blobCrashTest({
      module,
      dir,
      iterations: 3,
      writers: 1,
      sweeper: false,
      // The planted bugs hit ids by first hex digit; with this many uniform ids each kind shows (a miss: < 1e-4).
      killWhen: (p) => p.acked >= 100 && p.deleted >= 5 && p.torn >= 1,
      killAfterMs: [0, 50],
    })
    const kinds = new Set(
      result.failures.map((f) => /(lost|torn read|came back|do not hash|missing|left)/.exec(f)?.[1]),
    )
    for (const k of ['lost', 'torn read', 'came back', 'do not hash', 'missing'])
      assert.ok(kinds.has(k), `${k}: ${[...kinds]}`)
    assert.equal(result.iterations, 1)
  } finally {
    // children killed on a failure may still be closing files: retry, so the test's own error is the one reported
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
