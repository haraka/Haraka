import assert from 'node:assert/strict'
import { it } from 'node:test'
import { main } from '../../conformance/store/sqlite-bench.ts'

it('the store-sqlite benchmark measures IPC cost and APPEND throughput', async () => {
  const r = await main([
    '--calls',
    '50',
    '--concurrency',
    '1,4',
    '--accounts',
    '1,2',
    '--seconds',
    '0.2',
    '--fullfsync',
  ])
  assert.ok(r.ipc.storeProcessUs > 0 && r.ipc.inProcessUs > 0 && r.ipc.pipelinedUs > 0)
  assert.equal(r.append.length, 9)
  assert.ok(r.append.every((a) => a.msgPerSec > 0))
})
