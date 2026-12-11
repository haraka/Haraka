import assert from 'node:assert/strict'
import { before, describe, it } from 'node:test'
import { main } from '../../../../../conformance/search/bench.ts'
import { ensureImage } from './support/pgts.ts'

before(ensureImage)

describe('search benchmark on postgres', () => {
  it('gives the trigram index the memory index hit counts, under either ranking', async () => {
    const args = ['--messages', '1200', '--body', '50-150']
    const memory = await main([...args, '--driver', 'memory'], () => {})
    for (const driver of ['postgres', 'postgres-bm25']) {
      const r = await main([...args, '--driver', driver], () => {})
      assert.deepEqual(
        r.queries.map((q) => [q.name, q.hits]),
        memory.queries.map((q) => [q.name, q.hits]),
        driver,
      )
      assert.ok((r.sizeBytes as number) > 0)
    }
  })
})
