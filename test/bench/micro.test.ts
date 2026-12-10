import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bench, collect, report } from '../../bench/micro/harness.ts'
import { compareMicro, main, runFiles } from '../../bench/micro/run.ts'
import { Sink, tmpDir } from '../support/tmp.ts'

const harness = path.resolve('bench/micro/harness.ts')

describe('micro benchmarks', () => {
  it('collects mitata runs, errors included, and writes them', async () => {
    bench('noop', () => {})
    bench('throws', () => {
      throw new Error('bad bench')
    })
    const file = path.join(tmpDir('micro'), 'rows.json')
    const rows = await report(file)
    assert.equal(rows.find((r) => r.name === 'noop')?.error, undefined)
    assert.match(rows.find((r) => r.name === 'throws')?.error ?? '', /bad bench/)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), rows)
    assert.ok(Array.isArray(await collect()))
  })

  it('flags p50 regressions above 10%', () => {
    const base = [
      { name: 'a', p50_ns: 100 },
      { name: 'b', p50_ns: 100 },
      { name: 'err', error: 'x' },
    ]
    const now = [
      { name: 'a', p50_ns: 109 },
      { name: 'b', p50_ns: 120 },
      { name: 'new', p50_ns: 1 },
      { name: 'err', error: 'x' },
    ]
    assert.deepEqual(
      compareMicro(now, base).map((r) => r.name),
      ['b'],
    )
  })

  it('runs each bench file in its own process and gates on a baseline', async () => {
    const dir = tmpDir('microfiles')
    const file = path.join(dir, 'tiny.bench.ts')
    fs.writeFileSync(
      file,
      `import { bench, report } from ${JSON.stringify(harness)}\nbench('sum', () => 1 + 1)\nif (import.meta.main) await report()\n`,
    )
    const rows = await runFiles([file])
    assert.equal(rows[0]?.name, 'tiny: sum')
    const out = new Sink()
    const result = path.join(dir, 'out.json')
    assert.equal(await main([file, '--out', result], out), 0)
    assert.match(out.text, /tiny: sum +p50/)
    const baseline = path.join(dir, 'base.json')
    fs.writeFileSync(baseline, JSON.stringify({ rows: [{ name: 'tiny: sum', p50_ns: 1e-6 }] }))
    assert.equal(await main([file, '--baseline', baseline], out), 1)
    assert.match(out.text, /REGRESSION tiny: sum/)
    const broken = path.join(dir, 'broken.bench.ts')
    fs.writeFileSync(
      broken,
      `import { bench, report } from ${JSON.stringify(harness)}\nbench('x', () => { throw new Error('no') })\nif (import.meta.main) await report()\n`,
    )
    assert.equal(await main([broken], out), 1)
    assert.match(out.text, /broken: x +ERROR/)
  })
})
