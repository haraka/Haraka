import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { expandMatrix, FILES_MATRIX } from '../../../../../../conformance/sharing/matrix.ts'
import { acceptable, runCase } from '../matrix/cases.ts'
import { JMAP_FILES_OPS } from '../matrix/ops.ts'
import { type MatrixWorld, matrixWorld } from '../matrix/world.ts'

/** Every `jmap` row of FILES_MATRIX (CORE.md Appendix A), each case of `expandMatrix`, over HTTP against the whole server. */
describe('sharing matrix for files: JMAP rows end to end', () => {
  let w: MatrixWorld
  before(async () => {
    w = await matrixWorld()
  })
  after(() => w.close())
  const cases = expandMatrix(FILES_MATRIX).filter((c) => c.row.protocol === 'jmap')
  it('has an operation for every JMAP row', () => {
    assert.deepEqual(
      [...new Set(cases.map((c) => c.row.id))].filter((id) => !JMAP_FILES_OPS[id]),
      [],
    )
  })
  for (const row of [...new Set(cases.map((c) => c.row))]) {
    it(row.id, async () => {
      const wrong: string[] = []
      for (const c of cases.filter((k) => k.row === row)) {
        const { got, first } = await runCase(w, c, JMAP_FILES_OPS[row.id] as never)
        if (first !== undefined && first !== 'allowed') wrong.push(`${c.actor}: before revoking ${first}`)
        if (!acceptable(c).includes(got))
          wrong.push(`${c.actor} (${c.grant ?? c.send ?? '-'}): ${got}, expected ${acceptable(c).join('/')}`)
      }
      assert.deepEqual(wrong, [])
    })
  }
})
