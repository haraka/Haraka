import { it } from 'node:test'
import assert from 'node:assert/strict'
import { main } from '../../../../../conformance/blob/pack-bench.ts'

it('pack bench: every driver, blob alone and the full path in-process and through a store process', async () => {
  for (const processes of ['0', '1']) {
    const rows = await main([
      '--drivers',
      'pack,fs,memory',
      '--concurrency',
      '2',
      '--seconds',
      '0.2',
      '--size',
      '2000',
      '--full',
      '--fullfsync',
      '--store-processes',
      processes,
      '--accounts',
      '2',
    ])
    assert.deepEqual(
      rows.map((r) => `${r.mode} ${r.driver}`),
      ['blob pack', 'blob fs', 'blob memory', 'blob+append pack', 'blob+append fs', 'blob+append memory'],
    )
    for (const r of rows) assert.ok(r.messages >= r.concurrency && r.p99Ms >= r.p50Ms, JSON.stringify(r))
  }
  assert.equal((await main(['--drivers', 'memory', '--concurrency', '1', '--seconds', '0.05'])).length, 1)
})
