import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { corpus, main, openDriver, vocabulary } from '../../../../../conformance/search/bench.ts'

describe('search benchmark', () => {
  it('generates the same corpus for the same seed', () => {
    const v = vocabulary(2000)
    const a = [...corpus({ messages: 20, body: [100, 200], vocabulary: v })]
    const b = [...corpus({ messages: 20, body: [100, 200], vocabulary: v })]
    assert.deepEqual(a, b)
    assert.ok(a.every((m) => m.text.body.length >= 100))
    assert.notDeepEqual(a, [...corpus({ messages: 20, body: [100, 200], vocabulary: v, seed: 8 })])
  })

  it('gives exact drivers the same hit counts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'))
    try {
      const lines: string[] = []
      const json = path.join(tmp, 'fts5.json')
      const args = ['--messages', '1200', '--body', '50-150']
      const fts5 = await main([...args, '--driver', 'fts5', '--json', json], (s) => lines.push(s))
      const memory = await main([...args, '--driver', 'memory', '--dir', tmp], () => {})
      assert.deepEqual(JSON.parse(fs.readFileSync(json, 'utf8')).queries.length, fts5.queries.length)
      const narrowed = fts5.queries.filter((q) => q.hits >= 0)
      assert.deepEqual(
        narrowed.map((q) => [q.name, q.hits]),
        memory.queries.filter((q) => narrowed.some((n) => n.name === q.name)).map((q) => [q.name, q.hits]),
      )
      assert.ok(fts5.queries.some((q) => q.hits > 0))
      assert.equal(fts5.queries.find((q) => q.name === 'body absent word')?.hits, 0)
      assert.ok((fts5.sizeBytes as number) > 0)
      assert.equal(memory.sizeBytes, null)
      assert.match(lines.join('\n'), /\| body common word \| \d+ \|/)
      const proc = await main([...args, '--driver', 'fts5-process', '--messages', '100'], () => {})
      assert.equal(proc.messages, 100)
      await assert.rejects(openDriver('nope', tmp), /unknown driver/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
