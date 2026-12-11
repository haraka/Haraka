import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { packStoreProcessTarget } from '../../../../../conformance/blob/sqlite-pack-process-target.ts'
import { hostTarget, storeCrashTest } from '../../../../../conformance/store/crash-kit.ts'

const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 10)
const host = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'conformance', 'blob', 'sqlite-pack-host.ts')

it(`kill -9 of a process running store-sqlite (fullfsync) and blob-pack in-process: ${ITERATIONS} iterations`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-blobpack-pc-'))
  try {
    const result = await storeCrashTest(hostTarget(host, dir), { iterations: ITERATIONS, killAfterMs: [200, 600] })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    t.diagnostic(JSON.stringify(result))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it(`kill -9 of a store process that also fsyncs the protocol process's blob segments: ${ITERATIONS} iterations`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-blobpack-ps-'))
  try {
    const result = await storeCrashTest(packStoreProcessTarget(dir, { syncViaStore: true }), {
      iterations: ITERATIONS,
      killAfterMs: [100, 400],
    })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    t.diagnostic(JSON.stringify(result))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it(`kill -9 of a fullfsync store process under a protocol process on blob-pack: ${ITERATIONS} iterations`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-blobpack-pp-'))
  try {
    const result = await storeCrashTest(packStoreProcessTarget(dir), {
      iterations: ITERATIONS,
      killAfterMs: [100, 400],
    })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    t.diagnostic(JSON.stringify(result))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it(`kill -9 of a fullfsync store process owning its exclusive blob-pack shard: ${ITERATIONS} iterations`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-blobpack-sh-'))
  try {
    const result = await storeCrashTest(packStoreProcessTarget(dir, { shardedPack: true }), {
      iterations: ITERATIONS,
      killAfterMs: [100, 400],
    })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    assert.ok(result.counts.append >= ITERATIONS, JSON.stringify(result.counts))
    t.diagnostic(JSON.stringify(result))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
