import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { main } from '../../../../../conformance/search/store-bench.ts'

describe('store search benchmark', () => {
  it('finds the same messages with and without an index', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'store-bench-test-'))
    try {
      const json = path.join(tmp, 'r.json')
      const lines: string[] = []
      const results = await main(['--messages', '300', '--body', '100-300', '--writers', '4', '--json', json], (s) =>
        lines.push(s),
      )
      assert.deepEqual(
        results.map((r) => r.mode),
        ['none', 'fts5', 'fts5-process'],
      )
      const [none, ...indexed] = results.map((r) => r.searches.map((s) => [s.name, s.hits]))
      for (const r of indexed) assert.deepEqual(r, none)
      assert.ok(results[0]?.searches.some((s) => s.hits > 0))
      assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).length, 3)
      assert.match(lines.join('\n'), /APPEND \d+ msg\/s/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
