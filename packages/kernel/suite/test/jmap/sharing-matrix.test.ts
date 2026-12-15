import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { expandMatrix } from '../../../../../conformance/sharing/matrix.ts'
import { acceptable, runCase } from './matrix/cases.ts'
import { JMAP_OPS } from './matrix/ops.ts'
import { type MatrixWorld, matrixWorld } from './matrix/world.ts'

/**
 * Every `jmap` row of ENFORCEMENT_MATRIX (docs/reference/sharing.md §6), each case of `expandMatrix`, over HTTP against
 * the whole server (`createServer`: store, sharing, JMAP).
 */
describe('sharing enforcement matrix: JMAP rows end to end', () => {
  let w: MatrixWorld
  before(async () => {
    w = await matrixWorld()
  })
  after(() => w.close())
  const cases = expandMatrix().filter((c) => c.row.protocol === 'jmap')
  it('has an operation for every JMAP row', () => {
    assert.deepEqual(
      [...new Set(cases.map((c) => c.row.id))].filter((id) => !JMAP_OPS[id]),
      [],
    )
  })
  for (const row of [...new Set(cases.map((c) => c.row))]) {
    it(row.id, async () => {
      const wrong: string[] = []
      for (const c of cases.filter((k) => k.row === row)) {
        const { got, first } = await runCase(w, c, JMAP_OPS[row.id] as never)
        if (first !== undefined && first !== 'allowed') wrong.push(`${c.actor}: before revoking ${first}`)
        if (!acceptable(c).includes(got))
          wrong.push(`${c.actor} (${c.grant ?? c.send ?? '-'}): ${got}, expected ${acceptable(c).join('/')}`)
      }
      assert.deepEqual(wrong, [])
    })
  }
})
