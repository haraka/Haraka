import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { hasRights, SUPPORTED_RIGHTS } from 'haraka/core'
import { expandMatrix, FILES_MATRIX } from '../../../../../conformance/sharing/matrix.ts'
import { memorySharingHarness, openWorld, type World } from '../../../../../conformance/sharing/world.ts'

describe('the files kind in the sharing service', () => {
  let w: World
  before(async () => {
    w = await openWorld(memorySharingHarness, { usersMayShareWithAnyone: true })
  })
  after(() => w.close())

  it('lets an owner create files at the top and gives a sharee no account-wide files right', async () => {
    const accounts = await w.sharing.accounts(await w.actor('bob'))
    const mine = accounts.find((a) => a.account === ('bob' as AccountId))
    assert.equal(mine?.mayCreate.files, true)
    for (const other of accounts.filter((a) => a.account !== ('bob' as AccountId)))
      assert.equal(other.mayCreate.files, false, other.account)
  })

  it('lists no files kind before any directory is shared', async () => {
    for (const a of await w.sharing.accounts(await w.actor('bob'))) assert.equal(a.kinds.includes('files'), false)
  })
})

describe('the Files rows of the sharing matrix', () => {
  it('have unique ids and ask only for rights files support', () => {
    const ids = new Set<string>()
    for (const row of FILES_MATRIX) {
      assert.equal(row.kind, 'files')
      assert.ok(!ids.has(row.id), row.id)
      ids.add(row.id)
      assert.ok(hasRights(SUPPORTED_RIGHTS.files, `${row.setup ?? ''}${row.requires}${row.anyOf ?? ''}`), row.id)
    }
  })

  it('cover every right of the kind on JMAP, and on WebDAV all but `a`: sharing is managed in JMAP', () => {
    for (const protocol of ['jmap', 'dav'])
      for (const letter of SUPPORTED_RIGHTS.files.replace(protocol === 'dav' ? 'a' : '', ''))
        assert.ok(
          FILES_MATRIX.some((r) => r.protocol === protocol && r.requires.includes(letter)),
          `${protocol} ${letter}`,
        )
  })

  it("expand with the kind's own ties: a missing letter of a sharee that still knows the directory is refused, not hidden", () => {
    const cases = expandMatrix(FILES_MATRIX).filter((c) => c.row.id === 'jmap.filenode.content')
    const byActor = new Map(cases.map((c) => [c.actor, c]))
    assert.equal(byActor.get('owner')?.expect, 'allowed')
    assert.equal(byActor.get('grantee')?.grant, 'lrw')
    assert.equal(byActor.get('missing-w')?.grant, 'lr')
    assert.equal(byActor.get('missing-w')?.expect, 'forbidden')
    assert.equal(byActor.get('none')?.expect, 'notFound')
    assert.equal(byActor.get('other-tenant')?.expect, 'notFound')
  })
})
